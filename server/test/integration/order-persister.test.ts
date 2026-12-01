/**
 * Runs against real Redis + Postgres (REDIS_URL, DATABASE_URL). Skipped otherwise.
 */
import { Redis } from 'ioredis';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RedisStore, saleKeys } from '../../src/store/redis-store.js';
import { OrderPersister } from '../../src/worker/order-persister.js';

const redisUrl = process.env.REDIS_URL;
const dbUrl = process.env.DATABASE_URL;
const saleId = `persist-${process.pid}-${Date.now()}`;
const silent = { info() {}, warn() {}, error() {} };

describe.skipIf(!redisUrl || !dbUrl)('OrderPersister (real Redis + Postgres)', () => {
  let store: RedisStore;
  let redis: Redis;
  let db: pg.Pool;

  const persister = (consumer: string, extra: Partial<ConstructorParameters<typeof OrderPersister>[2]> = {}) =>
    new OrderPersister(redis, db, { saleId, consumer, blockMs: 50, log: silent, ...extra });
  const rowCount = async () =>
    Number((await db.query('SELECT count(*) FROM orders WHERE sale_id = $1', [saleId])).rows[0].count);

  beforeAll(async () => {
    store = new RedisStore(redisUrl!, saleId);
    await store.connect();
    redis = new Redis(redisUrl!);
    db = new pg.Pool({ connectionString: dbUrl });
    // Postgres in a freshly started container can take a few seconds to accept connections.
    for (let attempt = 1; ; attempt++) {
      try {
        await db.query('SELECT 1');
        break;
      } catch (err) {
        if (attempt >= 30) throw err;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    await persister('setup').setup();
  });

  beforeEach(async () => {
    await redis.del(saleKeys(saleId).orders);
    await db.query('DELETE FROM orders WHERE sale_id = $1', [saleId]);
    await store.reset({ startsAt: Date.now() - 1_000, endsAt: Date.now() + 60_000, totalStock: 10 });
    await persister('setup').setup(); // recreate the consumer group
  });

  afterAll(async () => {
    if (!store || !redis || !db) return; // beforeAll failed: its error is the one worth reading
    await db.query('DELETE FROM orders WHERE sale_id = $1', [saleId]);
    const k = saleKeys(saleId);
    await redis.del(k.meta, k.buyers, k.orders);
    await Promise.all([store.close(), redis.quit(), db.end()]);
  });

  async function drain(p: OrderPersister) {
    for (let i = 0; i < 5; i++) await p.processOnce();
  }

  it('persists every successful purchase exactly once', async () => {
    await Promise.all(Array.from({ length: 30 }, (_, i) => store.purchase(`u${i % 15}`)));
    await drain(persister('w1'));
    expect(await rowCount()).toBe(10);
    const pending = (await redis.xpending(saleKeys(saleId).orders, 'order-persister')) as [number];
    expect(pending[0]).toBe(0);
  });

  it('is idempotent when the worker crashes after the DB commit but before XACK', async () => {
    await store.purchase('a');
    await store.purchase('b');

    const crashy = persister('w1');
    const realXack = redis.xack.bind(redis);
    redis.xack = (async () => {
      throw new Error('crash before ack');
    }) as typeof redis.xack;
    await expect(crashy.processOnce().then(() => crashy.processOnce())).rejects.toThrow('crash before ack');
    redis.xack = realXack;
    expect(await rowCount()).toBe(2); // committed, but still pending in Redis

    // Restarted worker with the same name re-reads its own pending entries.
    await drain(persister('w1'));
    expect(await rowCount()).toBe(2); // no duplicates
    const pending = (await redis.xpending(saleKeys(saleId).orders, 'order-persister')) as [number];
    expect(pending[0]).toBe(0);
  });

  it('takes over entries from a consumer that died mid-batch', async () => {
    await store.purchase('a');
    // "dead" consumer reads the entry and never acks it
    await redis.xreadgroup('GROUP', 'order-persister', 'dead', 'COUNT', 10, 'STREAMS', saleKeys(saleId).orders, '>');
    const survivor = persister('alive', { claimIdleMs: 0 });
    expect(await survivor.claimStale()).toBe(1);
    expect(await rowCount()).toBe(1);
  });
});

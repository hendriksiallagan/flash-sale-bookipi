/**
 * Runs against a real Redis (REDIS_URL). Skipped when REDIS_URL is not set.
 *   docker compose up -d redis && REDIS_URL=redis://localhost:6379 npm test
 */
import { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { RedisStore, saleKeys } from '../../src/store/redis-store.js';

const url = process.env.REDIS_URL;
const saleId = `it-${process.pid}-${Date.now()}`;
const open = () => ({ startsAt: Date.now() - 1_000, endsAt: Date.now() + 60_000, totalStock: 100 });

describe.skipIf(!url)('RedisStore (real Redis)', () => {
  let store: RedisStore;
  let raw: Redis;

  beforeAll(async () => {
    store = new RedisStore(url!, saleId);
    await store.connect();
    raw = new Redis(url!);
  });

  afterAll(async () => {
    if (!store || !raw) return; // beforeAll failed: its error is the one worth reading
    const k = saleKeys(saleId);
    await raw.del(k.meta, k.buyers, k.orders);
    await Promise.all([store.close(), raw.quit()]);
  });

  beforeEach(async () => {
    await raw.del(saleKeys(saleId).orders);
    await store.reset(open());
  });

  it('init does not overwrite an existing sale (safe for many instances booting at once)', async () => {
    expect(await store.init({ startsAt: 0, endsAt: 1, totalStock: 1 })).toBe(false);
    expect((await store.getSnapshot())!.config.totalStock).toBe(100);
  });

  it('implements the same decision order as MemoryStore', async () => {
    await store.reset({ ...open(), totalStock: 1 });
    expect((await store.purchase('a')).result).toBe('SUCCESS');
    expect((await store.purchase('a')).result).toBe('ALREADY_PURCHASED');
    expect((await store.purchase('b')).result).toBe('SOLD_OUT');
    expect(await store.getPurchase('a')).not.toBeNull();
    expect(await store.getPurchase('b')).toBeNull();
  });

  it('uses Redis time for the sale window', async () => {
    await store.reset({ startsAt: Date.now() + 60_000, endsAt: Date.now() + 120_000, totalStock: 1 });
    expect((await store.purchase('a')).result).toBe('SALE_NOT_STARTED');
    await store.reset({ startsAt: Date.now() - 120_000, endsAt: Date.now() - 60_000, totalStock: 1 });
    expect((await store.purchase('a')).result).toBe('SALE_ENDED');
  });

  it('writes exactly one order event per successful purchase', async () => {
    await store.purchase('a');
    await store.purchase('a');
    await store.purchase('b');
    const entries = await raw.xrange(saleKeys(saleId).orders, '-', '+');
    expect(entries.map(([, f]) => f[1])).toEqual(['a', 'b']);
  });

  it('rejects invalid orders key without changing inventory or buyers', async () => {
    const keys = saleKeys(saleId);
    await raw.set(keys.orders, 'invalid-stream');
    const before = await store.getSnapshot();
    await expect(
      store.purchase('failure-test-user'),
    ).rejects.toThrow();
    const after = await store.getSnapshot();
    expect(after!.remainingStock).toBe(
      before!.remainingStock,
    );
    expect(
      await store.getPurchase('failure-test-user'),
    ).toBeNull();
    expect(await raw.hlen(keys.buyers)).toBe(0);
    expect(await raw.get(keys.orders)).toBe('invalid-stream');
  });

  it('never oversells or double-sells with 3,000 concurrent attempts over 20 connections', async () => {
    // 20 independent connections ≈ 20 API instances racing on the same keys.
    const clients = await Promise.all(
      Array.from({ length: 20 }, async () => {
        const s = new RedisStore(url!, saleId);
        await s.connect();
        return s;
      }),
    );
    try {
      const attempts = Array.from({ length: 3_000 }, (_, i) => clients[i % 20]!.purchase(`user-${i % 1_000}`));
      const results = await Promise.all(attempts);

      const winners = results.flatMap((r, i) => (r.result === 'SUCCESS' ? [`user-${i % 1_000}`] : []));
      expect(winners).toHaveLength(100); // exactly the stock
      expect(new Set(winners).size).toBe(100); // nobody twice
      expect((await store.getSnapshot())!.remainingStock).toBe(0);
      expect(await raw.hlen(saleKeys(saleId).buyers)).toBe(100);
      expect(await raw.xlen(saleKeys(saleId).orders)).toBe(100);

      const counts = results.reduce<Record<string, number>>(
        (acc, r) => ({ ...acc, [r.result]: (acc[r.result] ?? 0) + 1 }),
        {},
      );
      expect(counts.SUCCESS! + counts.ALREADY_PURCHASED! + counts.SOLD_OUT!).toBe(3_000);
    } finally {
      await Promise.all(clients.map((c) => c.close()));
    }
  });

  it('reset bumps the epoch and keeps the order stream', async () => {
    await store.purchase('a');
    const before = (await store.getSnapshot())!.epoch;
    const after = await store.reset(open());
    expect(after.epoch).toBe(before + 1);
    expect(await raw.xlen(saleKeys(saleId).orders)).toBe(1);
    expect(await store.getPurchase('a')).toBeNull();
  });
});

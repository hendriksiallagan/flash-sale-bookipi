import type { Redis } from 'ioredis';
import type pg from 'pg';
import { SCHEMA_SQL } from '../db/schema.js';
import { saleKeys } from '../store/redis-store.js';

export interface PersisterOptions {
  saleId: string;
  group?: string;
  consumer: string;
  batchSize?: number;
  blockMs?: number;
  /** Pending entries idle longer than this are taken over from (presumably dead) consumers. */
  claimIdleMs?: number;
  log?: Pick<Console, 'info' | 'warn' | 'error'>;
}

type StreamEntry = [id: string, fields: string[]];

interface OrderRow {
  orderId: string;
  userId: string;
  purchasedAt: number;
  epoch: number;
}

function toRow([id, fields]: StreamEntry): OrderRow {
  const f: Record<string, string> = {};
  for (let i = 0; i + 1 < fields.length; i += 2) f[fields[i]!] = fields[i + 1]!;
  return { orderId: id, userId: f.userId!, purchasedAt: Number(f.purchasedAt), epoch: Number(f.epoch) };
}

/**
 * Moves order events from the Redis Stream (written atomically by the purchase script)
 * into Postgres. At-least-once delivery + idempotent insert = effectively exactly-once.
 *
 * This keeps the database completely off the hot path: only winners (≤ stock) ever reach it,
 * and a slow or briefly unavailable database never blocks or fails a purchase.
 */
export class OrderPersister {
  private readonly stream: string;
  private readonly group: string;
  private readonly batchSize: number;
  private readonly blockMs: number;
  private readonly claimIdleMs: number;
  private readonly log: Pick<Console, 'info' | 'warn' | 'error'>;
  /** Start by re-reading our own un-acked history (from a previous crash), then switch to new entries. */
  private cursor: '0' | '>' = '0';
  private running = false;

  constructor(
    private readonly redis: Redis,
    private readonly db: pg.Pool,
    private readonly opts: PersisterOptions,
  ) {
    this.stream = saleKeys(opts.saleId).orders;
    this.group = opts.group ?? 'order-persister';
    this.batchSize = opts.batchSize ?? 500;
    this.blockMs = opts.blockMs ?? 2_000;
    this.claimIdleMs = opts.claimIdleMs ?? 30_000;
    this.log = opts.log ?? console;
  }

  async setup(): Promise<void> {
    await this.db.query(SCHEMA_SQL);
    await this.ensureGroup();
  }

  private async ensureGroup(): Promise<void> {
    try {
      await this.redis.xgroup('CREATE', this.stream, this.group, '0', 'MKSTREAM');
    } catch (err) {
      if (!String((err as Error).message).includes('BUSYGROUP')) throw err;
    }
  }

  private async persist(entries: StreamEntry[]): Promise<number> {
    if (entries.length === 0) return 0;
    const rows = entries.map(toRow);
    const values: unknown[] = [];
    const tuples = rows.map((r, i) => {
      values.push(this.opts.saleId, r.epoch, r.userId, r.orderId, new Date(r.purchasedAt));
      const b = i * 5;
      return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5})`;
    });
    await this.db.query(
      `INSERT INTO orders (sale_id, epoch, user_id, order_id, purchased_at) VALUES ${tuples.join(',')}
       ON CONFLICT (sale_id, epoch, user_id) DO NOTHING`,
      values,
    );
    // Ack only after the DB commit. A crash in between causes a harmless replay.
    await this.redis.xack(this.stream, this.group, ...entries.map((e) => e[0]));
    return entries.length;
  }

  /** Takes over entries stuck with consumers that died mid-batch. */
  async claimStale(): Promise<number> {
    const res = (await this.redis.xautoclaim(
      this.stream,
      this.group,
      this.opts.consumer,
      this.claimIdleMs,
      '0-0',
      'COUNT',
      this.batchSize,
    )) as [string, StreamEntry[], string[]?];
    const entries = (res[1] ?? []).filter((e) => e && e[1]);
    return this.persist(entries);
  }

  /** Reads and persists one batch. Returns the number of entries handled. */
  async processOnce(): Promise<number> {
    let res: [string, StreamEntry[]][] | null;
    try {
      res = (await this.redis.call(
        'XREADGROUP',
        'GROUP',
        this.group,
        this.opts.consumer,
        'COUNT',
        this.batchSize,
        ...(this.cursor === '>' ? ['BLOCK', this.blockMs] : []),
        'STREAMS',
        this.stream,
        this.cursor,
      )) as [string, StreamEntry[]][] | null;
    } catch (err) {
      if (String((err as Error).message).includes('NOGROUP')) {
        await this.ensureGroup();
        return 0;
      }
      throw err;
    }
    const entries = res?.[0]?.[1] ?? [];
    if (this.cursor === '0' && entries.length === 0) {
      this.cursor = '>'; // own backlog drained
      return 0;
    }
    try {
      return await this.persist(entries);
    } catch (err) {
      // Not acked: re-read our pending list on the next iteration.
      this.cursor = '0';
      throw err;
    }
  }

  async run(): Promise<void> {
    this.running = true;
    let lastClaim = 0;
    let backoff = 100;
    while (this.running) {
      try {
        if (Date.now() - lastClaim > this.claimIdleMs / 2) {
          lastClaim = Date.now();
          const claimed = await this.claimStale();
          if (claimed) this.log.info(`reclaimed ${claimed} stale entries`);
        }
        const n = await this.processOnce();
        if (n) this.log.info(`persisted ${n} orders`);
        backoff = 100;
      } catch (err) {
        this.log.error('persist failed, retrying', (err as Error).message);
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 5_000);
      }
    }
  }

  stop(): void {
    this.running = false;
  }
}

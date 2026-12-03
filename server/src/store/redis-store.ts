import { Redis, type RedisOptions } from 'ioredis';
import type { PurchaseOutcome, SaleConfig, SaleSnapshot } from '../domain/sale.js';
import { INIT_SALE, PURCHASE, SNAPSHOT } from './lua.js';
import { StoreUnavailableError, type SaleStore } from './types.js';

export interface SaleKeys {
  meta: string;
  buyers: string;
  orders: string;
}

export function saleKeys(saleId: string): SaleKeys {
  const tag = `{${saleId}}`;
  return { meta: `fs:${tag}:meta`, buyers: `fs:${tag}:buyers`, orders: `fs:${tag}:orders` };
}

type ScriptResult = string[];

interface SaleCommands {
  fsInit(
    meta: string,
    buyers: string,
    orders: string,
    startsAt: number,
    endsAt: number,
    stock: number,
    force: string,
  ): Promise<number>;
  fsPurchase(meta: string, buyers: string, orders: string, userId: string): Promise<ScriptResult>;
  fsSnapshot(meta: string): Promise<ScriptResult>;
}

/**
 * Options tuned for a hot path: fail fast instead of queueing.
 * When Redis is down we would rather answer 503 in a few ms than hold
 * thousands of sockets open and let memory balloon.
 */
export function defaultRedisOptions(): RedisOptions {
  return {
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 1,
    commandTimeout: 2_000,
    connectTimeout: 5_000,
    retryStrategy: (times) => Math.min(times * 100, 2_000),
  };
}

export class RedisStore implements SaleStore {
  private readonly redis: Redis & SaleCommands;
  private lastError: Error | null = null;
  readonly keys: SaleKeys;

  constructor(url: string, saleId: string, options: RedisOptions = defaultRedisOptions()) {
    this.keys = saleKeys(saleId);
    const redis = new Redis(url, options);
    // defineCommand uses EVALSHA and transparently falls back to EVAL on NOSCRIPT.
    redis.defineCommand('fsInit', { numberOfKeys: 3, lua: INIT_SALE });
    redis.defineCommand('fsPurchase', { numberOfKeys: 3, lua: PURCHASE });
    redis.defineCommand('fsSnapshot', { numberOfKeys: 1, lua: SNAPSHOT });
    // Keep the last error for diagnostics; without a listener ioredis prints "Unhandled error event".
    redis.on('error', (err: Error) => {
      this.lastError = err;
    });
    this.redis = redis as Redis & SaleCommands;
  }

  /**
   * Resolves once Redis is actually ready, letting the retry strategy reconnect in the meantime.
   * Needed because a container that is still booting (or Docker Desktop's port proxy) may accept
   * the TCP connection and immediately close it; failing on that first attempt would be wrong.
   */
  async connect(timeoutMs = 15_000): Promise<void> {
    if (this.redis.status === 'ready') return;
    await new Promise<void>((resolve, reject) => {
      const onReady = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.redis.off('ready', onReady);
        const reason = this.lastError?.message ?? 'no response';
        reject(new StoreUnavailableError(new Error(`Redis not ready after ${timeoutMs}ms (last error: ${reason})`)));
      }, timeoutMs);
      this.redis.once('ready', onReady);
      if (this.redis.status === 'wait') this.redis.connect().catch(() => {}); // retryStrategy keeps trying
    });
  }

  private async call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      throw new StoreUnavailableError(err);
    }
  }

  async init(config: SaleConfig): Promise<boolean> {
    const { meta, buyers, orders } = this.keys;
    const created = await this.call(() =>
      this.redis.fsInit(meta, buyers, orders, config.startsAt, config.endsAt, config.totalStock, '0'),
    );
    return created === 1;
  }

  async reset(config: SaleConfig): Promise<SaleSnapshot> {
    const { meta, buyers, orders } = this.keys;
    await this.call(() =>
      this.redis.fsInit(meta, buyers, orders, config.startsAt, config.endsAt, config.totalStock, '1'),
    );
    return (await this.getSnapshot())!;
  }

  async getSnapshot(): Promise<SaleSnapshot | null> {
    const r = await this.call(() => this.redis.fsSnapshot(this.keys.meta));
    if (r.length === 0) return null;
    const [startsAt, endsAt, totalStock, remaining, epoch, now] = r.map(Number) as [
      number,
      number,
      number,
      number,
      number,
      number,
    ];
    return { config: { startsAt, endsAt, totalStock }, remainingStock: Math.max(0, remaining), epoch, now };
  }

  async purchase(userId: string): Promise<PurchaseOutcome | { result: 'NOT_INITIALIZED' }> {
    const { meta, buyers, orders } = this.keys;
    const [result, a, b] = await this.call(() => this.redis.fsPurchase(meta, buyers, orders, userId));
    switch (result) {
      case 'SUCCESS':
        return { result, purchasedAt: Number(a), orderId: String(b) };
      case 'ALREADY_PURCHASED':
        return { result, purchasedAt: Number(a) };
      case 'SOLD_OUT':
      case 'SALE_NOT_STARTED':
      case 'SALE_ENDED':
      case 'NOT_INITIALIZED':
        return { result };
      default:
        throw new Error(`Unexpected script result: ${String(result)}`);
    }
  }

  async getPurchase(userId: string): Promise<{ purchasedAt: number } | null> {
    const at = await this.call(() => this.redis.hget(this.keys.buyers, userId));
    return at === null ? null : { purchasedAt: Number(at) };
  }

  async ping(): Promise<void> {
    await this.call(() => this.redis.ping());
  }

  async close(): Promise<void> {
    try {
      await this.redis.quit();
    } catch {
      this.redis.disconnect();
    }
  }
}

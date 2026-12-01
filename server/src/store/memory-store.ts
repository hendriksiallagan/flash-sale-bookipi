import type { PurchaseOutcome, SaleConfig, SaleSnapshot } from '../domain/sale.js';
import type { SaleStore } from './types.js';

export type Clock = () => number;

export interface OrderEvent {
  orderId: string;
  userId: string;
  purchasedAt: number;
  epoch: number;
}

/**
 * In-process store. Correct for a SINGLE Node.js process only: `purchase` never awaits
 * between its check and its write, so the event loop makes it atomic.
 * Used for unit/integration tests and for running the demo without Redis.
 * It is NOT safe behind a load balancer with several instances — that is what RedisStore is for.
 */
export class MemoryStore implements SaleStore {
  private config: SaleConfig | null = null;
  private remaining = 0;
  private epoch = 0;
  private seq = 0;
  private readonly buyers = new Map<string, number>();
  /** Stand-in for the Redis Stream so tests can observe emitted order events. */
  readonly orders: OrderEvent[] = [];

  constructor(private readonly clock: Clock = Date.now) {}

  async init(config: SaleConfig): Promise<boolean> {
    if (this.config) return false;
    this.apply(config);
    return true;
  }

  async reset(config: SaleConfig): Promise<SaleSnapshot> {
    this.buyers.clear();
    this.orders.length = 0;
    this.apply(config);
    return (await this.getSnapshot())!;
  }

  private apply(config: SaleConfig): void {
    this.config = { ...config };
    this.remaining = config.totalStock;
    this.epoch += 1;
  }

  async getSnapshot(): Promise<SaleSnapshot | null> {
    if (!this.config) return null;
    return { config: { ...this.config }, remainingStock: this.remaining, epoch: this.epoch, now: this.clock() };
  }

  async purchase(userId: string): Promise<PurchaseOutcome | { result: 'NOT_INITIALIZED' }> {
    // Same decision order as the Redis Lua script — keep them in sync.
    const prev = this.buyers.get(userId);
    if (prev !== undefined) return { result: 'ALREADY_PURCHASED', purchasedAt: prev };
    if (!this.config) return { result: 'NOT_INITIALIZED' };
    const now = this.clock();
    if (now < this.config.startsAt) return { result: 'SALE_NOT_STARTED' };
    if (now >= this.config.endsAt) return { result: 'SALE_ENDED' };
    if (this.remaining <= 0) return { result: 'SOLD_OUT' };

    this.remaining -= 1;
    this.buyers.set(userId, now);
    const orderId = `${now}-${this.seq++}`;
    this.orders.push({ orderId, userId, purchasedAt: now, epoch: this.epoch });
    return { result: 'SUCCESS', purchasedAt: now, orderId };
  }

  async getPurchase(userId: string): Promise<{ purchasedAt: number } | null> {
    const at = this.buyers.get(userId);
    return at === undefined ? null : { purchasedAt: at };
  }

  async ping(): Promise<void> {}
  async close(): Promise<void> {}
}

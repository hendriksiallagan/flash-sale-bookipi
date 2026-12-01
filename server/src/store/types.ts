import type { PurchaseOutcome, SaleConfig, SaleSnapshot } from '../domain/sale.js';

/**
 * The single source of truth for inventory and buyers.
 *
 * Every implementation MUST make `purchase` atomic: the checks
 * (already bought? window open? stock left?) and the writes
 * (decrement stock, record buyer, emit order event) happen as one indivisible step.
 */
export interface SaleStore {
  /** Creates the sale if it does not exist yet. Returns true when it was created by this call. */
  init(config: SaleConfig): Promise<boolean>;
  /** Wipes buyers/stock and re-creates the sale with a new epoch. Demo / test helper. */
  reset(config: SaleConfig): Promise<SaleSnapshot>;
  getSnapshot(): Promise<SaleSnapshot | null>;
  purchase(userId: string): Promise<PurchaseOutcome | { result: 'NOT_INITIALIZED' }>;
  getPurchase(userId: string): Promise<{ purchasedAt: number } | null>;
  ping(): Promise<void>;
  close(): Promise<void>;
}

/** Thrown when the backing store cannot be reached; mapped to HTTP 503. */
export class StoreUnavailableError extends Error {
  constructor(cause?: unknown) {
    super('Inventory store unavailable', { cause });
    this.name = 'StoreUnavailableError';
  }
}

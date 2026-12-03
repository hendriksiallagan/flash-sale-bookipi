import {
  computeSaleState,
  normalizeUserId,
  validateSaleConfig,
  type PurchaseOutcome,
  type SaleConfig,
  type SaleSnapshot,
  type SaleState,
} from '../domain/sale.js';
import type { SaleStore } from '../store/types.js';

export interface SaleStatusView {
  saleId: string;
  state: SaleState;
  startsAt: string;
  endsAt: string;
  totalStock: number;
  remainingStock: number;
  serverTime: string;
}

export class InvalidUserIdError extends Error {
  constructor() {
    super('userId must be 1-64 chars of letters, digits or . _ @ + -');
    this.name = 'InvalidUserIdError';
  }
}

export class InvalidSaleConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidSaleConfigError';
  }
}

export class SaleNotInitializedError extends Error {
  constructor() {
    super('Sale has not been initialised');
    this.name = 'SaleNotInitializedError';
  }
}

export interface SaleServiceOptions {
  saleId: string;
  /**
   * Status responses are micro-cached in-process for this long (ms).
   * Thousands of clients polling the status page then cost the store
   * at most ~1000/statusCacheMs reads per second per API instance.
   * Purchases are NEVER cached.
   */
  statusCacheMs?: number;
}

export class SaleService {
  private readonly saleId: string;
  private readonly statusCacheMs: number;
  private cached: { view: SaleStatusView; expiresAt: number } | null = null;
  private inflight: Promise<SaleStatusView> | null = null;

  constructor(
    private readonly store: SaleStore,
    options: SaleServiceOptions,
  ) {
    this.saleId = options.saleId;
    this.statusCacheMs = options.statusCacheMs ?? 0;
  }

  async getStatus(): Promise<SaleStatusView> {
    if (this.cached && this.cached.expiresAt > Date.now()) return this.cached.view;
    // Single-flight: concurrent callers share one store round-trip.
    if (!this.inflight) {
      this.inflight = this.loadStatus().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }

  private async loadStatus(): Promise<SaleStatusView> {
    const snap = await this.store.getSnapshot();
    if (!snap) throw new SaleNotInitializedError();
    const view = this.toView(snap);
    if (this.statusCacheMs > 0) this.cached = { view, expiresAt: Date.now() + this.statusCacheMs };
    return view;
  }

  private toView(snap: SaleSnapshot): SaleStatusView {
    return {
      saleId: this.saleId,
      state: computeSaleState(snap),
      startsAt: new Date(snap.config.startsAt).toISOString(),
      endsAt: new Date(snap.config.endsAt).toISOString(),
      totalStock: snap.config.totalStock,
      remainingStock: snap.remainingStock,
      serverTime: new Date(snap.now).toISOString(),
    };
  }

  async purchase(rawUserId: unknown): Promise<PurchaseOutcome & { userId: string }> {
    const userId = normalizeUserId(rawUserId);
    if (!userId) throw new InvalidUserIdError();
    const outcome = await this.store.purchase(userId);
    if (outcome.result === 'NOT_INITIALIZED') throw new SaleNotInitializedError();
    if (outcome.result === 'SUCCESS') this.cached = null; // stock changed
    return { ...outcome, userId };
  }

  async getPurchase(rawUserId: unknown): Promise<{ userId: string; purchased: boolean; purchasedAt: string | null }> {
    const userId = normalizeUserId(rawUserId);
    if (!userId) throw new InvalidUserIdError();
    const p = await this.store.getPurchase(userId);
    return { userId, purchased: p !== null, purchasedAt: p ? new Date(p.purchasedAt).toISOString() : null };
  }

  async reset(config: SaleConfig): Promise<SaleStatusView & { epoch: number }> {
    const err = validateSaleConfig(config);
    if (err) throw new InvalidSaleConfigError(err);
    const snap = await this.store.reset(config);
    this.cached = null;
    return { ...this.toView(snap), epoch: snap.epoch };
  }
}

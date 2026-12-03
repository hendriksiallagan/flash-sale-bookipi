/**
 * Pure domain types and helpers. No I/O in this file so it is trivially unit-testable.
 */

export interface SaleConfig {
  /** Epoch millis (inclusive). */
  startsAt: number;
  /** Epoch millis (exclusive). */
  endsAt: number;
  totalStock: number;
}

export type SaleState = 'upcoming' | 'active' | 'sold_out' | 'ended';

export interface SaleSnapshot {
  config: SaleConfig;
  remainingStock: number;
  /** Reset counter; lets durable storage tell runs of the same sale apart. */
  epoch: number;
  /** "Now" according to the store's clock (Redis TIME in production). */
  now: number;
}

export type PurchaseOutcome =
  | { result: 'SUCCESS'; purchasedAt: number; orderId: string }
  | { result: 'ALREADY_PURCHASED'; purchasedAt: number }
  | { result: 'SOLD_OUT' }
  | { result: 'SALE_NOT_STARTED' }
  | { result: 'SALE_ENDED' };

export type PurchaseResult = PurchaseOutcome['result'];

export function computeSaleState(snapshot: Pick<SaleSnapshot, 'config' | 'remainingStock' | 'now'>): SaleState {
  const { config, remainingStock, now } = snapshot;
  if (now < config.startsAt) return 'upcoming';
  if (now >= config.endsAt) return 'ended';
  if (remainingStock <= 0) return 'sold_out';
  return 'active';
}

export function validateSaleConfig(config: SaleConfig): string | null {
  if (!Number.isSafeInteger(config.startsAt) ||
      !Number.isSafeInteger(config.endsAt) ||
      !Number.isFinite(new Date(config.startsAt).getTime()) ||
      !Number.isFinite(new Date(config.endsAt).getTime())) {
    return 'startsAt/endsAt must be valid dates';
  }

  if (config.endsAt <= config.startsAt) {
    return 'endsAt must be after startsAt';
  }

  if (!Number.isSafeInteger(config.totalStock) ||
      config.totalStock < 0) {
    return 'totalStock must be a non-negative safe integer';
  }

  return null;
}

const USER_ID_PATTERN = /^[a-z0-9._@+-]{1,64}$/;

/**
 * Canonicalises a user identifier so that "Alice@Mail.com " and "alice@mail.com"
 * count as the same person for the one-item-per-user rule.
 * Returns null when the identifier is not acceptable.
 */
export function normalizeUserId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const id = raw.trim().toLowerCase();
  return USER_ID_PATTERN.test(id) ? id : null;
}

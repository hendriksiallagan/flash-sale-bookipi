export type SaleState = 'upcoming' | 'active' | 'sold_out' | 'ended';

export interface SaleStatus {
  saleId: string;
  state: SaleState;
  startsAt: string;
  endsAt: string;
  totalStock: number;
  remainingStock: number;
  serverTime: string;
}

export type PurchaseResult = 'SUCCESS' | 'ALREADY_PURCHASED' | 'SOLD_OUT' | 'SALE_NOT_STARTED' | 'SALE_ENDED';

export interface PurchaseResponse {
  result: PurchaseResult;
  userId: string;
  message: string;
  purchasedAt?: string;
}

export interface PurchaseLookup {
  userId: string;
  purchased: boolean;
  purchasedAt: string | null;
}

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

const BASE = import.meta.env.VITE_API_URL ?? '';

async function call<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, {
      ...init,
      headers: { 'content-type': 'application/json', ...init?.headers },
    });
  } catch {
    throw new ApiError('Network error — check your connection.', 0, true);
  }
  const body = await res.json().catch(() => ({}));
  // Business outcomes (201/403/409/410) carry a `result` and are not errors for the UI.
  if (res.ok || 'result' in body) return body as T;
  throw new ApiError(body.message ?? `Request failed (${res.status})`, res.status, res.status >= 500);
}

export const api = {
  status: () => call<SaleStatus>('/api/sale'),
  purchase: (userId: string) =>
    call<PurchaseResponse>('/api/purchases', { method: 'POST', body: JSON.stringify({ userId }) }),
  lookup: (userId: string) => call<PurchaseLookup>(`/api/purchases/${encodeURIComponent(userId)}`),
};

/**
 * Retries transient failures (503 load-shedding, network blips) with jittered backoff.
 * Safe for purchases because the server is idempotent per user.
 */
export async function withRetry<T>(fn: () => Promise<T>, attempts = 3, baseMs = 300): Promise<T> {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof ApiError) || !err.retryable || i >= attempts - 1) throw err;
      await new Promise((r) => setTimeout(r, baseMs * 2 ** i + Math.random() * baseMs));
    }
  }
}

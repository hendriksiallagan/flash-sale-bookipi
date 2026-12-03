import type { SaleConfig } from './domain/sale.js';

export interface AppConfig {
  host: string;
  port: number;
  logLevel: string;
  store: 'redis' | 'memory';
  redisUrl: string;
  databaseUrl: string;
  saleId: string;
  sale: SaleConfig;
  adminToken: string | null;
  statusCacheMs: number;
  /** Number of API processes (node:cluster). >1 requires the redis store. */
  webConcurrency: number;
  corsOrigin: string | boolean;
  /** Event-loop delay (ms) above which requests are shed with 503. 0 disables. */
  maxEventLoopDelayMs: number;
}

function parseTime(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const asNumber = Number(value);
  const ms = Number.isFinite(asNumber) ? asNumber : Date.parse(value);
  if (!Number.isFinite(ms)) throw new Error(`Invalid date: ${value}`);
  return ms;
}

function int(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') {
    return fallback;
  }

  if (!/^-?\d+$/.test(value)) {
    throw new Error(`Invalid integer: ${value}`);
  }

  const n = Number(value);

  if (!Number.isSafeInteger(n)) {
    throw new Error(`Invalid integer: ${value}`);
  }

  return n;
}

/**
 * SALE_START / SALE_END accept ISO-8601 strings or epoch millis.
 * Defaults (handy for the demo): starts 30s after boot, lasts 1 hour.
 * The values are only used the first time the sale is created in the store;
 * after that the store is authoritative so every API instance agrees.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const now = Date.now();
  const startsAt = parseTime(env.SALE_START, now + 30_000);
  const endsAt = parseTime(env.SALE_END, startsAt + 60 * 60_000);
  const store = (env.STORE ?? 'redis') as AppConfig['store'];
  if (store !== 'redis' && store !== 'memory') throw new Error(`STORE must be redis|memory, got ${store}`);

  return {
    host: env.HOST ?? '0.0.0.0',
    port: int(env.PORT, 3000),
    logLevel: env.LOG_LEVEL ?? 'info',
    store,
    redisUrl: env.REDIS_URL ?? 'redis://127.0.0.1:6379',
    databaseUrl: env.DATABASE_URL ?? 'postgres://flash:flash@127.0.0.1:5432/flash',
    saleId: env.SALE_ID ?? 'limited-edition-001',
    sale: { startsAt, endsAt, totalStock: int(env.SALE_STOCK, 100) },
    adminToken: env.ADMIN_TOKEN || null,
    statusCacheMs: int(env.STATUS_CACHE_MS, 200),
    webConcurrency: int(env.WEB_CONCURRENCY, 1),
    corsOrigin: env.CORS_ORIGIN ?? true,
    maxEventLoopDelayMs: int(env.MAX_EVENT_LOOP_DELAY_MS, 1_000),
  };
}

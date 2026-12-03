import cluster from 'node:cluster';
import { loadConfig, type AppConfig } from './config.js';
import { buildApp } from './http/app.js';
import { SaleService } from './services/sale-service.js';
import { MemoryStore } from './store/memory-store.js';
import { RedisStore } from './store/redis-store.js';
import type { SaleStore } from './store/types.js';
import { validateSaleConfig } from './domain/sale.js';

async function createStore(config: AppConfig): Promise<SaleStore> {
  if (config.store === 'memory') return new MemoryStore();
  const store = new RedisStore(config.redisUrl, config.saleId);
  await store.connect();
  return store;
}

async function startInstance(config: AppConfig): Promise<void> {
  const store = await createStore(config);
  // Idempotent: only the first instance to boot creates the sale; the rest adopt it.
  const created = await store.init(config.sale);

  const service = new SaleService(store, { saleId: config.saleId, statusCacheMs: config.statusCacheMs });
  const app = await buildApp({
    service,
    store,
    adminToken: config.adminToken,
    corsOrigin: config.corsOrigin,
    maxEventLoopDelayMs: config.maxEventLoopDelayMs,
    logger: { level: config.logLevel },
  });

  await app.listen({ host: config.host, port: config.port });
  app.log.info(
    { saleId: config.saleId, store: config.store, created, pid: process.pid },
    created ? 'sale created' : 'sale already exists, adopting stored configuration',
  );

  // Graceful shutdown: stop accepting connections, drain in-flight requests, then close the store.
  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    app.log.info({ signal }, 'shutting down');
    const force = setTimeout(() => process.exit(1), 10_000);
    force.unref();
    await app.close();
    await store.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

const config = loadConfig();
const validationError = validateSaleConfig(config.sale);

if (validationError) {
  throw new Error(`Invalid sale configuration: ${validationError}`);
}

if (config.webConcurrency > 1 && cluster.isPrimary) {
  if (config.store === 'memory') {
    throw new Error('STORE=memory cannot be shared across processes; use STORE=redis with WEB_CONCURRENCY>1');
  }
  // Pin the defaults computed at boot so every worker proposes the same window.
  process.env.SALE_START = String(config.sale.startsAt);
  process.env.SALE_END = String(config.sale.endsAt);
  for (let i = 0; i < config.webConcurrency; i++) cluster.fork();
  let stopping = false;
  cluster.on('exit', (worker, code, signal) => {
    if (stopping) {
      if (Object.keys(cluster.workers ?? {}).length === 0) process.exit(0);
      return;
    }
    // Crash-only design: a dead worker is simply replaced; no state lives in it.
    console.error(`worker ${worker.process.pid} died (${code ?? signal}), restarting`);
    cluster.fork();
  });
  const stopAll = () => {
    stopping = true;
    for (const w of Object.values(cluster.workers ?? {})) w?.process.kill('SIGTERM');
  };
  process.on('SIGTERM', stopAll);
  process.on('SIGINT', stopAll);
} else {
  startInstance(config).catch((err) => {
    console.error('failed to start', err);
    process.exit(1);
  });
}

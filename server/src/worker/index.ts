import { hostname } from 'node:os';
import { Redis } from 'ioredis';
import pg from 'pg';
import { loadConfig } from '../config.js';
import { OrderPersister } from './order-persister.js';

const config = loadConfig();
// Dedicated connection: XREADGROUP BLOCK must not be subject to a short command timeout.
const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: null });
const db = new pg.Pool({ connectionString: config.databaseUrl, max: 4 });

const persister = new OrderPersister(redis, db, {
  saleId: config.saleId,
  consumer: process.env.WORKER_NAME ?? `${hostname()}-${process.pid}`,
});

async function main() {
  // Retry setup so the worker can start before Postgres/Redis are ready (docker compose).
  for (let attempt = 1; ; attempt++) {
    try {
      await persister.setup();
      break;
    } catch (err) {
      console.warn(`setup attempt ${attempt} failed: ${(err as Error).message}`);
      await new Promise((r) => setTimeout(r, Math.min(attempt * 500, 5_000)));
    }
  }
  console.info(`order worker started for sale ${config.saleId}`);
  await persister.run();
  await redis.quit();
  await db.end();
}

for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => persister.stop());

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

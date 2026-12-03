import cors from '@fastify/cors';
import underPressure from '@fastify/under-pressure';
import Fastify, { LogController, type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type { PurchaseResult } from '../domain/sale.js';
import {
  InvalidSaleConfigError,
  InvalidUserIdError,
  SaleNotInitializedError,
  type SaleService,
} from '../services/sale-service.js';
import { StoreUnavailableError, type SaleStore } from '../store/types.js';

export interface AppOptions {
  service: SaleService;
  store: SaleStore;
  adminToken?: string | null;
  logger?: FastifyServerOptions['logger'];
  corsOrigin?: string | boolean;
  /** 0 disables load shedding (used in tests). */
  maxEventLoopDelayMs?: number;
}

/** HTTP status for each business outcome of a purchase attempt. */
export const PURCHASE_HTTP_STATUS: Record<PurchaseResult, number> = {
  SUCCESS: 201,
  ALREADY_PURCHASED: 409,
  SOLD_OUT: 410,
  SALE_NOT_STARTED: 403,
  SALE_ENDED: 403,
};

const PURCHASE_MESSAGE: Record<PurchaseResult, string> = {
  SUCCESS: 'Congratulations! You secured the item.',
  ALREADY_PURCHASED: 'You have already purchased this item.',
  SOLD_OUT: 'Sorry, the item is sold out.',
  SALE_NOT_STARTED: 'The sale has not started yet.',
  SALE_ENDED: 'The sale has ended.',
};

const userIdSchema = { type: 'string', minLength: 1, maxLength: 128 } as const;

export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: opts.logger ?? false,
    // One log line per request costs a lot of throughput at 10k+ rps.
    logController: new LogController({ disableRequestLogging: true }),
    bodyLimit: 1024,
    keepAliveTimeout: 65_000,
    requestTimeout: 10_000,
    // Strict validation: {"userId": 123} is a client bug, not a user called "123".
    ajv: { customOptions: { coerceTypes: false, allowUnionTypes: true } },
  });

  await app.register(cors, { origin: opts.corsOrigin ?? true });

  if (opts.maxEventLoopDelayMs && opts.maxEventLoopDelayMs > 0) {
    // Load shedding: if this instance is saturated, reply 503 fast instead of
    // accepting work it cannot finish in time (which would cascade into timeouts).
    await app.register(underPressure, {
      maxEventLoopDelay: opts.maxEventLoopDelayMs,
      retryAfter: 1,
      message: 'Server is under heavy load, please retry.',
    });
  }

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('cache-control', 'no-store');
    return payload;
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof InvalidUserIdError || err instanceof InvalidSaleConfigError) {
      return reply.code(400).send({ error: 'BAD_REQUEST', message: err.message });
    }
    if (err instanceof StoreUnavailableError) {
      req.log.error({ err: err.cause }, 'store unavailable');
      return reply.code(503).header('retry-after', '1').send({
        error: 'SERVICE_UNAVAILABLE',
        message: 'Temporarily unavailable, please retry. Retrying is safe: you can never be charged twice.',
      });
    }
    if (err instanceof SaleNotInitializedError) {
      return reply.code(503).send({ error: 'SALE_NOT_INITIALIZED', message: err.message });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 503) {
      return reply
        .code(503)
        .header('Retry-After', '1')
        .send({ error: 'SERVICE_UNAVAILABLE', message: 'Server is busy. Please retry shortly.' });
    }

    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: 'BAD_REQUEST', message: (err as Error).message });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: 'INTERNAL_ERROR', message: 'Unexpected error' });
  });

  // Liveness: the process is up. Readiness: it can reach its store (used by the LB).
  app.get('/health', async () => ({ ok: true }));
  app.get('/ready', async (_req, reply) => {
    try {
      await opts.store.ping();
      return { ok: true };
    } catch {
      return reply.code(503).send({ ok: false });
    }
  });

  app.get('/api/sale', async () => opts.service.getStatus());

  app.post<{ Body: { userId: string } }>(
    '/api/purchases',
    {
      schema: {
        body: {
          type: 'object',
          required: ['userId'],
          properties: { userId: userIdSchema },
          additionalProperties: false,
        },
      },
    },
    async (req, reply) => {
      const outcome = await opts.service.purchase(req.body.userId);
      return reply.code(PURCHASE_HTTP_STATUS[outcome.result]).send({
        ...outcome,
        ...('purchasedAt' in outcome ? { purchasedAt: new Date(outcome.purchasedAt).toISOString() } : {}),
        message: PURCHASE_MESSAGE[outcome.result],
      });
    },
  );

  app.get<{ Params: { userId: string } }>(
    '/api/purchases/:userId',
    { schema: { params: { type: 'object', properties: { userId: userIdSchema } } } },
    async (req) => opts.service.getPurchase(req.params.userId),
  );

  if (opts.adminToken) {
    const token = opts.adminToken;
    app.post<{ Body: { totalStock: number; startsAt: string | number; endsAt: string | number } }>(
      '/api/admin/sale/reset',
      {
        schema: {
          body: {
            type: 'object',
            required: ['totalStock', 'startsAt', 'endsAt'],
            properties: {
              totalStock: { type: 'integer', minimum: 0 },
              startsAt: { type: ['string', 'number'] },
              endsAt: { type: ['string', 'number'] },
            },
          },
        },
      },
      async (req, reply) => {
        if (req.headers['x-admin-token'] !== token) {
          return reply.code(401).send({ error: 'UNAUTHORIZED', message: 'Invalid admin token' });
        }
        const toMs = (v: string | number) => (typeof v === 'number' ? v : Date.parse(v));
        return opts.service.reset({
          totalStock: req.body.totalStock,
          startsAt: toMs(req.body.startsAt),
          endsAt: toMs(req.body.endsAt),
        });
      },
    );
  }

  return app;
}

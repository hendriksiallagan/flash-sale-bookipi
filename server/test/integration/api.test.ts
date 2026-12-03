import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/http/app.js';
import { SaleService } from '../../src/services/sale-service.js';
import { MemoryStore } from '../../src/store/memory-store.js';
import { StoreUnavailableError, type SaleStore } from '../../src/store/types.js';

let app: FastifyInstance;

async function start(opts: { stock?: number; startsAt?: number; endsAt?: number; store?: SaleStore } = {}) {
  const store = opts.store ?? new MemoryStore();
  await store.init({
    startsAt: opts.startsAt ?? Date.now() - 1_000,
    endsAt: opts.endsAt ?? Date.now() + 60_000,
    totalStock: opts.stock ?? 2,
  });
  const service = new SaleService(store, { saleId: 'api-test' });
  app = await buildApp({ service, store, adminToken: 'secret' });
  return app;
}

const buy = (userId: unknown) => app.inject({ method: 'POST', url: '/api/purchases', payload: { userId } });

afterEach(async () => {
  await app?.close();
});

describe('HTTP API', () => {
  it('GET /api/sale returns the sale status', async () => {
    await start();
    const res = await app.inject('/api/sale');
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toMatchObject({ saleId: 'api-test', state: 'active', totalStock: 2, remainingStock: 2 });
  });

  it('full happy path: buy, duplicate, sold out, check', async () => {
    await start({ stock: 1 });

    const first = await buy('alice');
    expect(first.statusCode).toBe(201);
    expect(first.json()).toMatchObject({ result: 'SUCCESS', userId: 'alice' });
    expect(first.json().purchasedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const dup = await buy('ALICE');
    expect(dup.statusCode).toBe(409);
    expect(dup.json().result).toBe('ALREADY_PURCHASED');

    const late = await buy('bob');
    expect(late.statusCode).toBe(410);
    expect(late.json().result).toBe('SOLD_OUT');

    expect((await app.inject('/api/purchases/alice')).json()).toMatchObject({ purchased: true });
    expect((await app.inject('/api/purchases/bob')).json()).toMatchObject({ purchased: false, purchasedAt: null });
    expect((await app.inject('/api/sale')).json()).toMatchObject({ state: 'sold_out', remainingStock: 0 });
  });

  it('rejects purchases before the window opens', async () => {
    await start({ startsAt: Date.now() + 60_000, endsAt: Date.now() + 120_000 });
    const res = await buy('alice');
    expect(res.statusCode).toBe(403);
    expect(res.json().result).toBe('SALE_NOT_STARTED');
    expect((await app.inject('/api/sale')).json().state).toBe('upcoming');
  });

  it('rejects purchases after the window closes', async () => {
    await start({ startsAt: Date.now() - 120_000, endsAt: Date.now() - 1 });
    const res = await buy('alice');
    expect(res.statusCode).toBe(403);
    expect(res.json().result).toBe('SALE_ENDED');
  });

  it.each([[''], ['has space'], [123], [null]])('returns 400 for invalid userId %j', async (userId) => {
    await start();
    expect((await buy(userId)).statusCode).toBe(400);
  });

  it('returns 400 for a missing body field', async () => {
    await start();
    const res = await app.inject({ method: 'POST', url: '/api/purchases', payload: {} });
    expect(res.statusCode).toBe(400);
  });

  it('returns 503 with Retry-After when the store is down', async () => {
    const store = new MemoryStore();
    await start({ store });
    store.purchase = async () => {
      throw new StoreUnavailableError(new Error('ECONNREFUSED'));
    };
    const res = await buy('alice');
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
  });

  it('preserves HTTP 503 and Retry-After for overload errors', async () => {
    const store = new MemoryStore();
    await start({ store });
    store.purchase = async () => {
      throw Object.assign(
        new Error('Server overloaded'),
        { statusCode: 503 },
      );
    };
    const res = await buy('alice');
    expect(res.statusCode).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.json()).toMatchObject({
      error: 'SERVICE_UNAVAILABLE',
    });
  });

  it('readiness reflects store health', async () => {
    const store = new MemoryStore();
    await start({ store });
    expect((await app.inject('/ready')).statusCode).toBe(200);
    store.ping = async () => {
      throw new Error('down');
    };
    expect((await app.inject('/ready')).statusCode).toBe(503);
  });

  it('admin reset requires the token and resets stock and buyers', async () => {
    await start({ stock: 1 });
    await buy('alice');
    const body = { totalStock: 5, startsAt: Date.now() - 1_000, endsAt: new Date(Date.now() + 60_000).toISOString() };

    const denied = await app.inject({ method: 'POST', url: '/api/admin/sale/reset', payload: body });
    expect(denied.statusCode).toBe(401);

    const ok = await app.inject({
      method: 'POST',
      url: '/api/admin/sale/reset',
      payload: body,
      headers: { 'x-admin-token': 'secret' },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ totalStock: 5, remainingStock: 5, epoch: 2 });
    expect((await buy('alice')).statusCode).toBe(201);
  });
});

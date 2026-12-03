import { describe, expect, it, vi } from 'vitest';
import {
  InvalidSaleConfigError,
  InvalidUserIdError,
  SaleNotInitializedError,
  SaleService,
} from '../../src/services/sale-service.js';
import { MemoryStore } from '../../src/store/memory-store.js';

const window = { startsAt: Date.now() - 1_000, endsAt: Date.now() + 60_000, totalStock: 3 };

async function setup(statusCacheMs = 0) {
  const store = new MemoryStore();
  await store.init(window);
  return { store, service: new SaleService(store, { saleId: 'test', statusCacheMs }) };
}

describe('SaleService', () => {
  it('normalises user ids so casing cannot bypass the one-per-user rule', async () => {
    const { service } = await setup();
    expect((await service.purchase('Bob')).result).toBe('SUCCESS');
    expect((await service.purchase(' bob ')).result).toBe('ALREADY_PURCHASED');
    expect(await service.getPurchase('BOB')).toMatchObject({ userId: 'bob', purchased: true });
  });

  it('rejects invalid user ids before touching the store', async () => {
    const { service, store } = await setup();
    const spy = vi.spyOn(store, 'purchase');
    await expect(service.purchase('not valid!')).rejects.toBeInstanceOf(InvalidUserIdError);
    expect(spy).not.toHaveBeenCalled();
  });

  it('builds a status view', async () => {
    const { service } = await setup();
    const status = await service.getStatus();
    expect(status).toMatchObject({ saleId: 'test', state: 'active', totalStock: 3, remainingStock: 3 });
  });

  it('coalesces concurrent status reads into one store call (single-flight) and caches briefly', async () => {
    const { service, store } = await setup(10_000);
    const spy = vi.spyOn(store, 'getSnapshot');
    await Promise.all(Array.from({ length: 100 }, () => service.getStatus()));
    await service.getStatus();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('invalidates the local status cache after a successful purchase', async () => {
    const { service } = await setup(10_000);
    expect((await service.getStatus()).remainingStock).toBe(3);
    await service.purchase('x');
    expect((await service.getStatus()).remainingStock).toBe(2);
  });

  it('surfaces an uninitialised sale', async () => {
    const service = new SaleService(new MemoryStore(), { saleId: 'none' });
    await expect(service.getStatus()).rejects.toBeInstanceOf(SaleNotInitializedError);
    await expect(service.purchase('a')).rejects.toBeInstanceOf(SaleNotInitializedError);
  });

  it('validates reset input', async () => {
    const { service } = await setup();
    await expect(service.reset({ startsAt: 10, endsAt: 5, totalStock: 1 })).rejects.toBeInstanceOf(
      InvalidSaleConfigError,
    );
  });
});

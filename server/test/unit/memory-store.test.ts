import { beforeEach, describe, expect, it } from 'vitest';
import { MemoryStore } from '../../src/store/memory-store.js';

describe('MemoryStore', () => {
  let now: number;
  let store: MemoryStore;

  beforeEach(async () => {
    now = 1_500;
    store = new MemoryStore(() => now);
    await store.init({ startsAt: 1_000, endsAt: 2_000, totalStock: 2 });
  });

  it('init is idempotent: a second instance does not overwrite the sale', async () => {
    expect(await store.init({ startsAt: 0, endsAt: 1, totalStock: 99 })).toBe(false);
    expect((await store.getSnapshot())!.config.totalStock).toBe(2);
  });

  it('sells until stock runs out, then reports SOLD_OUT', async () => {
    expect((await store.purchase('a')).result).toBe('SUCCESS');
    expect((await store.purchase('b')).result).toBe('SUCCESS');
    expect((await store.purchase('c')).result).toBe('SOLD_OUT');
    expect((await store.getSnapshot())!.remainingStock).toBe(0);
    expect(store.orders.map((o) => o.userId)).toEqual(['a', 'b']);
  });

  it('enforces one item per user and returns the original purchase time', async () => {
    const first = await store.purchase('a');
    now = 1_600;
    const second = await store.purchase('a');
    expect(second).toEqual({
      result: 'ALREADY_PURCHASED',
      purchasedAt: first.result === 'SUCCESS' ? first.purchasedAt : -1,
    });
    expect((await store.getSnapshot())!.remainingStock).toBe(1);
  });

  it('reports ALREADY_PURCHASED rather than SOLD_OUT to a winner who retries', async () => {
    await store.purchase('a');
    await store.purchase('b');
    expect((await store.purchase('a')).result).toBe('ALREADY_PURCHASED');
  });

  it('rejects purchases outside the window', async () => {
    now = 999;
    expect((await store.purchase('a')).result).toBe('SALE_NOT_STARTED');
    now = 2_000;
    expect((await store.purchase('a')).result).toBe('SALE_ENDED');
    expect((await store.getSnapshot())!.remainingStock).toBe(2);
  });

  it('never oversells under concurrent calls', async () => {
    await store.reset({ startsAt: 1_000, endsAt: 2_000, totalStock: 50 });
    const results = await Promise.all(Array.from({ length: 1_000 }, (_, i) => store.purchase(`u${i % 400}`)));
    const wins = results.filter((r) => r.result === 'SUCCESS');
    expect(wins).toHaveLength(50);
    expect(new Set(store.orders.map((o) => o.userId)).size).toBe(50);
  });

  it('reset clears buyers and bumps the epoch', async () => {
    await store.purchase('a');
    const snap = await store.reset({ startsAt: 1_000, endsAt: 2_000, totalStock: 1 });
    expect(snap.epoch).toBe(2);
    expect(await store.getPurchase('a')).toBeNull();
  });
});

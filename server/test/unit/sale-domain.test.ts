import { describe, expect, it } from 'vitest';
import { computeSaleState, normalizeUserId, validateSaleConfig } from '../../src/domain/sale.js';

const config = { startsAt: 1_000, endsAt: 2_000, totalStock: 10 };

describe('computeSaleState', () => {
  it('is upcoming before the start', () => {
    expect(computeSaleState({ config, remainingStock: 10, now: 999 })).toBe('upcoming');
  });
  it('is active from the start (inclusive)', () => {
    expect(computeSaleState({ config, remainingStock: 10, now: 1_000 })).toBe('active');
  });
  it('is sold_out inside the window with no stock', () => {
    expect(computeSaleState({ config, remainingStock: 0, now: 1_500 })).toBe('sold_out');
  });
  it('is ended at the end time (exclusive) even with stock left', () => {
    expect(computeSaleState({ config, remainingStock: 5, now: 2_000 })).toBe('ended');
  });
});

describe('normalizeUserId', () => {
  it('trims and lower-cases so the same person cannot buy twice with different casing', () => {
    expect(normalizeUserId('  Alice@Example.COM ')).toBe('alice@example.com');
  });
  it.each([
    ['', ''],
    ['spaces', 'a b'],
    ['too long', 'x'.repeat(65)],
    ['symbols', 'bob;drop'],
  ])('rejects %s', (_label, value) => {
    expect(normalizeUserId(value)).toBeNull();
  });
  it('rejects non-strings', () => {
    expect(normalizeUserId(42)).toBeNull();
    expect(normalizeUserId(undefined)).toBeNull();
  });
});

describe('validateSaleConfig', () => {
  it('accepts a valid config', () => expect(validateSaleConfig(config)).toBeNull());
  it('rejects end before start', () => expect(validateSaleConfig({ ...config, endsAt: 500 })).toMatch(/after/));
  it('rejects negative / fractional stock', () => {
    expect(validateSaleConfig({ ...config, totalStock: -1 })).toMatch(/totalStock/);
    expect(validateSaleConfig({ ...config, totalStock: 1.5 })).toMatch(/totalStock/);
  });
  it('rejects NaN dates', () => expect(validateSaleConfig({ ...config, startsAt: NaN })).toMatch(/valid/));
});

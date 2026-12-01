import { parseArgs } from 'node:util';

export function opts<T extends Record<string, string>>(defaults: T): T {
  const { values } = parseArgs({
    options: Object.fromEntries(Object.keys(defaults).map((k) => [k, { type: 'string' as const }])),
    strict: true,
  });
  const out: Record<string, string> = { ...defaults };
  for (const k of Object.keys(defaults)) {
    const envKey = k.toUpperCase().replace(/-/g, '_');
    out[k] = (values[k] as string | undefined) ?? process.env[envKey] ?? defaults[k]!;
  }
  return out as T;
}

export async function resetSale(target: string, token: string, totalStock: number, durationMs = 10 * 60_000) {
  const res = await fetch(`${target}/api/admin/sale/reset`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-token': token },
    body: JSON.stringify({ totalStock, startsAt: Date.now() - 1_000, endsAt: Date.now() + durationMs }),
  });
  if (!res.ok) throw new Error(`reset failed: ${res.status} ${await res.text()} (is ADMIN_TOKEN set on the server?)`);
  return (await res.json()) as { epoch: number; saleId: string; totalStock: number };
}

export function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

export const fmt = (n: number, d = 1) => n.toLocaleString('en-US', { maximumFractionDigits: d });

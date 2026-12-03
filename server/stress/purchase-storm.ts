/**
 * Correctness-under-load stress test ("the thundering herd").
 *
 * Simulates N distinct users hammering POST /api/purchases at the same moment, many of them
 * double/triple-clicking, against a small stock. Then it VERIFIES the invariants that matter:
 *
 *   1. successes == min(stock, users)          -> no overselling, no underselling
 *   2. every winner is unique                  -> one item per user
 *   3. every SUCCESS the client saw is backed by server state (GET /api/purchases/:userId for ALL users)
 *   4. no "phantom" purchases
 *   5. remaining stock reported by the API is correct
 *   6. (optional, with --database-url) Postgres ends up with exactly `stock` orders for this run
 *   7. no request failed after (idempotent) client retries
 *
 * Usage:
 *   npm run stress -- --target http://localhost:3000 --users 20000 --stock 500 --concurrency 1000
 */
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { Agent, request } from 'undici';
import { fmt, opts, percentile, resetSale } from './lib.js';

const o = opts({
  target: 'http://localhost:3000',
  'admin-token': 'dev-admin-token',
  users: '20000',
  stock: '500',
  /** Extra duplicate requests per user (0..n), simulating impatient double-clicks. */
  'dup-per-user': '2',
  /** Fraction of users that send duplicates. */
  'dup-ratio': '0.5',
  concurrency: '1000',
  'database-url': '',
  'persist-timeout-ms': '15000',
  'max-retries': '3',
});

const users = Number(o.users);
const stock = Number(o.stock);
const concurrency = Number(o.concurrency);
const dupPerUser = Number(o['dup-per-user']);
const dupRatio = Number(o['dup-ratio']);

const agent = new Agent({ connections: concurrency, pipelining: 1, keepAliveTimeout: 30_000 });

type Outcome = { userId: string; status: number; result: string; ms: number; retries: number; sawError: boolean };

const maxRetries = Number(o['max-retries']);

async function once(userId: string): Promise<{ status: number; result: string }> {
  try {
    const res = await request(`${o.target}/api/purchases`, {
      method: 'POST',
      dispatcher: agent,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId }),
    });
    const body = (await res.body.json()) as { result?: string; error?: string };
    return { status: res.statusCode, result: body.result ?? body.error ?? 'UNKNOWN' };
  } catch (err) {
    return { status: 0, result: `NETWORK_ERROR:${(err as Error).name}` };
  }
}

/**
 * Behaves like a well-written client: retries 5xx / network errors with backoff.
 * This is safe ONLY because purchase is idempotent per user — a retry after an
 * ambiguous failure can never buy a second item, it just answers ALREADY_PURCHASED.
 */
async function attempt(userId: string): Promise<Outcome> {
  const t0 = performance.now();
  let r = await once(userId);
  let retries = 0;
  let sawError = false;
  while ((r.status === 0 || r.status >= 500) && retries < maxRetries) {
    sawError = true;
    retries++;
    await new Promise((res) => setTimeout(res, 50 * 2 ** retries + Math.random() * 50));
    r = await once(userId);
  }
  return { userId, ...r, ms: performance.now() - t0, retries, sawError };
}

/** Runs `tasks` with at most `limit` in flight. */
async function pool<T>(items: string[], limit: number, fn: (x: string) => Promise<T>): Promise<T[]> {
  const out: T[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]!);
      }
    }),
  );
  return out;
}

function shuffle<T>(a: T[]): T[] {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

async function main() {
  const run = Date.now().toString(36);
  const sale = await resetSale(o.target, o['admin-token'], stock);

  const ids = Array.from({ length: users }, (_, i) => `storm-${run}-${i}`);
  const requests = [...ids];
  for (const id of ids) if (Math.random() < dupRatio) for (let d = 0; d < dupPerUser; d++) requests.push(id);
  shuffle(requests);

  console.log(`\n⚡ Flash-sale storm → ${o.target}`);
  console.log(
    `   sale=${sale.saleId} epoch=${sale.epoch} stock=${stock} users=${fmt(users, 0)} requests=${fmt(requests.length, 0)} concurrency=${concurrency}\n`,
  );

  const t0 = performance.now();
  const outcomes = await pool(requests, concurrency, attempt);
  const elapsed = (performance.now() - t0) / 1000;

  // ---- metrics
  const byResult = new Map<string, number>();
  const byStatus = new Map<number, number>();
  for (const r of outcomes) {
    byResult.set(r.result, (byResult.get(r.result) ?? 0) + 1);
    byStatus.set(r.status, (byStatus.get(r.status) ?? 0) + 1);
  }
  const lat = outcomes.map((r) => r.ms).sort((a, b) => a - b);

  console.log('Results');
  console.table(Object.fromEntries([...byResult].sort((a, b) => b[1] - a[1]).map(([k, v]) => [k, { count: v }])));
  console.log('HTTP status', Object.fromEntries(byStatus));
  console.log(
    `Throughput ${fmt(outcomes.length / elapsed, 0)} req/s over ${fmt(elapsed, 2)}s | latency ms ` +
      `p50=${fmt(percentile(lat, 50))} p95=${fmt(percentile(lat, 95))} p99=${fmt(percentile(lat, 99))} max=${fmt(lat.at(-1) ?? 0)}\n`,
  );

  const retried = outcomes.reduce((n, r) => n + r.retries, 0);
  if (retried) console.log(`Client retries after 5xx/network errors: ${retried}\n`);

  // ---- invariants (ground truth = server state, not just what clients saw)
  const checks: [string, boolean, string][] = [];
  const expected = Math.min(stock, users);
  const successUsers = outcomes.filter((r) => r.result === 'SUCCESS').map((r) => r.userId);

  const truth = await pool(ids, 500, async (id) => {
    const res = await request(`${o.target}/api/purchases/${id}`, { dispatcher: agent });
    return { id, purchased: ((await res.body.json()) as { purchased: boolean }).purchased };
  });
  const owners = new Set(truth.filter((t) => t.purchased).map((t) => t.id));
  checks.push(['users owning an item == min(stock, users)', owners.size === expected, `${owners.size} vs ${expected}`]);
  checks.push([
    'no user received SUCCESS twice',
    new Set(successUsers).size === successUsers.length,
    `${successUsers.length} SUCCESS responses`,
  ]);
  checks.push(['every SUCCESS response is backed by server state', successUsers.every((u) => owners.has(u)), '']);
  // A user can own an item without having seen SUCCESS only if their request failed
  // ambiguously (e.g. connection dropped after commit) and the retry said ALREADY_PURCHASED.
  const errored = new Set(outcomes.filter((r) => r.sawError).map((r) => r.userId));
  const successSet = new Set(successUsers);
  const phantom = [...owners].filter((u) => !successSet.has(u) && !errored.has(u));
  checks.push([
    'no phantom purchases',
    phantom.length === 0,
    `${owners.size - successSet.size} recovered via idempotent retry`,
  ]);

  //const errors = outcomes.filter((r) => r.status === 0 || r.status >= 500).length;
  const validOutcomes: Record<string, number> = {
    SUCCESS: 201,
    ALREADY_PURCHASED: 409,
    SOLD_OUT: 410,
  };
  const errors = outcomes.filter(
    (r) => validOutcomes[r.result] !== r.status,
  ).length;
  checks.push(['no request failed after retries', errors === 0, `${errors} failed`]);

  const status = (await (await fetch(`${o.target}/api/sale`)).json()) as { remainingStock: number };
  const expectRemaining = Math.max(0, stock - users);
  checks.push(['API remainingStock correct', status.remainingStock === expectRemaining, `${status.remainingStock}`]);

  if (o['database-url']) {
    const db = new pg.Pool({ connectionString: o['database-url'] });
    const deadline = Date.now() + Number(o['persist-timeout-ms']);
    let rows = 0;
    const t = performance.now();
    while (Date.now() < deadline) {
      rows = Number(
        (await db.query('SELECT count(*) FROM orders WHERE sale_id=$1 AND epoch=$2', [sale.saleId, sale.epoch])).rows[0]
          .count,
      );
      if (rows >= expected) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    await db.end();
    checks.push([
      'Postgres has exactly `stock` orders (async worker)',
      rows === expected,
      `${rows} rows, drained in ${fmt((performance.now() - t) / 1000, 2)}s after storm`,
    ]);
  }

  console.log('Invariants');
  for (const [name, ok, detail] of checks) console.log(`  ${ok ? '✅' : '❌'} ${name.padEnd(55)} ${detail}`);
  await agent.close();
  const failed = checks.filter((c) => !c[1]).length;
  console.log(failed ? `\n${failed} invariant(s) FAILED` : '\nAll invariants hold ✔');
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

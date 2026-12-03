/**
 * Raw throughput benchmark with autocannon.
 *
 * Phase 1 "buy":    every request is a NEW user against a very large stock, so each one runs the
 *                   full write path (Lua: check + decrement + record + XADD).
 * Phase 2 "soldout": stock = 0, the steady state after the first second of a real flash sale.
 * Phase 3 "status": GET /api/sale, the endpoint thousands of waiting clients poll.
 *
 * Usage: npm run stress:throughput -- --target http://localhost:3000 --duration 15 --connections 200
 */
import autocannon from 'autocannon';
import { fmt, opts, resetSale } from './lib.js';

const o = opts({
  target: 'http://localhost:3000',
  'admin-token': 'dev-admin-token',
  duration: '15',
  connections: '200',
});

async function bench(title: string, extra: Partial<autocannon.Options>) {
  const result = await autocannon({
    url: o.target,
    connections: Number(o.connections),
    duration: Number(o.duration),
    ...extra,
  });
  const non2xx = result.non2xx;
  return {
    phase: title,
    'req/s (avg)': fmt(result.requests.average, 0),
    'p50 ms': result.latency.p50,
    'p99 ms': result.latency.p99,
    'max ms': result.latency.max,
    requests: result.requests.total,
    errors: result.errors + result.timeouts,
    'non-2xx': non2xx,
  };
}

function purchaseRequests(prefix: string): autocannon.Request[] {
  let n = 0;
  return [
    {
      method: 'POST',
      path: '/api/purchases',
      headers: { 'content-type': 'application/json' },
      setupRequest: (req) => ({ ...req, body: JSON.stringify({ userId: `${prefix}-${n++}` }) }),
    },
  ];
}

async function main() {
  const rows = [];
  const run = Date.now().toString(36);

  await resetSale(o.target, o['admin-token'], 100_000_000);
  rows.push(await bench('buy (unique users, stock available)', { requests: purchaseRequests(`tp-${run}`) }));

  await resetSale(o.target, o['admin-token'], 0);
  rows.push(await bench('buy (sold out)', { requests: purchaseRequests(`so-${run}`) }));

  rows.push(await bench('GET /api/sale (status polling)', { requests: [{ method: 'GET', path: '/api/sale' }] }));

  console.table(rows);
  console.log(
    'Note: in "buy (unique users)" every 201 is a real sale; non-2xx in the sold-out phase are the expected 410s.',
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

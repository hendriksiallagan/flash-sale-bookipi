/**
 * Lua scripts executed atomically inside Redis. Redis runs one script at a time,
 * so there is no interleaving between the "check" and the "write" — this is the core
 * concurrency-control mechanism of the whole system (no locks, no retries).
 *
 * Keys share the hash tag `{saleId}` so they live on the same slot in Redis Cluster.
 */

/** KEYS: meta, buyers, orders(unused, declared for cluster slot checks)  ARGV: startsAt, endsAt, totalStock, force('1'|'0') */
export const INIT_SALE = `
local force = ARGV[4] == '1'
if (not force) and redis.call('EXISTS', KEYS[1]) == 1 then
  return 0
end
local epoch = tonumber(redis.call('HGET', KEYS[1], 'epoch') or '0') + 1
-- The orders stream is intentionally kept: events not yet persisted by the worker
-- must survive a reset. Each event carries its epoch so runs never collide in the DB.
redis.call('DEL', KEYS[1], KEYS[2])
redis.call('HSET', KEYS[1],
  'startsAt', ARGV[1], 'endsAt', ARGV[2],
  'totalStock', ARGV[3], 'remaining', ARGV[3], 'epoch', epoch)
return 1
`;

/**
 * KEYS: meta, buyers, orders  ARGV: userId
 * Returns: { result, purchasedAt?, orderId? }
 *
 * Decision order (mirrored by MemoryStore):
 *   1. already bought  -> ALREADY_PURCHASED (idempotent: a retry after a timeout is safe)
 *   2. window closed   -> SALE_NOT_STARTED / SALE_ENDED   (Redis TIME = one clock for all API nodes)
 *   3. no stock        -> SOLD_OUT
 *   4. otherwise       -> decrement, record buyer, append order event to the stream (outbox)
 */
export const PURCHASE = `
local prev = redis.call('HGET', KEYS[2], ARGV[1])
if prev then
  return {'ALREADY_PURCHASED', prev}
end
local m = redis.call('HMGET', KEYS[1], 'startsAt', 'endsAt', 'remaining', 'epoch')
if not m[1] then
  return {'NOT_INITIALIZED'}
end
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
if now < tonumber(m[1]) then
  return {'SALE_NOT_STARTED'}
end
if now >= tonumber(m[2]) then
  return {'SALE_ENDED'}
end
if tonumber(m[3]) <= 0 then
  return {'SOLD_OUT'}
end
local ordersType = redis.call('TYPE', KEYS[3]).ok

if ordersType ~= 'none' and ordersType ~= 'stream' then
  return redis.error_reply('INVALID_ORDERS_KEY_TYPE')
end
local ts = string.format('%d', now)
redis.call('HINCRBY', KEYS[1], 'remaining', -1)
redis.call('HSET', KEYS[2], ARGV[1], ts)
local id = redis.call('XADD', KEYS[3], '*', 'userId', ARGV[1], 'purchasedAt', ts, 'epoch', m[4])
return {'SUCCESS', ts, id}
`;

/** KEYS: meta  Returns: { startsAt, endsAt, totalStock, remaining, epoch, now } or {} */
export const SNAPSHOT = `
local m = redis.call('HMGET', KEYS[1], 'startsAt', 'endsAt', 'totalStock', 'remaining', 'epoch')
if not m[1] then
  return {}
end
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
return {m[1], m[2], m[3], m[4], m[5], string.format('%d', now)}
`;

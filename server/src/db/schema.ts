/**
 * Durable record of every successful purchase.
 * The primary key makes persistence idempotent: replaying the same stream
 * entry (worker crash before XACK, reclaim by another worker) is a no-op.
 */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS orders (
  sale_id      TEXT        NOT NULL,
  epoch        INTEGER     NOT NULL,
  user_id      TEXT        NOT NULL,
  order_id     TEXT        NOT NULL,
  purchased_at TIMESTAMPTZ NOT NULL,
  persisted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (sale_id, epoch, user_id)
);
`;

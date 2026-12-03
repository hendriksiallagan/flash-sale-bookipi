import { useState, type FormEvent } from 'react';
import { ApiError, api, withRetry, type PurchaseResult, type SaleState } from './api';
import { formatCountdown, useSaleStatus } from './useSaleStatus';

type Tone = 'success' | 'info' | 'warning' | 'error';
interface Feedback {
  tone: Tone;
  title: string;
  detail: string;
}

const RESULT_FEEDBACK: Record<PurchaseResult, Omit<Feedback, 'detail'>> = {
  SUCCESS: { tone: 'success', title: 'You got it!' },
  ALREADY_PURCHASED: { tone: 'info', title: 'Already yours' },
  SOLD_OUT: { tone: 'warning', title: 'Sold out' },
  SALE_NOT_STARTED: { tone: 'warning', title: 'Not yet' },
  SALE_ENDED: { tone: 'warning', title: 'Sale ended' },
};

const STATE_LABEL: Record<SaleState, string> = {
  upcoming: 'Upcoming',
  active: 'Live now',
  sold_out: 'Sold out',
  ended: 'Ended',
};

const STORAGE_KEY = 'flash-sale:userId';

function loadUserId(): string {
  try {
    return localStorage.getItem(STORAGE_KEY) ?? '';
  } catch {
    return '';
  }
}

function saveUserId(id: string) {
  try {
    localStorage.setItem(STORAGE_KEY, id);
  } catch {
    /* storage unavailable: not important */
  }
}

const time = (iso?: string | null) => (iso ? new Date(iso).toLocaleTimeString() : '');

export function App() {
  const { status, error, now, refresh } = useSaleStatus();
  const [userId, setUserId] = useState(loadUserId);
  const [busy, setBusy] = useState<'buy' | 'check' | null>(null);
  const [feedback, setFeedback] = useState<Feedback | null>(null);

  const trimmed = userId.trim();
  const canBuy = status?.state === 'active' && trimmed.length > 0 && busy === null;

  async function onBuy(e: FormEvent) {
    e.preventDefault();
    if (!canBuy) return;
    saveUserId(trimmed);
    setBusy('buy');
    setFeedback(null);
    try {
      const res = await withRetry(() => api.purchase(trimmed));
      const base = RESULT_FEEDBACK[res.result];
      const detail =
        res.result === 'SUCCESS' || res.result === 'ALREADY_PURCHASED'
          ? `${res.message} Secured at ${time(res.purchasedAt)}.`
          : res.message;
      setFeedback({ ...base, detail });
      void refresh();
    } catch (err) {
      setFeedback({
        tone: 'error',
        title: err instanceof ApiError && err.status === 400 ? 'Check your ID' : 'Something went wrong',
        detail: (err as Error).message,
      });
    } finally {
      setBusy(null);
    }
  }

  async function onCheck() {
    if (!trimmed || busy) return;
    setBusy('check');
    try {
      const res = await api.lookup(trimmed);
      setFeedback(
        res.purchased
          ? {
              tone: 'success',
              title: 'Confirmed',
              detail: `${res.userId} secured an item at ${time(res.purchasedAt)}.`,
            }
          : { tone: 'info', title: 'No purchase found', detail: `${res.userId} has not secured an item.` },
      );
    } catch (err) {
      setFeedback({ tone: 'error', title: 'Lookup failed', detail: (err as Error).message });
    } finally {
      setBusy(null);
    }
  }

  const startsAt = status ? Date.parse(status.startsAt) : 0;
  const endsAt = status ? Date.parse(status.endsAt) : 0;
  const sold = status ? status.totalStock - status.remainingStock : 0;
  const pct = status && status.totalStock > 0 ? (sold / status.totalStock) * 100 : 0;

  return (
    <main className="page">
      <header className="topbar">
        <span className="brand">DROP/001</span>
        {status && (
          <span className={`pill pill-${status.state}`} data-testid="sale-state">
            {STATE_LABEL[status.state]}
          </span>
        )}
      </header>

      <section className="card">
        <div className="product">
          <div className="product-art" aria-hidden="true">
            <div className="ring" />
            <div className="ring ring-2" />
            <span className="serial">№ {status?.totalStock ?? '—'}</span>
          </div>
          <div className="product-info">
            <p className="eyebrow">Limited edition · one per person</p>
            <h1>Aurora Chronograph</h1>
            <p className="price">$249</p>

            {status ? (
              <>
                <div className="clock" data-testid="countdown">
                  {status.state === 'upcoming' &&
                    (startsAt - now > 0 ? (
                      <>
                        <span>Starts in</span>
                        <strong>{formatCountdown(startsAt - now)}</strong>
                      </>
                    ) : (
                      <span>Starting…</span>
                    ))}
                  {(status.state === 'active' || status.state === 'sold_out') && (
                    <>
                      <span>Ends in</span>
                      <strong>{formatCountdown(endsAt - now)}</strong>
                    </>
                  )}
                  {status.state === 'ended' && <span>Ended at {new Date(endsAt).toLocaleString()}</span>}
                </div>

                <div
                  className="meter"
                  role="meter"
                  aria-valuemin={0}
                  aria-valuemax={status.totalStock}
                  aria-valuenow={status.remainingStock}
                  aria-label="Remaining stock"
                >
                  <div className="meter-fill" style={{ width: `${pct}%` }} />
                </div>
                <p className="stock" data-testid="stock">
                  <strong>{status.remainingStock.toLocaleString()}</strong> of {status.totalStock.toLocaleString()} left
                </p>
              </>
            ) : (
              <p className="muted">{error ? `Cannot reach the sale server: ${error}` : 'Loading sale…'}</p>
            )}
          </div>
        </div>

        <form className="buy" onSubmit={onBuy}>
          <label htmlFor="userId">Username or email</label>
          <div className="row">
            <input
              id="userId"
              value={userId}
              onChange={(e) => setUserId(e.target.value)}
              placeholder="e.g. alice@example.com"
              autoComplete="username"
              maxLength={64}
            />
            <button type="submit" className="primary" disabled={!canBuy}>
              {busy === 'buy' ? 'Securing…' : 'Buy Now'}
            </button>
          </div>
          <button type="button" className="link" onClick={onCheck} disabled={!trimmed || busy !== null}>
            {busy === 'check' ? 'Checking…' : 'Did I get one? Check my purchase'}
          </button>
        </form>

        {feedback && (
          <div className={`feedback feedback-${feedback.tone}`} role="status" aria-live="polite">
            <strong>{feedback.title}</strong>
            <span>{feedback.detail}</span>
          </div>
        )}
      </section>

      <footer className="muted small">Sale ID: {status?.saleId ?? '—'} · status refreshes every 1.5s</footer>
    </main>
  );
}

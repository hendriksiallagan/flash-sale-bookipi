import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type SaleStatus } from './api';

/**
 * Polls the sale status and keeps a ticking "server now" for the countdown.
 * The offset between the server clock and the browser clock is measured on every poll,
 * so a user with a wrong system clock still sees the correct countdown.
 */
export function useSaleStatus(pollMs = 1_500) {
  const [status, setStatus] = useState<SaleStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const offset = useRef(0);

  // State is only updated in the promise callbacks, i.e. when the response arrives.
  const refresh = useCallback(
    () =>
      api.status().then(
        (s) => {
          offset.current = Date.parse(s.serverTime) - Date.now();
          setStatus(s);
          setError(null);
        },
        (e: Error) => setError(e.message),
      ),
    [],
  );

  useEffect(() => {
    void refresh();
    const poll = setInterval(refresh, pollMs);
    const tick = setInterval(() => setNow(Date.now() + offset.current), 250);
    return () => {
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [refresh, pollMs]);

  // Don't wait for the next poll when the sale opens or closes: ask the server right at the boundary,
  // so the button enables the moment the countdown reaches zero.
  const boundary =
    status?.state === 'upcoming'
      ? Date.parse(status.startsAt)
      : status?.state === 'active' || status?.state === 'sold_out'
        ? Date.parse(status.endsAt)
        : null;
  useEffect(() => {
    if (boundary === null) return;
    const delay = boundary - (Date.now() + offset.current) + 50;
    // Only near the boundary; if the server still disagrees afterwards (clock skew), the regular poll takes over.
    if (delay > pollMs || delay < -pollMs) return;
    const t = setTimeout(refresh, Math.max(0, delay));
    return () => clearTimeout(t);
  }, [boundary, refresh, pollMs, now]);

  return { status, error, now, refresh };
}

export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return [h, m, s].map((n) => String(n).padStart(2, '0')).join(':');
}

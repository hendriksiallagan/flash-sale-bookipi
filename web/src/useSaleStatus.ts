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

  const refresh = useCallback(async () => {
    try {
      const s = await api.status();
      offset.current = Date.parse(s.serverTime) - Date.now();
      setStatus(s);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const poll = setInterval(refresh, pollMs);
    const tick = setInterval(() => setNow(Date.now() + offset.current), 250);
    return () => {
      clearInterval(poll);
      clearInterval(tick);
    };
  }, [refresh, pollMs]);

  return { status, error, now, refresh };
}

export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return [h, m, s].map((n) => String(n).padStart(2, '0')).join(':');
}

import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from './App';
import { formatCountdown } from './useSaleStatus';

const status = (over: Record<string, unknown> = {}) => ({
  saleId: 'demo',
  state: 'active',
  startsAt: new Date(Date.now() - 1_000).toISOString(),
  endsAt: new Date(Date.now() + 60_000).toISOString(),
  totalStock: 100,
  remainingStock: 42,
  serverTime: new Date().toISOString(),
  ...over,
});

function mockFetch(routes: Record<string, () => { status: number; body: unknown }>) {
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    const key = `${init?.method ?? 'GET'} ${url}`;
    const route = Object.entries(routes).find(([k]) => key.startsWith(k))?.[1];
    if (!route) throw new Error(`unexpected ${key}`);
    const { status: code, body } = route();
    return new Response(JSON.stringify(body), { status: code });
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('App', () => {
  it('shows sale status and remaining stock', async () => {
    mockFetch({ 'GET /api/sale': () => ({ status: 200, body: status() }) });
    render(<App />);
    expect(await screen.findByTestId('sale-state')).toHaveTextContent('Live now');
    expect(screen.getByTestId('stock')).toHaveTextContent('42 of 100 left');
  });

  it('buys and shows success', async () => {
    const fetch = mockFetch({
      'GET /api/sale': () => ({ status: 200, body: status() }),
      'POST /api/purchases': () => ({
        status: 201,
        body: {
          result: 'SUCCESS',
          userId: 'alice',
          message: 'Congratulations!',
          purchasedAt: new Date().toISOString(),
        },
      }),
    });
    render(<App />);
    await screen.findByText('Live now');
    await userEvent.type(screen.getByLabelText(/username or email/i), 'alice');
    await userEvent.click(screen.getByRole('button', { name: 'Buy Now' }));
    expect(await screen.findByRole('status')).toHaveTextContent('You got it!');
    const post = fetch.mock.calls.find(([, init]) => init?.method === 'POST')!;
    expect(JSON.parse(post[1]!.body as string)).toEqual({ userId: 'alice' });
  });

  it.each([
    ['ALREADY_PURCHASED', 409, 'Already yours'],
    ['SOLD_OUT', 410, 'Sold out'],
    ['SALE_ENDED', 403, 'Sale ended'],
  ])('shows feedback for %s', async (result, code, title) => {
    mockFetch({
      'GET /api/sale': () => ({ status: 200, body: status() }),
      'POST /api/purchases': () => ({ status: code, body: { result, userId: 'bob', message: 'msg' } }),
    });
    render(<App />);
    await screen.findByText('Live now');
    await userEvent.type(screen.getByLabelText(/username or email/i), 'bob');
    await userEvent.click(screen.getByRole('button', { name: 'Buy Now' }));
    expect(await screen.findByRole('status')).toHaveTextContent(title);
  });

  it('disables Buy Now when the sale is not active', async () => {
    mockFetch({ 'GET /api/sale': () => ({ status: 200, body: status({ state: 'upcoming' }) }) });
    render(<App />);
    await screen.findByText('Upcoming');
    await userEvent.type(screen.getByLabelText(/username or email/i), 'carol');
    expect(screen.getByRole('button', { name: 'Buy Now' })).toBeDisabled();
  });

  it('retries once on 503 and then succeeds', async () => {
    let calls = 0;
    mockFetch({
      'GET /api/sale': () => ({ status: 200, body: status() }),
      'POST /api/purchases': () =>
        ++calls === 1
          ? { status: 503, body: { error: 'SERVICE_UNAVAILABLE', message: 'busy' } }
          : {
              status: 201,
              body: { result: 'SUCCESS', userId: 'dan', message: 'ok', purchasedAt: new Date().toISOString() },
            },
    });
    render(<App />);
    await screen.findByText('Live now');
    await userEvent.type(screen.getByLabelText(/username or email/i), 'dan');
    await userEvent.click(screen.getByRole('button', { name: 'Buy Now' }));
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('You got it!'), { timeout: 3_000 });
    expect(calls).toBe(2);
  });

  it('checks purchase status', async () => {
    mockFetch({
      'GET /api/sale': () => ({ status: 200, body: status() }),
      'GET /api/purchases/erin': () => ({ status: 200, body: { userId: 'erin', purchased: false, purchasedAt: null } }),
    });
    render(<App />);
    await screen.findByText('Live now');
    await userEvent.type(screen.getByLabelText(/username or email/i), 'erin');
    await userEvent.click(screen.getByRole('button', { name: /check my purchase/i }));
    expect(await screen.findByRole('status')).toHaveTextContent('No purchase found');
  });
});

describe('formatCountdown', () => {
  it('formats hh:mm:ss and clamps at zero', () => {
    expect(formatCountdown(3_723_000)).toBe('01:02:03');
    expect(formatCountdown(-5)).toBe('00:00:00');
  });
});

describe('sale opening', () => {
  it('asks the server again as soon as the countdown reaches zero', async () => {
    let opened = false;
    const startsAt = Date.now() + 600;
    mockFetch({
      'GET /api/sale': () => ({
        status: 200,
        body: status(
          opened
            ? { state: 'active' }
            : {
                state: 'upcoming',
                startsAt: new Date(startsAt).toISOString(),
                endsAt: new Date(startsAt + 60_000).toISOString(),
              },
        ),
      }),
    });
    render(<App />);
    expect(await screen.findByText('Upcoming')).toBeInTheDocument();
    opened = true;
    // Well before the 1.5s poll interval would fire.
    expect(await screen.findByText('Live now', {}, { timeout: 1_200 })).toBeInTheDocument();
  });
});

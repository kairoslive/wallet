import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { OrderbookSheet } from '../../src/ui/components/OrderbookSheet';
import type { MarketSide, SideVenue } from '../../src/ui/components/useMarketVenues';

afterEach(cleanup);
function listing(venue: SideVenue['venue'], price: number, size: number): SideVenue {
  const primary = venue === 'polymarket';
  const outcome = primary ? 'Yes' : 'Home';
  return {
    venue,
    primary,
    key: venue,
    bookKey: venue,
    outcome,
    tokenId: venue,
    tick: 0.01,
    feed: 'live',
    book: { name: outcome, tokenId: venue, asks: [{ price, size }], bids: [{ price: price - 0.02, size }] },
  };
}
const home = listing('polymarket', 0.55, 3.5);
const away = listing('predictfun', 0.55, 2);
const other = listing('hyperliquid', 0.48999, 4);
const yes: MarketSide = { index: 0, name: 'Yes', venues: [home, away, other] };
const select = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
it('merges equal prices per side, preserves fractional depth, and only prefills the primary venue', () => {
  const pick = vi.fn();
  const { container } = render(<OrderbookSheet sides={[yes]} onClose={vi.fn()} onPick={pick} />);
  expect(Array.from(container.querySelectorAll('.ob-sources button'), (button) => button.textContent)).toEqual([
    'Unified',
    'HL',
    'Polymarket',
    'Predict.fun',
  ]);
  const rows = (side: string) =>
    Array.from(container.querySelectorAll('.ob-row.' + side), (r) => [r.children[1].textContent, r.children[2].textContent]);
  expect(rows('ask')).toEqual([
    ['55¢', '5.5'],
    ['48.999¢', '4'],
  ]);
  expect(rows('bid')).toEqual([
    ['53¢', '5.5'],
    ['46.999¢', '4'],
  ]);
  expect(screen.getByText('Crossed by 4.001¢')).toBeTruthy();
  expect(container.querySelector('button.ob-row')).toBeNull();
  select('Predict.fun');
  expect(rows('ask')).toEqual([['55¢', '2']]);
  expect(container.querySelector('button.ob-row')).toBeNull();
  select('Polymarket');
  select('Buy at 55¢');
  expect(pick).toHaveBeenCalledWith({ outcome: 'Yes', side: 'buy', price: 0.55 });
  select('Unified');
  expect(rows('ask')).toHaveLength(2);
});
it('excludes disconnected depth and follows the selected outcome across venue updates', () => {
  const no: MarketSide = { name: 'No', index: 1, venues: [listing('polymarket', 0.45, 7)] };
  const { rerender } = render(
    <OrderbookSheet sides={[{ ...yes, venues: [home, { ...away, feed: 'offline' }] }, no]} onClose={vi.fn()} />,
  );
  expect(screen.getByText('Showing 1 of 2 venues')).toBeTruthy();
  expect(screen.getByText('3.5', { selector: '.ask span' })).toBeTruthy();
  select('Predict.fun');
  expect(screen.getByText('Reconnecting…')).toBeTruthy();
  rerender(<OrderbookSheet sides={[yes, no]} onClose={vi.fn()} />);
  expect(screen.getByText('2', { selector: '.ask span' })).toBeTruthy();
  select('No');
  expect(screen.getByText('Polymarket')).toBeTruthy();
  expect(screen.getByText('45¢')).toBeTruthy();
  expect(screen.queryByText('55¢')).toBeNull();
});

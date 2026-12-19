import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { cacheEvents } from '../../src/ui/lib/predictCache';
import { navigate } from '../../src/ui/lib/router';
import { PredictEvent } from '../../src/ui/pages/PredictEvent';

vi.mock('../../src/ui/lib/router', () => ({ navigate: vi.fn(), useRoute: () => ({ query: new URLSearchParams('id=game') }) }));
vi.mock('../../src/ui/lib/predictQueries', () => ({ useContractLinks: () => () => ({ count: 1 }) }));
vi.mock('../../src/ui/pages/Predict', () => ({ Thumb: () => null, pct: (price: number) => price * 100 + '%' }));
vi.mock('../../src/ui/components/ui', () => ({ Screen: 'div', TopBar: () => null }));
vi.mock('../../src/shared/build', () => ({ STAGING_BUILD: false }));

afterEach(cleanup);

function show(labels: string[]) {
  const title = 'Indiana vs. BYU';
  cacheEvents([
    {
      id: 'game',
      title,
      venue: 'polymarket',
      outcomes: labels.map((label, i) => ({
        marketId: String(i),
        conditionId: String(i),
        label,
        title: title + ': ' + label,
        price: label === 'O/U 24' ? 0.5 : label.includes('Moneyline') ? 0.1 : 1,
      })),
    },
  ]);
  render(<PredictEvent />);
}

it('pins moneylines by period and opens the selected total from a sorted strip', () => {
  show(['O/U 25.5', '3Q Moneyline', 'O/U 24', '1Q Moneyline', 'Moneyline', 'O/U 22.5', 'O/U 24.5', 'O/U 23']);
  const list = screen.getByTestId('outcome-list');
  const moneylines = screen.getByRole('region', { name: 'Moneyline' });
  expect(list.firstElementChild).toBe(moneylines);
  expect(Array.from(moneylines.querySelectorAll('.period'), (el) => el.textContent)).toEqual(['Full game', 'Q1', 'Q3']);
  fireEvent.click(within(moneylines).getByText('Q3'));
  expect(navigate).toHaveBeenCalledWith('/predict/market', { id: '1' });
  const picker = within(screen.getByRole('region', { name: 'Over / Under' }));
  expect(picker.getAllByRole('button', { pressed: false }).map((b) => b.textContent)).toEqual(['22.5', '23', '24.5', '25.5']);
  expect(picker.getByRole('button', { pressed: true }).textContent).toBe('24');
  fireEvent.click(picker.getByLabelText('Higher total'));
  expect(picker.getByRole('button', { pressed: true }).textContent).toBe('24.5');
  fireEvent.click(picker.getByText('23'));
  fireEvent.click(picker.getByLabelText('Over / Under 23, open market'));
  expect(navigate).toHaveBeenCalledWith('/predict/market', { id: '7' });
});

it('keeps periods and teams separate and leaves ambiguous or single lines accessible', () => {
  show(['O/U 20', 'O/U 21', '1Q O/U 20', '1Q O/U 21', 'BYU O/U 20', 'BYU O/U 21', 'Indiana O/U 15', '2Q O/U 10', '2Q O/U 10']);
  expect(screen.getAllByRole('region').map((r) => r.getAttribute('aria-label'))).toEqual([
    'Over / Under',
    '1Q Over / Under',
    'BYU Over / Under',
  ]);
  expect(screen.getByText('Indiana O/U 15')).toBeTruthy();
  expect(screen.getAllByText('2Q O/U 10')).toHaveLength(2);
});

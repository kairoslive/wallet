import { test, expect } from './fixtures';

// Exercise the built popup without a real account, external prices or any signing.
test('browse and inspect perps, filter the portfolio and switch margin accounts', async ({ context, openWallet }) => {
  await context.addInitScript(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    const networks = [
      { id: 'eth', name: 'Ethereum', type: 'evm', color: '#788aec', enabled: true },
      { id: 'sol', name: 'Solana', type: 'solana', color: '#69c8ac', enabled: true },
    ];
    const assets = ['BTC', 'ETH', 'SOL', 'HYPE', 'SP500', 'XRP', 'DOGE', 'SOME-LONG-INSTRUMENT', 'AVAX'];
    const instruments = assets.map((asset, i) => ({
      instrumentId: 'market-' + asset,
      baseAsset: asset,
      venueInstrumentId: asset,
      executionInstrumentId: asset,
      executionVenue: i === 4 ? 'polymarket_perps' : 'hyperliquid_perps',
      collateralAsset: i === 4 ? 'pUSD' : 'USDC',
      displaySymbol: asset + '-USD',
      maxLeverage: [40, 25, 20, 10, 5][i] ?? 10,
    }));
    const prices = [95482.5, 3244.11, 151.34, 37.52, 6014.27, 2.21, 0.1271];
    const balances = ['ETH', 'USDC', 'SOL', 'DAI'].map((symbol, i) => ({
      symbol,
      name: symbol,
      networkId: i === 2 ? 'sol' : 'eth',
      address: symbol,
      decimals: 2,
      balance: ['213', '149020', '857', '9250'][i],
      priceUsd: [3244.11, 1, 151.34, 1][i],
      valueUsd: [6910, 1490.2, 1297, 92.5][i],
    }));
    const result = (method: string, args: string[]) => {
      switch (method) {
        case 'getState':
          return {
            initialized: true,
            unlocked: true,
            accounts: [{ id: 'demo', name: 'Account 1', evmAddress: '0x1220000000001234', solanaAddress: 'Ft7X00000000LvK8' }],
            settings: { selectedNetworkId: 'all', networks, apis: { kairosEnabled: true } },
          };
        case 'getPortfolio':
          return { balances, errors: {} };
        case 'getHistory':
          return {
            txs: ['Received USDC', 'Sent ETH', 'Swapped SOL'].map((title, i) => ({
              title,
              kind: ['receive', 'send', 'swap'][i],
              status: 'confirmed',
              hash: 'tx-' + i,
              networkId: i === 2 ? 'sol' : 'eth',
              timestamp: Date.now() - 86400000 * i,
              direction: i === 0 ? 'in' : 'out',
              amount: i === 0 ? '300' : '0.5',
              symbol: i === 0 ? 'USDC' : 'ETH',
            })),
            errors: {},
          };
        case 'perpInstruments':
          return instruments.filter((r) => !args[0] || r.executionVenue === args[0]);
        case 'perpSnapshot': {
          const i = assets.indexOf(args[1]);
          const levels = (side: number) =>
            Array.from({ length: 8 }, (_, j) => ({ price: 95482 + side * (1 + j), quantity: 0.1 * (j + 1) }));
          return {
            markPrice: prices[i],
            fundingRate: i % 3 === 1 ? -0.00004 : 0.000125,
            oraclePrice: 95480,
            openInterest: 16355,
            bids: levels(-1),
            asks: levels(1),
          };
        }
        case 'perpTrades':
          return [{ id: 'trade', t: Date.now(), price: 95211, quantity: 0.005, side: 'sell' }];
        case 'perpFunding':
          return [{ t: Date.now(), rate: -0.000018 }];
        case 'perpCandles':
          return Array.from({ length: 48 }, (_, i) => {
            const value = (x: number) => 94500 + x * 20 + Math.sin(x) * 120 + Math.cos(x / 3) * 200;
            const open = value(i);
            const close = value(i + 1);
            return {
              t: Date.now() - (48 - i) * 3600000,
              open,
              close,
              high: Math.max(open, close) + 70,
              low: Math.min(open, close) - 50,
            };
          });
        case 'perpPortfolio':
          return {
            account: { equity: '4211.5', available: '1244', withdrawable: '950', risk: 'healthy' },
            positions:
              args[1] === 'polymarket_perps'
                ? []
                : [
                    {
                      instrument: 'BTC',
                      leverage: 5,
                      margin_mode: 'cross',
                      quantity: '0.01',
                      entry_price: '94170',
                      liquidation_price: '77604',
                    },
                  ],
          };
        case 'perpOrders':
          return [
            {
              id: '1',
              instrument: 'BTC',
              side: 'buy',
              kind: 'limit',
              status: 'open',
              quantity: '0.01',
              filled_quantity: '0',
              price: '92000',
            },
          ];
        default:
          return [];
      }
    };
    Object.assign(chrome.runtime, {
      sendMessage: async (msg: { method: string; args: string[] }) =>
        msg.method === 'buildId' ? send(msg) : { ok: true, result: result(msg.method, msg.args) },
    });
  });
  const page = await openWallet('/');
  const shot = async (name: string) => {
    await page.evaluate(() => document.fonts.ready);
    expect(
      await page
        .locator('.screen, .screen-body, .home-scroll')
        .evaluateAll((nodes) => nodes.every((n) => n.scrollWidth <= n.clientWidth)),
    ).toBe(true);
    if (process.env.SHOTS_DIR) await page.screenshot({ path: process.env.SHOTS_DIR + '/' + name + '.png' });
  };
  await expect(page.getByTestId('token-list')).toContainText('ETH');
  await shot('wallet-home');
  await page.getByLabel('Hide balances').click();
  await expect(page.getByTestId('total-balance')).not.toContainText('$');
  await page.getByLabel('Show balances').click();
  await page.getByLabel('Search tokens').click();
  await page.getByLabel('Filter tokens').fill('Solana');
  await expect(page.getByTestId('token-list').getByRole('button')).toHaveCount(1);
  await page.getByRole('tab', { name: 'Activity' }).click();
  await expect(page.getByTestId('activity-list')).toContainText('Sent ETH');
  await shot('wallet-activity');
  await page.getByLabel('Search activity').click();
  await page.getByLabel('Filter activity').fill('tx-0');
  await expect(page.getByTestId('activity-list').getByRole('button')).toHaveCount(1);
  await page.getByRole('button', { name: 'Perps' }).click();
  await expect(page.getByText('$95,482.50')).toBeVisible();
  await shot('perps');
  await page.getByLabel('Search markets').fill('SOME-LONG');
  await expect(page.getByText('SOME-LONG-INSTRUMENT-USD')).toBeVisible();
  await shot('perps-search');
  await page.getByLabel('Clear search').click();
  await page.getByRole('tab', { name: 'Positions' }).click();
  await expect(page.getByText('$94,170.00')).toBeVisible();
  await shot('perps-positions');
  await page.getByRole('button', { name: 'Polymarket Perps' }).click();
  await expect(page.getByText('No open positions')).toBeVisible();
  await page.getByRole('button', { name: 'Hyperliquid' }).click();
  await page.getByRole('tab', { name: 'Orders' }).click();
  await expect(page.getByText('$92,000.00')).toBeVisible();
  await shot('perps-orders');
  await page.getByRole('tab', { name: 'Markets' }).click();
  await page.getByRole('button', { name: /BTC-USD/ }).click();
  const chart = page.getByRole('slider', { name: 'Inspect candles' });
  await expect(chart).toBeVisible();
  await page.mouse.move(0, 0);
  await shot('perps-trade');
  await chart.press('ArrowLeft');
  await expect(chart).toHaveAttribute('aria-valuenow', '46');
  await page.getByLabel('Size (BTC)').fill('0.01');
  await page.getByRole('tab', { name: 'Trades' }).click();
  await expect(page.getByText('$95,211.00')).toBeVisible();
  await page.getByRole('tab', { name: 'Funding' }).click();
  await expect(page.getByText('-0.0018%')).toBeVisible();
  await page.getByRole('tab', { name: 'Order book' }).click();
  await expect(page.getByTestId('perp-book')).not.toContainText('0.3000000');
  await shot('perps-book');
  await page.getByRole('button', { name: 'Set limit price to 95481' }).press('Enter');
  await expect(page.getByLabel('Limit price (USD)')).toHaveValue('95481');
  await expect(page.getByLabel('Size (BTC)')).toHaveValue('0.01');
  await page.getByRole('button', { name: 'Short', exact: true }).click();
  await page.getByRole('button', { name: 'Short BTC-USD' }).scrollIntoViewIfNeeded();
  await shot('perps-limit');
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.reload();
  await expect(chart).toBeVisible();
  await expect(page.getByTestId('perp-book')).toBeVisible();
  await shot('perps-wide');
});

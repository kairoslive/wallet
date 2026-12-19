import { test, expect } from './fixtures';

// Deterministic market and account reads. No external venues or wallet actions.
test('scan predictions, compare outcomes and prepare a limit order', async ({ context, openWallet }) => {
  await context.addInitScript(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    const btc = 'Will Bitcoin reach $100,000 by Friday?';
    const fed = 'What will the Fed decide in January?';
    const events = [
      btc,
      fed,
      'Will the next launch reach orbit?',
      'Will Ethereum close above $4,000 this month?',
      'World Cup winner',
      'Will it snow in New York tomorrow?',
    ].map((title, i) => ({
      title,
      id: 'event' + i,
      venue: 'polymarket',
      volume24h: [2100000, 1600000, 870000, 310000, 190000, 11000][i],
      expiration: new Date(Date.now() + (i === 0 ? 3600000 : 40 * 86400000)).toISOString(),
      outcomes:
        i === 1
          ? [
              { marketId: 'keep', title: 'Rates unchanged', label: 'No change', price: 0.72 },
              { marketId: 'cut', title: 'Rates reduced', label: 'Cut', price: 0.28 },
            ]
          : [{ title, marketId: String(i), price: [0.63, 0.72, 0.84, 0.32, 0.15, undefined][i] }],
    }));
    const samples = Array.from({ length: 48 }, (_, i) => ({
      t: Date.now() - (48 - i) * 3600000,
      price: 0.48 + i * 0.003 + Math.sin(i) * 0.018 + Math.cos(i / 3) * 0.035,
    }));
    const data = (method: string, args: { venue?: string; category?: string; outcomeIndex?: number }[]) => {
      switch (method) {
        case 'getState':
          return {
            initialized: true,
            unlocked: true,
            accounts: [{ id: 'sample', name: 'Account', evmAddress: '0x1234567890123456' }],
            settings: {
              networks: [],
              apis: { kairosEnabled: true, kairosDataUrl: 'https://data.example.org', kairosExecutionUrl: 'https://example.org' },
            },
          };
        case 'predictionStatus':
          return {
            ready: true,
            balance: '100',
            venues: {
              polymarket: { ready: true, balance: '100' },
              predictfun: { ready: true, balance: '25' },
              hyperliquid: { ready: false, next: 'fund', balance: '0' },
            },
          };
        case 'predictionRecoveryState':
          return { next: 'none' };
        case 'predictionSubcategories':
          return ['NBA', 'NFL', 'Football', 'Soccer', 'NHL', 'UFC', 'MLB', 'Cricket', 'Golf'].map((name) => ({
            name,
            slug: name.toLowerCase(),
          }));
        case 'predictionMarkets':
          return args[0].venue !== 'polymarket' ? [] : args[0].category === 'crypto' ? [events[0], events[3]] : events;
        case 'predictionLinks':
          return { '0': { id: 'btc', listedCount: 3, markets: [] }, keep: { id: 'fed', listedCount: 2, markets: [] } };
        case 'predictionHoldings':
          return location.hash.includes('held=1') ? { No: 8 } : {};
        case 'predictionQuoteOrder':
          return { id: 'offline-quote' };
        case 'predictionLink':
          return { id: 'btc', listedCount: 3, markets: [] };
        case 'predictionResolution':
          return null;
        case 'predictionSearch':
          return [{ title: btc, listedCount: 3, price: 0.63, marketId: '0', volume24h: 2100000 }];
        case 'predictionMarket':
          return {
            marketId: '0',
            conditionId: '0x' + 'a'.repeat(64),
            venue: 'polymarket',
            title: btc,
            category: 'Crypto',
            status: 'open',
            endDate: events[0].expiration,
            tickSize: 0.01,
            tokens: [
              { tokenId: '1', outcome: 'Yes', price: 0.63 },
              { tokenId: '2', outcome: 'No', price: 0.37 },
            ],
          };
        case 'predictionPriceHistory':
          return args[1].outcomeIndex === 1 ? samples.map((s) => ({ ...s, price: 1 - s.price })) : samples;
        case 'predictionCandles':
          return samples.map(({ t, price }, i) => ({
            t,
            open: samples[i - 1]?.price ?? price,
            close: price,
            high: price + 0.035,
            low: price - 0.035,
          }));
        case 'predictionRules':
          return {
            description: 'This market resolves to Yes if Bitcoin reaches $100,000 by the end of the trading day on Friday.',
          };
        case 'predictionFees':
          return { venues: [] };
        case 'predictionPositions':
          return {
            positions: [
              {
                key: 'p',
                title: btc,
                venue: 'polymarket',
                outcome: 'Yes',
                state: 'open',
                marketId: '0',
                shares: 10,
                avgPrice: 0.5,
                price: 0.63,
                value: 6.3,
                pnl: 1.3,
                pnlPct: 0.26,
              },
            ],
            history: [],
            totals: { value: 6.3, cost: 5, pnl: 1.3, pnlPct: 0.26 },
          };
        case 'predictionOrders':
          return [
            {
              id: 'o',
              title: btc,
              venue: 'polymarket',
              outcome: 'Yes',
              side: 'buy',
              marketId: '0',
              price: 0.55,
              shares: 10,
              filled: 2,
              open: true,
              status: 'partial',
            },
          ];
        default:
          return [];
      }
    };
    Object.assign(chrome.runtime, {
      sendMessage: async (msg: { method: string; args: { venue?: string; category?: string; outcomeIndex?: number }[] }) =>
        msg.method === 'predictionConfirmOrder'
          ? new Promise((resolve) => {
              document.body.dataset.submits = String(Number(document.body.dataset.submits ?? 0) + 1);
              window.addEventListener(
                'release-mock-order',
                () => resolve({ ok: true, result: { kind: 'placed', result: { status: 'working' } } }),
                { once: true },
              );
            })
          : msg.method === 'predictionSubcategories' && String(msg.args[0]) === 'culture'
            ? { ok: false, error: 'Unknown method predictionSubcategories' }
            : msg.method === 'buildId'
              ? send(msg)
              : { ok: true, result: data(msg.method, msg.args) },
    });
  });
  const page = await openWallet('/predict');
  const checkLayout = async (name: string) => {
    await page.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all(
        document
          .getAnimations()
          .filter((a) => a instanceof CSSAnimation && ['ticket-in', 'rise'].includes(a.animationName))
          .map((a) => a.finished.catch(() => {})),
      );
    });
    expect(
      await page
        .locator('.screen, .screen-body')
        .evaluateAll((nodes) => nodes.length > 0 && nodes.every((n) => n.scrollWidth <= n.clientWidth)),
    ).toBe(true);
    if (process.env.SHOTS_DIR) await page.screenshot({ path: process.env.SHOTS_DIR + '/' + name + '.png' });
  };
  const list = page.getByTestId('market-list');
  await expect(list.getByRole('button')).toHaveCount(6);
  await expect(list.getByRole('button', { name: /Fed/ })).toContainText('No change');
  await expect(page.getByTestId('prediction-balance')).toContainText('$125.00');
  await expect(list.getByRole('button', { name: /Bitcoin/ })).toContainText('3 venues');
  await expect(list.getByRole('button', { name: /Fed/ })).toContainText('Leader · 2 venues');
  await checkLayout('predictions');
  await page.getByRole('button', { name: 'Discover', exact: true }).click();
  await expect(page.getByRole('button', { name: '24h+', pressed: true })).toBeVisible();
  await expect(page.getByRole('combobox')).toHaveCount(0);
  const panel = await context.newPage();
  await panel.goto(page.url().replace('popup.html', 'sidepanel.html'));
  await expect(panel.getByRole('button', { name: 'Weather' })).toBeVisible();
  await panel.getByRole('button', { name: 'Sports', exact: true }).click();
  await panel.getByRole('button', { name: 'NBA', exact: true }).click();
  await expect(panel.getByRole('button', { name: 'NBA', pressed: true })).toBeVisible();
  for (const width of [320, 520]) {
    await panel.setViewportSize({ width, height: 600 });
    await panel.evaluate(() => document.fonts.ready);
    expect(await panel.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    await expect(panel.getByRole('button', { name: 'Search markets' })).toBeInViewport();
    if (process.env.SHOTS_DIR) await panel.screenshot({ path: process.env.SHOTS_DIR + '/discover-' + width + '.png' });
  }
  // A pre-update worker rejects the new method and ignores subcategory filters.
  await panel.route('https://data.example.org/api/markets/discover/v2**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/subcategories') && url.searchParams.get('category') === 'culture') {
      return route.fulfill({ json: { subcategories: [{ name: 'Movies', slug: 'movies' }] } });
    }
    const movies = url.searchParams.get('subcategory') === 'movies' && url.searchParams.get('provider') === 'polymarket';
    return route.fulfill({
      json: {
        markets: movies
          ? [
              {
                id: 'film',
                title: 'Best picture',
                condition_id: 'film',
                expiration: new Date(Date.now() + 864000000).toISOString(),
              },
            ]
          : [],
      },
    });
  });
  await panel.getByRole('button', { name: 'Culture', exact: true }).click();
  await panel.getByRole('button', { name: 'Movies', exact: true }).click();
  await expect(panel.getByText('Best picture')).toBeVisible();
  await panel.close();
  await expect(list.getByRole('button')).toHaveCount(5);
  await expect(list.getByText(/Bitcoin/)).toHaveCount(0);
  await checkLayout('discover');
  await page.getByRole('button', { name: 'Any time' }).click();
  await expect(list.getByRole('button')).toHaveCount(6);
  await page.getByRole('button', { name: 'All markets' }).click();
  await expect(page.getByTestId('prediction-balance')).toBeVisible();
  await page.getByRole('button', { name: /venue balances/ }).click();
  await expect(page.getByTestId('venue-balance-hyperliquid')).toContainText('Add funds');
  await page.getByRole('tab', { name: 'Positions' }).click();
  await expect(page.getByTestId('positions-summary')).toContainText('+$1.30');
  await expect(page.locator('.position-card')).toContainText('3 venues');
  await checkLayout('prediction-positions');
  await page.getByRole('tab', { name: 'Orders' }).click();
  await expect(page.getByTestId('order-list')).toContainText('2 of 10 filled');
  await expect(page.getByTestId('order-list')).toContainText('3 venues');
  await checkLayout('prediction-orders');
  await page.getByRole('tab', { name: 'Markets' }).click();
  await page.getByLabel('All categories').selectOption('crypto');
  await expect(list.getByRole('button')).toHaveCount(2);
  await page.getByTestId('open-search').click();
  const search = page.getByRole('combobox', { name: 'Search markets' });
  await search.fill('Bitcoin');
  await expect(page.getByRole('option')).toContainText('63%');
  await expect(page.getByRole('option')).toContainText('3 venues');
  await search.press('Enter');
  const chart = page.getByTestId('price-chart');
  await expect(chart).toBeVisible();
  await expect(page.getByRole('img', { name: 'Price history' })).toBeVisible();
  await expect(page.locator('.market-head')).toContainText('3 venues');
  await checkLayout('prediction-market');
  await page.getByRole('button', { name: /^No 37¢/ }).click();
  await expect(page.locator('.ticket-contract')).toContainText('No');
  await expect(chart).toHaveCount(0);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.locator('.price-big')).toContainText('37%');
  await chart.press('Home');
  await expect(chart).toHaveAttribute('aria-valuetext', /49%/);
  await page.getByTestId('open-orderbook').click();
  await expect(page.getByTestId('orderbook').getByRole('button', { name: 'No', pressed: true })).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByText('Position tools', { exact: true }).click();
  await page.getByRole('button', { name: 'Buy with USDC' }).click();
  await expect(page.getByLabel('Outcome', { exact: true })).toHaveValue('2');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: /^Yes 63¢/ }).click();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await chart.press('Home');
  await expect(chart).toHaveAttribute('aria-valuenow', '0');
  await page.getByTestId('chart-mode').click();
  await expect(chart).toBeVisible();
  await page.getByRole('button', { name: /^Yes 63¢/ }).click();
  await expect(page.getByLabel('Amount', { exact: true })).toBeVisible();
  await checkLayout('ticket-amount');
  await page.getByLabel('Order type').selectOption('limit');
  await page.getByLabel('Amount', { exact: true }).fill('5');
  await page.getByLabel('Limit price (¢)').fill('50');
  await expect(page.getByTestId('trade-summary')).toContainText('10 shares');
  await page.getByTestId('review-order').scrollIntoViewIfNeeded();
  await checkLayout('prediction-limit');
  await page.getByRole('tab', { name: 'Sell' }).click();
  await expect(page.getByLabel('Shares', { exact: true })).toHaveValue('');
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(page.getByRole('tab', { name: 'Crypto', selected: true })).toBeVisible();
  await page.setViewportSize({ width: 1100, height: 800 });
  await list.getByRole('button', { name: /Bitcoin/ }).click();
  await expect(chart).toBeVisible();
  await checkLayout('prediction-expanded');
  await page.setViewportSize({ width: 360, height: 600 });
  for (const side of ['buy', 'sell']) {
    await page.goto(page.url().replace(/#.*/, '#/predict/market?id=0&held=' + (side === 'sell' ? '1' : '0')));
    await page.reload();
    if (side === 'sell') {
      await expect(page.getByTestId('your-position')).toContainText('8 shares');
      await expect(page.locator('.ticket-outcomes')).toHaveCount(0);
      await checkLayout('ticket-position');
      await page.getByTestId('sell-held').click();
      await expect(page.locator('.ticket-contract')).toContainText('No');
      await expect(page.getByLabel('Shares', { exact: true })).toHaveValue('8');
    } else {
      await page.getByRole('button', { name: /^Yes 63¢/ }).click();
      await page.getByLabel('Amount', { exact: true }).fill('5');
    }
    await page.getByLabel('Order type').selectOption('limit');
    await page.getByLabel('Limit price (¢)').fill('50');
    await page.getByTestId('review-order').click();
    const slider = page.getByTestId('place-order');
    await expect(slider).toBeEnabled();
    await slider.scrollIntoViewIfNeeded();
    await checkLayout('ticket-review-' + side);
    await slider.click();
    const rect = (await slider.boundingBox())!;
    const y = rect.y + rect.height / 2;
    const slide = async (fraction: number) => {
      await page.mouse.move(rect.x + 25, y);
      await page.mouse.down();
      await page.mouse.move(rect.x + fraction * rect.width, y, { steps: 12 });
      await page.mouse.up();
    };
    await slide(0.6);
    await page.mouse.move(rect.x + 25, y);
    await page.mouse.down();
    await page.mouse.move(rect.x + rect.width - 15, y, { steps: 10 });
    await slider.dispatchEvent('pointercancel');
    await page.mouse.up();
    await expect(page.locator('body')).not.toHaveAttribute('data-submits');
    await slide(0.95);
    await expect(page.locator('.order-wait')).toBeVisible();
    await checkLayout('ticket-wait');
    await expect(page.locator('body')).toHaveAttribute('data-submits', '1');
    await page.evaluate(() => {
      window.dispatchEvent(new Event('release-mock-order'));
    });
    await expect(page.getByTestId('order-result')).toContainText('Order placed');
    await page.getByRole('button', { name: 'Done' }).click();
    await expect(chart).toBeVisible();
  }
});

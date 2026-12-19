import { test, expect } from './fixtures';

test('wallet opens a window-wide side panel and fits the available space', async ({
  context,
  openWallet,
  extensionId,
  background,
}) => {
  await context.addInitScript(() => {
    if (location.protocol !== 'chrome-extension:') return;
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    let unlocked = true;
    chrome.runtime.onMessage.addListener((msg) => {
      if (msg.kind === 'walletLocked') unlocked = false;
    });
    chrome.runtime.sendMessage = (async (msg: { kind: string; method: string }) => {
      if (msg.kind !== 'wallet') return send(msg);
      const state = {
        initialized: true,
        unlocked,
        seeds: [],
        accounts: [{ id: 'sample', name: 'Account' }],
        settings: { networks: [], selectedNetworkId: 'all', apis: {} },
      };
      return { ok: true, result: msg.method === 'getState' ? state : { balances: [] } };
    }) as typeof chrome.runtime.sendMessage;
  });
  const wallet = await openWallet();
  const panelButton = { name: 'Open in side panel' };
  await wallet.getByRole('button', panelButton).click();
  await expect.poll(() => wallet.isClosed()).toBe(true);
  // Exercise the actual extension document at deterministic dimensions independent of browser chrome.
  const page = await context.newPage();
  const path = await background.evaluate(() => chrome.runtime.getManifest().side_panel!.default_path);
  await page.goto(`chrome-extension://${extensionId}/${path}`);
  await expect(page.getByRole('button', { name: 'Open in tab' })).toBeVisible();
  await expect(page.getByRole('button', panelButton)).toHaveCount(0);
  for (const size of [
    { width: 320, height: 510 },
    { width: 520, height: 880 },
  ]) {
    await page.setViewportSize(size);
    await expect(page.locator('.wallet-home')).toHaveCSS('height', size.height + 'px');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(size.width);
  }
  await background.evaluate(() => chrome.runtime.sendMessage({ kind: 'walletLocked' }).catch(() => {}));
  await expect(page.getByPlaceholder('Password', { exact: true })).toBeVisible();
});

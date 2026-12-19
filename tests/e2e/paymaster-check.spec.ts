import { test, expect } from './fixtures';

test('Alchemy compatibility runs only on demand, on enabled EVM networks only', async ({ context, openWallet }) => {
  await context.addInitScript(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    let preferGasSponsorship: boolean | undefined;
    const network = { type: 'evm', id: 'base', chainId: 8453, name: 'Base', enabled: true, rpcUrl: 'https://base.example.test' };
    Object.assign(chrome.runtime, {
      sendMessage: async (msg: { method: string; args?: { preferGasSponsorship: boolean }[] }) => {
        if (msg.method === 'updateSettings') {
          preferGasSponsorship = msg.args?.[0].preferGasSponsorship;
          return { ok: true, result: {} };
        }
        return msg.method === 'getState'
          ? {
              ok: true,
              result: {
                initialized: true,
                unlocked: true,
                accounts: [{ id: 'mock', evmAddress: '0x' + '1'.repeat(40) }],
                settings: {
                  preferGasSponsorship,
                  autoLockMinutes: 5,
                  slippageBps: 50,
                  showTestnets: false,
                  networks: [
                    network,
                    { ...network, id: 'polygon', chainId: 137, name: 'Polygon', rpcUrl: 'https://polygon.example.test' },
                    { ...network, id: 'test', testnet: true },
                    { ...network, id: 'disabled', enabled: false },
                    { ...network, id: 'sol', type: 'solana' },
                  ],
                },
              },
            }
          : send(msg);
      },
    });
  });
  const calls: string[] = [];
  await context.route('https://*.example.test/**', async (route) => {
    const req = route.request();
    const { id, method, params } = req.postDataJSON();
    calls.push(method);
    const result =
      method === 'eth_chainId'
        ? req.url().includes('base')
          ? '0x2105'
          : '0x89'
        : params[0] === '0x' + '1'.repeat(40)
          ? req.url().includes('base')
            ? '0x'
            : '0xef0100' + '2'.repeat(40)
          : '0x6000';
    await route.fulfill({ json: { jsonrpc: '2.0', id, result } });
  });
  const page = await openWallet('/settings');
  await page.getByRole('button', { name: /Gas sponsorship/ }).click();
  await expect(page.getByText('Alchemy sponsorship unavailable')).toBeVisible();
  await expect(page.getByText(/Wallet background is outdated/)).toHaveCount(0);
  const preference = page.getByRole('switch', { name: 'Prefer sponsored gas' });
  await expect(preference).toBeChecked();
  await preference.click();
  await expect(preference).not.toBeChecked();
  await preference.click();
  await expect(preference).toBeChecked();
  expect(calls).toHaveLength(0);
  await page.getByRole('button', { name: 'Check compatibility' }).click();
  await expect(page.getByText('Standard account')).toBeVisible();
  await expect(page.getByText('EIP-7702 delegation detected')).toBeVisible();
  expect(calls.filter((m) => m === 'eth_chainId')).toHaveLength(2);
  expect(calls.filter((m) => m === 'eth_getCode')).toHaveLength(8);
  expect(calls).toHaveLength(10);
  if (process.env.SHOTS_DIR) await page.screenshot({ path: process.env.SHOTS_DIR + '/paymaster.png' });
});

test('an outdated worker prompts for a deliberate extension reload', async ({ context, openWallet }) => {
  await context.addInitScript(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    Object.assign(chrome.runtime, {
      sendMessage: async (msg: { method: string }) =>
        msg.method === 'buildId' ? { ok: true, result: 'older-worker' } : send(msg),
    });
  });
  const page = await openWallet('/onboarding');
  await expect(page.getByRole('alert')).toContainText('Wallet background is outdated');
  await expect(page.getByRole('button', { name: 'Reload', exact: true })).toBeVisible();
});

import { expect, it, vi } from 'vitest';
import { entryPoint07Address } from 'viem/account-abstraction';
import { checkPaymaster } from '../../src/core/evm/paymasterCheck';

const network = { chainId: 137, rpcUrl: 'https://rpc.example.test' };
const address = '0x' + '1'.repeat(40);
function rpc(code: string, chain = '0x89', partial = false) {
  const calls: string[] = [];
  const fetchFn: typeof fetch = async (url, init) => {
    if (url !== network.rpcUrl) throw new Error('unexpected host');
    const { id, method, params } = JSON.parse(String(init?.body));
    calls.push(method);
    const result =
      method === 'eth_chainId'
        ? chain
        : params[0] === address
          ? code
          : params[0] === entryPoint07Address
            ? '0x6000'
            : partial
              ? null
              : '0x';
    return Response.json({ id, result, jsonrpc: '2.0' });
  };
  return { calls, fetchFn };
}

it.each([
  ['0x', 'ordinary'],
  ['0xef0100' + '2'.repeat(40), 'delegated'],
  ['0x6010', 'contract'],
])('checks account code and EntryPoints with reads only (%s)', async (code, account) => {
  const { calls, fetchFn } = rpc(code);
  expect(await checkPaymaster(network, address, fetchFn)).toEqual({
    status: 'checked',
    account,
    versions: ['0.7'],
    incomplete: false,
  });
  expect(calls).toEqual(['eth_chainId', ...Array(4).fill('eth_getCode')]);
});
it('checks chain identity before disclosing the address', async () => {
  const { calls, fetchFn } = rpc('0x', '0x1');
  expect(await checkPaymaster(network, address, fetchFn)).toEqual({ status: 'wrong-chain' });
  expect(calls).toEqual(['eth_chainId']);
});
it('distinguishes incomplete results from no contracts and RPC failures', async () => {
  expect(await checkPaymaster(network, address, rpc('0x', '0x89', true).fetchFn)).toMatchObject({
    versions: ['0.7'],
    incomplete: true,
  });
  expect(await checkPaymaster(network, address, rpc('0x1').fetchFn)).toEqual({ status: 'unavailable' });
  const offline = vi.fn().mockRejectedValue(new Error('private URL'));
  expect(await checkPaymaster(network, address, offline)).toEqual({ status: 'unavailable' });
  offline.mockClear();
  expect(await checkPaymaster(network, 'not an address', offline)).toEqual({ status: 'unavailable' });
  expect(offline).not.toHaveBeenCalled();
});

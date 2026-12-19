import { isAddress, type Address } from 'viem';
import { entryPoint06Address, entryPoint07Address, entryPoint08Address } from 'viem/account-abstraction';
import { getJson, type Fetch } from '../http';
import type { EvmNetwork } from '../types';

// Alchemy's documented ERC-4337 versions. Code presence alone cannot establish policy coverage.
// https://www.alchemy.com/docs/wallets/reference/bundler-faqs
const entryPoints = { '0.6': entryPoint06Address, '0.7': entryPoint07Address, '0.8': entryPoint08Address };

export type PaymasterCheck =
  | { status: 'wrong-chain' | 'unavailable' }
  | { status: 'checked'; account: 'ordinary' | 'delegated' | 'contract'; versions: string[]; incomplete: boolean };

/** Read only from the configured network. Never ask a paymaster to authorize a transaction. */
export async function checkPaymaster(
  network: Pick<EvmNetwork, 'chainId' | 'rpcUrl'>,
  address: string,
  fetchFn: Fetch = fetch,
): Promise<PaymasterCheck> {
  let id = 0;
  async function read(method: 'eth_chainId' | 'eth_getCode', params: string[]) {
    const requestId = ++id;
    const reply = await getJson<{ id: number; result?: unknown; error?: unknown }>(
      network.rpcUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'omit',
        redirect: 'error',
        body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }),
      },
      fetchFn,
      8000,
    );
    if (reply.id !== requestId || reply.error || typeof reply.result !== 'string') throw new Error('Invalid RPC reply');
    return reply.result;
  }
  async function codeAt(target: Address) {
    const code = await read('eth_getCode', [target, 'latest']);
    if (!/^0x([a-f0-9]{2})*$/i.test(code)) throw new Error('Invalid code');
    return code.toLowerCase();
  }
  try {
    if (!isAddress(address)) return { status: 'unavailable' };
    const chain = await read('eth_chainId', []);
    if (!/^0x[0-9a-f]+$/i.test(chain)) return { status: 'unavailable' };
    if (Number(chain) !== network.chainId) return { status: 'wrong-chain' };
    const [code, ...entries] = await Promise.all([
      codeAt(address),
      ...Object.values(entryPoints).map((target) => codeAt(target).catch(() => undefined)),
    ] as const);
    return {
      status: 'checked',
      account: code === '0x' ? 'ordinary' : /^0xef0100[0-9a-f]{40}$/.test(code) ? 'delegated' : 'contract',
      versions: Object.keys(entryPoints).filter((_, i) => entries[i] && entries[i] !== '0x'),
      incomplete: entries.includes(undefined),
    };
  } catch {
    return { status: 'unavailable' };
  }
}

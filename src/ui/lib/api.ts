import { PredictionOrderError } from '../../core/predictions/execution';
import type { BackgroundApi, Message, Response, WalletApi, WalletMethod } from '../../shared/api';

async function send(msg: Message): Promise<unknown> {
  const res = (await chrome.runtime.sendMessage(msg)) as Response | undefined;
  if (!res) throw new Error('No response from wallet background');
  if (!res.ok) {
    // An older background worker doesn't know newer methods: the extension was rebuilt but not reloaded.
    if (/^Unknown method/.test(res.error)) throw new Error('The wallet was just updated. Reload it to finish updating.');
    if (res.errorCode) throw new PredictionOrderError(res.error, res.errorCode, res.errorFee);
    throw new Error(res.error);
  }
  return res.result;
}

/**
 * Arguments as they can cross to the background: a message turns `undefined` in an array into `null`,
 * which a default parameter doesn't replace, so trailing left-out arguments are dropped instead.
 */
export function messageArgs(args: unknown[]): unknown[] {
  let end = args.length;
  while (end > 0 && args[end - 1] === undefined) end--;
  return args.slice(0, end);
}

/** Typed proxy: `api.getState()` → background WalletService.getState(). */
export const api = new Proxy({} as WalletApi, {
  get:
    (_t, method: string) =>
    (...args: unknown[]) =>
      send({ kind: 'wallet', method: method as WalletMethod, args: messageArgs(args) }),
});

export function bg<M extends keyof BackgroundApi>(
  method: M,
  ...args: Parameters<BackgroundApi[M]>
): ReturnType<BackgroundApi[M]> {
  return send({ kind: 'bg', method, args }) as ReturnType<BackgroundApi[M]>;
}

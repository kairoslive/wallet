export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public body?: unknown,
  ) {
    super(message);
  }
}

export class RequestTimeoutError extends Error {}

export type Fetch = typeof fetch;

export async function getJson<T>(url: string, init: RequestInit = {}, fetchFn: Fetch = fetch, timeoutMs = 20_000): Promise<T> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchFn(url, { ...init, signal: ctrl.signal });
    const text = await res.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      // Non-JSON body; keep raw text for the error message.
    }
    if (!res.ok) {
      const obj = (body && typeof body === 'object' ? body : {}) as { message?: unknown; error?: unknown };
      // Some APIs nest the message: { error: { code, message } }.
      if (obj.error && typeof obj.error === 'object') obj.error = (obj.error as { message?: unknown }).message;
      const textMsg = typeof body === 'string' && body.length < 200 && !body.trimStart().startsWith('<') ? body : '';
      const challenged = typeof body === 'string' && /Just a moment|cf-chl|challenge-platform/i.test(body);
      const host = new URL(url).host;
      const msg = challenged
        ? `${host} blocked the request with a bot check`
        : String(obj.message ?? obj.error ?? '') ||
          textMsg ||
          `${host} returned HTTP ${res.status}${res.statusText ? ` ${res.statusText}` : ''}`;
      throw new HttpError(res.status, msg, body);
    }
    return body as T;
  } catch (e) {
    if ((e as Error).name === 'AbortError')
      throw new RequestTimeoutError(`Request timed out: ${new URL(url).host}`, { cause: e });
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}/${path.replace(/^\/+/, '')}`;
}

/**
 * Minimal fetch wrapper used by every REST provider: timeout, retry on 429/5xx
 * with exponential backoff, JSON helpers. Keys are passed via headers by the
 * caller and never logged.
 */

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly url: string,
    public readonly body: string,
  ) {
    super(`HTTP ${status} from ${redact(url)}: ${body.slice(0, 500)}`);
    this.name = "HttpError";
  }
}

export interface FetchOptions extends Omit<RequestInit, "signal"> {
  timeoutMs?: number;
  maxRetries?: number;
  /** Base delay for backoff in ms (doubles each attempt). Tests set this to 0. */
  retryBaseMs?: number;
  fetchImpl?: typeof fetch;
  /**
   * The request buys something (a paid video or speech synthesis) and must not be sent twice.
   * It is then retried only when the vendor refused it (429) or when the failure proves it never
   * left this machine (connection refused, DNS failure); a timeout, 5xx or dropped connection may
   * mean the vendor already accepted and billed it, so those fail at once.
   */
  nonIdempotent?: boolean;
}

const RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504]);
/** Statuses on which a paid create is known not to have been accepted. */
const RETRYABLE_NON_IDEMPOTENT = new Set([429]);
/** Error codes raised before any byte of the request reached the server. */
const NEVER_SENT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

/** A paid create failed in a way that does not tell whether the vendor received it. */
export class RequestMaybeSentError extends Error {
  readonly requestMayHaveArrived = true;
  constructor(message: string) {
    super(message);
    this.name = "RequestMaybeSentError";
  }
}

/** True when a fetch failure proves the request never reached the server. */
export function isNeverSentError(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e && depth < 5; depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && NEVER_SENT_CODES.has(code)) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
}

function redact(url: string): string {
  // Strip query strings so API keys passed as query params never reach logs.
  const i = url.indexOf("?");
  return i === -1 ? url : url.slice(0, i) + "?…";
}

export async function fetchWithRetry(url: string, opts: FetchOptions = {}): Promise<Response> {
  const { timeoutMs = 60_000, maxRetries = 3, retryBaseMs = 500, fetchImpl = fetch, nonIdempotent = false, ...init } = opts;
  const retryable = nonIdempotent ? RETRYABLE_NON_IDEMPOTENT : RETRYABLE;
  let attempt = 0;
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(url, { ...init, signal: controller.signal });
      if (res.ok) return res;
      const body = await res.text().catch(() => "");
      if (retryable.has(res.status) && attempt < maxRetries) {
        attempt += 1;
        await sleep(backoff(attempt, retryBaseMs, res.headers.get("retry-after")));
        continue;
      }
      throw new HttpError(res.status, url, body);
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (nonIdempotent && !isNeverSentError(err)) {
        // Timeout or dropped connection: the vendor may already have accepted (and billed) it.
        throw new RequestMaybeSentError(
          `request to ${redact(url)} failed and may have reached the provider, so it was not re-sent: ${(err as Error).message}`,
        );
      }
      // Network error or abort: retry a limited number of times.
      if (attempt < maxRetries) {
        attempt += 1;
        await sleep(backoff(attempt, retryBaseMs, null));
        continue;
      }
      throw new Error(`request to ${redact(url)} failed after ${attempt + 1} attempts: ${(err as Error).message}`);
    } finally {
      clearTimeout(timer);
    }
  }
}

export async function fetchJson<T = unknown>(url: string, opts: FetchOptions = {}): Promise<T> {
  const res = await fetchWithRetry(url, opts);
  return (await res.json()) as T;
}

function backoff(attempt: number, base: number, retryAfter: string | null): number {
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 30_000);
  }
  return base * 2 ** (attempt - 1);
}

function sleep(ms: number): Promise<void> {
  return ms <= 0 ? Promise.resolve() : new Promise((r) => setTimeout(r, ms));
}

export function toBase64(data: Uint8Array): string {
  return Buffer.from(data).toString("base64");
}

export function fromBase64(b64: string): Uint8Array {
  return new Uint8Array(Buffer.from(b64, "base64"));
}

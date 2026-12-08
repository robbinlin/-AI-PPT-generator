import { describe, expect, it } from "vitest";
import { fetchWithRetry, HttpError, RequestMaybeSentError } from "../src/http.js";

function fakeFetch(responses: Array<{ status: number; body?: string }>): { fetch: typeof fetch; calls: number } {
  const state = { calls: 0 };
  const f = (async () => {
    const r = responses[Math.min(state.calls, responses.length - 1)]!;
    state.calls += 1;
    return new Response(r.body ?? "", { status: r.status });
  }) as unknown as typeof fetch;
  return { fetch: f, get calls() { return state.calls; } };
}

describe("fetchWithRetry", () => {
  it("retries 429 then succeeds", async () => {
    const ff = fakeFetch([{ status: 429 }, { status: 503 }, { status: 200, body: "ok" }]);
    const res = await fetchWithRetry("https://x.test/a?key=secret", { fetchImpl: ff.fetch, retryBaseMs: 0 });
    expect(await res.text()).toBe("ok");
    expect(ff.calls).toBe(3);
  });
  it("does not retry 400 and redacts the query string", async () => {
    const ff = fakeFetch([{ status: 400, body: "bad" }]);
    await expect(fetchWithRetry("https://x.test/a?key=secret", { fetchImpl: ff.fetch, retryBaseMs: 0 })).rejects.toThrow(HttpError);
    try {
      await fetchWithRetry("https://x.test/a?key=secret", { fetchImpl: ff.fetch, retryBaseMs: 0 });
    } catch (e) {
      expect((e as Error).message).not.toContain("secret");
      expect((e as HttpError).status).toBe(400);
    }
  });
  it("gives up after maxRetries", async () => {
    const ff = fakeFetch([{ status: 500 }]);
    await expect(fetchWithRetry("https://x.test/a", { fetchImpl: ff.fetch, retryBaseMs: 0, maxRetries: 2 })).rejects.toThrow(/HTTP 500/);
    expect(ff.calls).toBe(3);
  });
});

describe("fetchWithRetry for paid creates (nonIdempotent)", () => {
  const opts = { retryBaseMs: 0, nonIdempotent: true, method: "POST" };
  it("does not re-send after a 5xx", async () => {
    const ff = fakeFetch([{ status: 502 }, { status: 200, body: "ok" }]);
    await expect(fetchWithRetry("https://x.test/v", { ...opts, fetchImpl: ff.fetch })).rejects.toThrow(/HTTP 502/);
    expect(ff.calls).toBe(1);
  });
  it("still retries 429, which the vendor refused", async () => {
    const ff = fakeFetch([{ status: 429 }, { status: 200, body: "ok" }]);
    const res = await fetchWithRetry("https://x.test/v", { ...opts, fetchImpl: ff.fetch });
    expect(await res.text()).toBe("ok");
    expect(ff.calls).toBe(2);
  });
  it("does not re-send after a timeout or dropped connection", async () => {
    let calls = 0;
    const f = (async () => {
      calls += 1;
      throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }) });
    }) as unknown as typeof fetch;
    await expect(fetchWithRetry("https://x.test/v", { ...opts, fetchImpl: f })).rejects.toBeInstanceOf(RequestMaybeSentError);
    expect(calls).toBe(1);
  });
  it("retries when the connection was refused (never sent)", async () => {
    let calls = 0;
    const f = (async () => {
      calls += 1;
      if (calls === 1) throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) });
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const res = await fetchWithRetry("https://x.test/v", { ...opts, fetchImpl: f });
    expect(await res.text()).toBe("ok");
    expect(calls).toBe(2);
  });
  it("leaves ordinary requests retrying on network errors", async () => {
    let calls = 0;
    const f = (async () => {
      calls += 1;
      if (calls < 3) throw new TypeError("fetch failed");
      return new Response("ok", { status: 200 });
    }) as unknown as typeof fetch;
    const res = await fetchWithRetry("https://x.test/v", { retryBaseMs: 0, fetchImpl: f });
    expect(await res.text()).toBe("ok");
    expect(calls).toBe(3);
  });
});

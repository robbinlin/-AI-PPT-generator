import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { t } from "../i18n";
import { HttpApiClient, SSE_FAILED_AFTER } from "./client";
import { ApiRequestError, errorMessage } from "./types";

/** Minimal EventSource stand-in: the test drives errors, closes and opens. */
class FakeEventSource {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];
  readyState = FakeEventSource.CONNECTING;
  onerror: (() => void) | null = null;
  onopen: (() => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  constructor(readonly url: string) {
    FakeEventSource.instances.push(this);
  }
  addEventListener() {}
  close() {
    this.readyState = FakeEventSource.CLOSED;
  }
  /** The server answered with an error status: the browser gives up on this one. */
  failHard() {
    this.readyState = FakeEventSource.CLOSED;
    this.onerror?.();
  }
  open() {
    this.readyState = FakeEventSource.OPEN;
    this.onopen?.();
  }
}

describe("HttpApiClient.subscribe", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    FakeEventSource.instances = [];
    vi.stubGlobal("EventSource", FakeEventSource);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("makes a new stream after the browser gave up on one, and says so after repeated failures", () => {
    const states: string[] = [];
    const client = new HttpApiClient("http://api.test");
    const stop = client.subscribe("p1", () => undefined, (s) => states.push(s));
    expect(FakeEventSource.instances).toHaveLength(1);

    FakeEventSource.instances[0]!.failHard();
    expect(states).toEqual(["lost"]);
    vi.advanceTimersByTime(1000);
    expect(FakeEventSource.instances).toHaveLength(2);

    for (let i = 1; i < SSE_FAILED_AFTER; i++) {
      FakeEventSource.instances.at(-1)!.failHard();
      vi.advanceTimersByTime(30_000);
    }
    expect(states).toEqual(["lost", "failed"]);

    // It keeps trying; once a stream opens, the editor hears it is back.
    FakeEventSource.instances.at(-1)!.open();
    expect(states).toEqual(["lost", "failed", "open"]);

    stop();
    const count = FakeEventSource.instances.length;
    FakeEventSource.instances.at(-1)!.failHard();
    vi.advanceTimersByTime(60_000);
    expect(FakeEventSource.instances).toHaveLength(count);
  });
});

describe("errorMessage", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("explains a reply of the wrong shape plainly and logs the detail", () => {
    const parsed = z.object({ id: z.string() }).safeParse({ id: 1 });
    expect(parsed.success).toBe(false);
    expect(errorMessage(parsed.error)).toBe(t.apiErrors.badResponse);
    expect(console.warn).toHaveBeenCalled();
  });

  it("turns an HTTP error without an API error body into a plain sentence", () => {
    expect(errorMessage(new ApiRequestError("409 Conflict", 409, "http_error"))).toBe(t.apiErrors.conflict);
    expect(errorMessage(new ApiRequestError("403 Forbidden", 403, "http_error"))).toBe(t.apiErrors.forbidden);
    expect(errorMessage(new ApiRequestError("418 I'm a teapot", 418, "http_error"))).toContain("418");
    expect(errorMessage(new ApiRequestError("418 I'm a teapot", 418, "http_error"))).not.toContain("teapot");
    expect(console.warn).toHaveBeenCalled();
  });
});

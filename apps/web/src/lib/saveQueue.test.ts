import { describe, expect, it, vi } from "vitest";
import { createSerialSaver } from "./saveQueue";

/** A send whose calls finish only when the test says so. */
function controlledSend() {
  const calls: Array<{ key: string; text: string; finish: (ok: boolean) => void }> = [];
  const send = vi.fn((key: string, text: string) => new Promise<boolean>((resolve) => calls.push({ key, text, finish: resolve })));
  return { send, calls };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("createSerialSaver", () => {
  it("keeps one save in flight per page and then sends only the latest text", async () => {
    const { send, calls } = controlledSend();
    const saver = createSerialSaver(send);
    const first = saver.save("p1", "a");
    void saver.save("p1", "ab");
    const last = saver.save("p1", "abc");
    expect(send).toHaveBeenCalledTimes(1);
    expect(calls[0]!.text).toBe("a");

    // Even if the first request took a long time (a retry after a dropped connection), the newer
    // text is sent only after it, so it can never be overwritten by the older one.
    calls[0]!.finish(true);
    await tick();
    expect(send).toHaveBeenCalledTimes(2);
    expect(calls[1]!.text).toBe("abc");
    calls[1]!.finish(true);
    await expect(first).resolves.toBe(true);
    await expect(last).resolves.toBe(true);
    expect(saver.busy("p1")).toBe(false);
  });

  it("saves different pages side by side", () => {
    const { send } = controlledSend();
    const saver = createSerialSaver(send);
    void saver.save("p1", "a");
    void saver.save("p2", "b");
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("does not send the same text twice while it is on its way", async () => {
    const { send, calls } = controlledSend();
    const saver = createSerialSaver(send);
    void saver.save("p1", "a", { quiet: true });
    void saver.save("p1", "a");
    calls[0]!.finish(true);
    await saver.idle();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("reports the outcome of the last text once, loud if any caller was", async () => {
    const { send, calls } = controlledSend();
    const drained = vi.fn();
    const saver = createSerialSaver(send, drained);
    const done = saver.save("p1", "a", { quiet: true });
    void saver.save("p1", "b");
    calls[0]!.finish(true);
    await tick();
    calls[1]!.finish(false);
    await expect(done).resolves.toBe(false);
    expect(drained).toHaveBeenCalledTimes(1);
    expect(drained).toHaveBeenCalledWith("p1", false, { loud: true, text: "b" });
  });

  it("treats a throwing send as a failed save", async () => {
    const saver = createSerialSaver(() => Promise.reject(new Error("offline")));
    await expect(saver.save("p1", "a")).resolves.toBe(false);
  });
});

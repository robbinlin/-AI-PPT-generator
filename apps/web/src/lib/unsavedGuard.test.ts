import { afterEach, describe, expect, it, vi } from "vitest";
import { useConfirm } from "../store/confirmStore";
import { confirmDiscard, hasUnsaved, setUnsaved } from "./unsavedGuard";

afterEach(() => {
  for (const key of ["glossary", "scripts", "subtitles"]) setUnsaved(key, null);
  useConfirm.getState().answer(false);
});

describe("unsavedGuard", () => {
  it("works out a message when asking, so a page saved since is never named", async () => {
    let pages: number[] = [3];
    setUnsaved("scripts", () => (pages.length ? `第 ${pages.join("、")} 頁` : null), { scope: "leave" });
    expect(hasUnsaved("leave")).toBe(true);
    pages = [];
    // Saved meanwhile: nothing to ask about any more.
    expect(hasUnsaved("leave")).toBe(false);
    await expect(confirmDiscard("leave")).resolves.toBe(true);
    expect(useConfirm.getState().request).toBeNull();
  });

  it("asks about leave-only edits when leaving, never when switching tabs", async () => {
    setUnsaved("subtitles", "第 2 頁的字幕", { scope: "leave" });
    expect(hasUnsaved("tab")).toBe(false);
    await expect(confirmDiscard("tab")).resolves.toBe(true);
    const asked = confirmDiscard("leave");
    expect(useConfirm.getState().request?.lines).toEqual(["第 2 頁的字幕"]);
    useConfirm.getState().answer(false);
    await expect(asked).resolves.toBe(false);
  });

  it("limits a panel's own cancel to its own edits, and runs onDiscard when the user agrees", async () => {
    const discard = vi.fn();
    setUnsaved("glossary", "讀音", { scope: "tab" });
    setUnsaved("subtitles", () => "字幕", { scope: "leave", onDiscard: discard });
    const glossaryOnly = confirmDiscard("tab", ["glossary"]);
    expect(useConfirm.getState().request?.lines).toEqual(["讀音"]);
    useConfirm.getState().answer(true);
    await expect(glossaryOnly).resolves.toBe(true);
    expect(discard).not.toHaveBeenCalled();
    // A fixed message is gone after discarding; a worked-out one stays registered.
    expect(hasUnsaved("tab")).toBe(false);
    const leaving = confirmDiscard("leave");
    useConfirm.getState().answer(true);
    await expect(leaving).resolves.toBe(true);
    expect(discard).toHaveBeenCalledTimes(1);
  });
});

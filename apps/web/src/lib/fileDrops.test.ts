import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBlockStrayFileDrops } from "../hooks/useBlockStrayFileDrops";
import { t } from "../i18n";
import { useConfirm } from "../store/confirmStore";
import { editorStore } from "../store/editorStore";
import { useToasts } from "../store/toastStore";
import { makeDetail } from "../test/fixtures";
import { dropDeck } from "./replaceSource";

function dragEvent(type: string, types: string[]): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(ev, "dataTransfer", { value: { types, files: [] } });
  return ev;
}

describe("useBlockStrayFileDrops", () => {
  it("stops the browser from opening a file dropped outside a drop zone, but not text drags", () => {
    const { unmount } = renderHook(() => useBlockStrayFileDrops());
    const file = dragEvent("drop", ["Files"]);
    window.dispatchEvent(file);
    expect(file.defaultPrevented).toBe(true);
    const over = dragEvent("dragover", ["Files"]);
    window.dispatchEvent(over);
    expect(over.defaultPrevented).toBe(true);
    const text = dragEvent("drop", ["text/plain"]);
    window.dispatchEvent(text);
    expect(text.defaultPrevented).toBe(false);
    unmount();
  });
});

describe("dropDeck (a deck dropped on the editor)", () => {
  beforeEach(() => {
    useToasts.setState({ toasts: [] });
    editorStore.getState().reset();
  });
  afterEach(() => useConfirm.getState().answer(false));

  it("refuses a file that is not a deck before asking anything", async () => {
    editorStore.getState().load(makeDetail());
    const upload = vi.fn(async () => undefined);
    await dropDeck(new File(["x"], "photo.jpg"), { upload });
    expect(upload).not.toHaveBeenCalled();
    expect(useToasts.getState().toasts[0]?.text).toBe(t.upload.badType);
  });

  it("asks like 替換簡報 when a deck is already there, and uploads only after a yes", async () => {
    const detail = makeDetail();
    detail.sourceDocument = { id: "d", projectId: detail.project.id, filename: "old.pptx", parseStatus: "succeeded" } as never;
    editorStore.getState().load(detail);
    const upload = vi.fn(async () => undefined);
    const dropped = dropDeck(new File(["x"], "new.pptx"), { upload });
    await vi.waitFor(() => expect(useConfirm.getState().request?.title).toBe(t.upload.replaceTitle));
    useConfirm.getState().answer(true);
    await dropped;
    expect(upload).toHaveBeenCalledTimes(1);
  });
});

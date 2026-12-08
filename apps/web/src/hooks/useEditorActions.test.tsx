import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CostEstimate, ScriptRevision } from "@lvs/shared";
import { ApiProvider, makeEnv } from "../api/context";
import type { ApiClient } from "../api/types";
import { t } from "../i18n";
import { useConfirm } from "../store/confirmStore";
import { editorStore } from "../store/editorStore";
import { useToasts } from "../store/toastStore";
import { makeDetail, makeJob, makeRevision } from "../test/fixtures";
import { useEditorActions } from "./useEditorActions";

const estimate = (total: number, sceneCount: number): CostEstimate => ({ lines: [], total, currency: "USD", sceneCount });

function setup(api: Partial<ApiClient>) {
  const detail = makeDetail();
  editorStore.getState().reset();
  editorStore.getState().load(detail);
  const order: string[] = [];
  const client = {
    getEstimate: vi.fn(async () => estimate(0.001, 1)),
    enqueueJob: vi.fn(async (pid: string, req: { type: string }) => {
      order.push(`enqueue:${req.type}`);
      return { job: makeJob(pid, { type: req.type as never, status: "queued" }) };
    }),
    updateScript: vi.fn(async (_pid: string, sceneId: string, req: { script: string }): Promise<ScriptRevision> => {
      order.push(`save:${req.script}`);
      return makeRevision(sceneId, req.script, 2, "user");
    }),
    ...api,
  } as unknown as ApiClient;
  const wrapper = ({ children }: { children: ReactNode }) => <ApiProvider env={makeEnv(client, null, "")}>{children}</ApiProvider>;
  const { result } = renderHook(() => useEditorActions(), { wrapper });
  return { detail, client, order, actions: result.current };
}

beforeEach(() => {
  useToasts.setState({ toasts: [] });
});
afterEach(() => {
  useConfirm.getState().answer(false);
});

describe("useEditorActions.enqueue", () => {
  it("saves an edit still on screen (typed within the autosave delay) before starting speech", async () => {
    const { detail, order, actions } = setup({});
    const page = detail.scenes[0]!;
    editorStore.getState().editScript(page.id, "剛打好的講稿");
    await act(() => actions.enqueue({ type: "synthesize_speech", force: false }));
    expect(order).toEqual(["save:剛打好的講稿", "enqueue:synthesize_speech"]);
    expect(editorStore.getState().drafts).toEqual({});
  });

  it("does not start anything when an edit cannot be saved, and names the page", async () => {
    const { detail, client, actions } = setup({ updateScript: vi.fn(async () => Promise.reject(new Error("Failed to fetch"))) });
    editorStore.getState().editScript(detail.scenes[1]!.id, "第二頁");
    const job = await act(() => actions.enqueue({ type: "render_video", preset: "hd_1080p", burnSubtitles: true }));
    expect(job).toBeNull();
    expect(client.enqueueJob).not.toHaveBeenCalled();
    expect(useToasts.getState().toasts.map((x) => x.text).join()).toContain("第 2 頁的講稿還沒存好");
  });

  it("asks before starting speech when its price could not be worked out", async () => {
    const { client, actions } = setup({ getEstimate: vi.fn(async () => Promise.reject(new Error("offline"))) });
    const pending = actions.enqueue({ type: "synthesize_speech", force: false });
    await waitFor(() => expect(useConfirm.getState().request).not.toBeNull());
    expect(useConfirm.getState().request!.lines).toContain(t.paid.unknown);
    act(() => useConfirm.getState().answer(false));
    await expect(pending).resolves.toBeNull();
    expect(client.enqueueJob).not.toHaveBeenCalled();
  });

  it("always shows the priced confirmation, with the caller's lines, when asked to (依新大綱重寫)", async () => {
    const { detail, client, actions } = setup({});
    const pending = actions.enqueue(
      { type: "generate_script", force: true, sceneIds: [detail.scenes[0]!.id] },
      { alwaysConfirm: true, title: "重寫？", lines: ["將重寫第 1 頁的講稿"], danger: true },
    );
    await waitFor(() => expect(useConfirm.getState().request).not.toBeNull());
    const req = useConfirm.getState().request!;
    expect(req.title).toBe("重寫？");
    expect(req.lines[0]).toBe("將重寫第 1 頁的講稿");
    expect(req.lines.join()).toContain("預估費用");
    expect(req.danger).toBe(true);
    act(() => useConfirm.getState().answer(true));
    await expect(pending).resolves.not.toBeNull();
    expect(client.enqueueJob).toHaveBeenCalledTimes(1);
  });
});

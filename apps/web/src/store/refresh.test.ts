import { describe, expect, it } from "vitest";
import type { ProjectDetail } from "@lvs/shared";
import { createEditorStore, unsavedSubtitlePages } from "./editorStore";
import { makeDetail, makeJob, makeRevision } from "../test/fixtures";

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("editorStore.refresh", () => {
  it("replays events that arrive while a snapshot is on its way, so the snapshot cannot undo them", async () => {
    const store = createEditorStore();
    const detail = makeDetail();
    const job = makeJob(detail.project.id, { type: "synthesize_speech", status: "running" });
    store.getState().load({ ...detail, activeJobs: [job] });

    // A settings change asks for a fresh snapshot; the server builds it while the job still runs…
    const snapshot = deferred<ProjectDetail>();
    const done = store.getState().refresh(() => snapshot.promise);
    // …and the job finishes before the snapshot reaches the page.
    store.getState().applyEvent({ kind: "job", job: { ...job, status: "succeeded", progress: 1 } });
    snapshot.resolve(structuredClone({ ...detail, activeJobs: [job] }));
    await done;

    expect(store.getState().detail!.activeJobs).toHaveLength(0);
    expect(store.getState().recentJobs.map((j) => j.id)).toContain(job.id);
  });

  it("replays after the last of overlapping refreshes, and also when a refresh fails", async () => {
    const store = createEditorStore();
    const detail = makeDetail();
    const job = makeJob(detail.project.id, { type: "generate_avatar", status: "running" });
    store.getState().load({ ...detail, activeJobs: [job] });
    const a = deferred<ProjectDetail>();
    const b = deferred<ProjectDetail>();
    const ra = store.getState().refresh(() => a.promise);
    const rb = store.getState().refresh(() => b.promise);
    store.getState().applyEvent({ kind: "job", job: { ...job, status: "failed", error: "x" } });
    b.resolve(structuredClone({ ...detail, activeJobs: [job] }));
    await rb;
    a.reject(new Error("offline"));
    await expect(ra).rejects.toThrow("offline");
    expect(store.getState().detail!.activeJobs).toHaveLength(0);
  });

  it("drops a snapshot for a project that was left meanwhile", async () => {
    const store = createEditorStore();
    const first = makeDetail();
    store.getState().load(first);
    const snap = deferred<ProjectDetail>();
    const pending = store.getState().refresh(() => snap.promise);
    store.getState().reset();
    const second = makeDetail();
    store.getState().load(second);
    snap.resolve(first);
    await pending;
    expect(store.getState().detail!.project.id).toBe(second.project.id);
  });
});

describe("subtitle drafts", () => {
  it("survive a new revision of the page and are listed until saved or dropped", () => {
    const store = createEditorStore();
    const detail = makeDetail();
    const scene = detail.scenes[0]!;
    const rev = detail.scripts[scene.id]!;
    store.getState().load(detail);
    store.getState().editSubtitle(scene.id, { text: "修正後的字幕", baseRevisionId: rev.id });
    expect(unsavedSubtitlePages(store.getState())).toEqual([1]);

    // The script is saved again (new revision): the correction is still there.
    store.getState().applyEvent({ kind: "script", script: makeRevision(scene.id, "新的講稿", 2, "user") });
    expect(store.getState().subtitleDrafts[scene.id]?.text).toBe("修正後的字幕");
    expect(unsavedSubtitlePages(store.getState())).toEqual([1]);

    store.getState().editSubtitle(scene.id, null);
    expect(unsavedSubtitlePages(store.getState())).toEqual([]);
  });

  it("are cleared when another project is opened", () => {
    const store = createEditorStore();
    const detail = makeDetail();
    store.getState().load(detail);
    store.getState().editSubtitle(detail.scenes[0]!.id, { text: "x", baseRevisionId: "r" });
    store.getState().load(makeDetail());
    expect(store.getState().subtitleDrafts).toEqual({});
  });
});

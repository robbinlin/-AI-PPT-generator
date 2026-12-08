import { describe, expect, it } from "vitest";
import type { Asset, ProjectDetail } from "@lvs/shared";
import { fmt, t } from "../../i18n";
import { isProjectDone } from "../../lib/scenes";
import { makeDetail, testId } from "../../test/fixtures";
import { statusSummary } from "./StatusDots";
import { buildSteps } from "./StepBar";

/**
 * How the owner makes their videos: 40 pages, a presenter on page 1 only, video exported and
 * current. That is a finished project, not 「補齊 39 頁人像」.
 */
function presenterOnFirstPageOnly(current: boolean): ProjectDetail {
  const detail = makeDetail(4);
  detail.project.settings.avatar.enabled = true;
  for (const s of detail.scenes) {
    s.script = { status: "ready" };
    s.audio = { status: "ready", assetId: testId() };
    s.subtitle = { status: "ready" };
    s.avatar = { status: "missing" };
  }
  detail.scenes[0]!.avatar = { status: "ready", assetId: testId() };
  const video: Asset = {
    id: testId(),
    projectId: detail.project.id,
    kind: "video",
    storageKey: "v.mp4",
    mimeType: "video/mp4",
    sizeBytes: 1,
    inputHash: "render-1",
    producedBy: {},
    createdAt: "2026-10-02T00:00:00.000Z",
  };
  return { ...detail, assets: { [video.id]: video }, currentRenderHashes: [current ? "render-1" : "render-2"] };
}

describe("a project whose video is exported and current", () => {
  it("reads as done: no next paid step, the avatar step is done with its count", () => {
    const detail = presenterOnFirstPageOnly(true);
    expect(isProjectDone(detail)).toBe(true);
    const { steps, next } = buildSteps(detail);
    expect(next).toBeUndefined();
    const avatar = steps.find((s) => s.id === "avatar")!;
    expect(avatar.done).toBe(true);
    expect(avatar.partial).toBe(true);
    expect(avatar.count).toEqual({ done: 1, total: 4 });
  });

  it("does not list a missing presenter as work left on the other pages", () => {
    const detail = presenterOnFirstPageOnly(true);
    const page2 = detail.scenes[1]!;
    expect(statusSummary(page2, ["script", "audio", "avatar", "subtitle"])?.text).toBe(fmt(t.pageList.notMade, { list: t.status.avatar }));
    expect(statusSummary(page2, ["script", "audio", "avatar", "subtitle"], "ai", ["avatar"])).toBeNull();
  });

  it("still points at the presenters while the video is not current", () => {
    const detail = presenterOnFirstPageOnly(false);
    expect(isProjectDone(detail)).toBe(false);
    expect(buildSteps(detail).next?.id).toBe("avatar");
  });
});

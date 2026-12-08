/**
 * 「人像只在指定頁面」 (avatar.pages = "chosen" + Scene.presenter) and slides that are hidden in
 * PowerPoint being imported as hidden pages. Fake seams, no providers.
 */
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { presenterOnScene, ProjectSettings, type CostEstimate, type Job, type ProjectDetail } from "@lvs/shared";
import { assets, jobs, scenes } from "../src/db/schema.js";
import { unimplementedSeams, type GenerationSeams } from "../src/jobs/handlers/generation.js";
import { createTestServer, FakeParserRunner, multipart, TINY_PDF, type TestServer } from "./helpers.js";

const speechCalls: string[] = [];
const avatarCalls: string[] = [];

async function fakeAsset(db: TestServer["ctx"]["db"], projectId: string, kind: string, inputHash: string, jobId: string) {
  const id = randomUUID();
  await db.insert(assets).values({ id, projectId, kind, storageKey: `fake/${id}`, mimeType: "application/octet-stream", sizeBytes: 1, inputHash, producedBy: { jobId } });
  return id;
}

const seams: GenerationSeams = {
  ...unimplementedSeams,
  async synthesizeSpeech({ ctx, scene, inputHash }) {
    speechCalls.push(scene.id);
    const assetId = await fakeAsset(ctx.db, ctx.job.projectId, "audio", inputHash, ctx.job.id);
    await ctx.db.update(scenes).set({ durationSec: 5, audio: { status: "ready", assetId, inputHash, jobId: ctx.job.id } }).where(eq(scenes.id, scene.id));
  },
  async generateAvatar({ ctx, scene, inputHash }) {
    avatarCalls.push(scene.id);
    const assetId = await fakeAsset(ctx.db, ctx.job.projectId, "avatar_video", inputHash, ctx.job.id);
    await ctx.storage.put(`fake/${assetId}`, Buffer.from("clip"), "video/mp4");
    await ctx.db.update(scenes).set({ avatar: { status: "ready", assetId, inputHash, jobId: ctx.job.id } }).where(eq(scenes.id, scene.id));
  },
  async translateScript({ pageNumber }) {
    const text = `Page ${pageNumber} in English.`;
    return { script: text, pronunciationText: text, subtitleText: text, estimatedDurationSec: 2 };
  },
  async renderVideo({ ctx, inputHash }) {
    return { videoAssetId: await fakeAsset(ctx.db, ctx.job.projectId, "video", inputHash, ctx.job.id) };
  },
};

let t: TestServer;
let projectId: string;
const parser = new FakeParserRunner([
  { pageNumber: 1, title: "A", plainText: "第一頁" },
  { pageNumber: 2, title: "B", plainText: "第二頁" },
  { pageNumber: 3, title: "C", plainText: "第三頁" },
  { pageNumber: 4, title: "D", plainText: "第四頁" },
]);

const detail = async (pid = projectId) => (await t.app.inject({ method: "GET", url: `/projects/${pid}` })).json() as ProjectDetail;
const estimate = async (query: string) => (await t.app.inject({ method: "GET", url: `/projects/${projectId}/estimate?${query}` })).json() as CostEstimate;
async function run(payload: Record<string, unknown>) {
  const res = await t.app.inject({ method: "POST", url: `/projects/${projectId}/jobs`, payload });
  expect(res.statusCode).toBe(202);
  await t.ctx.runner.drain();
  const [row] = await t.ctx.db.select().from(jobs).where(eq(jobs.id, (res.json() as { job: Job }).job.id));
  return row!;
}
const patchSettings = (settings: Record<string, unknown>) => t.app.inject({ method: "PATCH", url: `/projects/${projectId}`, payload: { settings } });

beforeAll(async () => {
  t = await createTestServer({ seams, parser });
  const res = await t.app.inject({
    method: "POST",
    url: "/projects",
    payload: { name: "chosen", settings: { llmProviderId: "mock", voice: { providerId: "mock", voiceId: "mock-zh-f" }, avatar: { enabled: true, providerId: "mock", avatarId: "mock-teacher" } } },
  });
  projectId = res.json().id;
  await t.app.inject({ method: "POST", url: `/projects/${projectId}/source`, ...multipart("deck.pdf", TINY_PDF, "application/pdf") });
  await t.ctx.runner.drain();
  for (const [i, sc] of (await detail()).scenes.entries()) {
    await t.app.inject({ method: "PUT", url: `/projects/${projectId}/scenes/${sc.id}/script`, payload: { script: `這是第 ${i + 1} 頁的講稿內容。` } });
  }
});
afterAll(async () => {
  await t.cleanup();
});

describe("presenterOnScene", () => {
  it("is every page by default, and only the marked pages with 「只在指定頁面」", () => {
    const all = ProjectSettings.parse({ avatar: { enabled: true, avatarId: "x" } }).avatar;
    expect(all.pages).toBe("all");
    expect(presenterOnScene(all, { presenter: false })).toBe(true);
    const chosen = { ...all, pages: "chosen" as const };
    expect(presenterOnScene(chosen, { presenter: false })).toBe(false);
    expect(presenterOnScene(chosen, { presenter: true })).toBe(true);
    expect(presenterOnScene({ ...chosen, enabled: false }, { presenter: true })).toBe(false);
  });
});

describe("presenter on chosen pages only", () => {
  it("switching with clips already made starts from those pages", async () => {
    let d = await detail();
    expect(d.scenes.every((s) => s.presenter === false)).toBe(true);
    // The user made a presenter for page 1 only, then says so in the settings.
    expect((await run({ type: "generate_avatar", sceneIds: [d.scenes[0]!.id] })).status).toBe("succeeded");
    expect((await patchSettings({ avatar: { pages: "chosen" } })).statusCode).toBe(200);
    d = await detail();
    expect(d.project.settings.avatar.pages).toBe("chosen");
    expect(d.scenes.map((s) => s.presenter)).toEqual([true, false, false, false]);
    // Switching back and forth keeps the choice (nothing is re-seeded once pages are marked).
    await patchSettings({ avatar: { pages: "all" } });
    await t.app.inject({ method: "PATCH", url: `/projects/${projectId}/scenes/${d.scenes[0]!.id}`, payload: { presenter: false } });
    await t.app.inject({ method: "PATCH", url: `/projects/${projectId}/scenes/${d.scenes[1]!.id}`, payload: { presenter: true } });
    await patchSettings({ avatar: { pages: "chosen" } });
    expect((await detail()).scenes.map((s) => s.presenter)).toEqual([false, true, false, false]);
  });

  it("sets the chosen pages in one step and reports only what changed", async () => {
    const d = await detail();
    const res = await t.app.inject({ method: "PUT", url: `/projects/${projectId}/presenter-pages`, payload: { sceneIds: [d.scenes[0]!.id, d.scenes[3]!.id] } });
    expect(res.statusCode).toBe(200);
    expect((res.json() as { scenes: Array<{ id: string }> }).scenes.map((s) => s.id).sort()).toEqual([d.scenes[0]!.id, d.scenes[1]!.id, d.scenes[3]!.id].sort());
    expect((await detail()).scenes.map((s) => s.presenter)).toEqual([true, false, false, true]);
    const other = await t.app.inject({ method: "PUT", url: `/projects/${randomUUID()}/presenter-pages`, payload: { sceneIds: [] } });
    expect(other.statusCode).toBe(404);
  });

  it("prices and makes clips for the chosen pages only, and narration for the rest", async () => {
    const d = await detail();
    // Page 1 has audio + clip; pages 2-4 have neither. Chosen: 1 and 4.
    const e = await estimate("type=generate_avatar");
    expect(e.sceneCount).toBe(1); // page 4 only
    expect(e.narrationOnlySceneCount).toBe(2); // pages 2 and 3: narration, no clip
    const chars = [1, 2, 3].reduce((n, i) => n + d.scripts[d.scenes[i]!.id]!.pronunciationText.length, 0);
    expect(e.lines.find((l) => l.unit === "chars")?.quantity).toBe(chars);
    expect((await estimate("type=generate_avatar&scope=all")).sceneCount).toBe(2);

    speechCalls.length = 0;
    avatarCalls.length = 0;
    const row = await run({ type: "generate_avatar" });
    expect(row.error ?? "").toBe("");
    expect(row.status).toBe("succeeded");
    expect(speechCalls).toEqual([d.scenes[1]!.id, d.scenes[2]!.id, d.scenes[3]!.id]);
    expect(avatarCalls).toEqual([d.scenes[3]!.id]);
    const after = await detail();
    expect(after.scenes.map((s) => s.audio.status)).toEqual(["ready", "ready", "ready", "ready"]);
    expect(after.scenes.map((s) => s.avatar.status)).toEqual(["ready", "missing", "missing", "ready"]);
    const done = await estimate("type=generate_avatar");
    expect(done.sceneCount).toBe(0);
    expect(done.total).toBe(0);
    // A page that is not chosen is never animated, also when asked for by id.
    avatarCalls.length = 0;
    await run({ type: "generate_avatar", sceneIds: [d.scenes[1]!.id], force: true });
    expect(avatarCalls).toEqual([]);
  });

  it("the exported video follows the choice: changing it makes the video outdated, changing it back does not", async () => {
    const row = await run({ type: "render_video", preset: "preview_540p", burnSubtitles: false });
    expect(row.status).toBe("succeeded");
    const videoId = (row.result as { videoAssetId: string }).videoAssetId;
    let d = await detail();
    const hash = d.assets[videoId]?.inputHash;
    expect(d.currentRenderHashes).toContain(hash);
    await t.app.inject({ method: "PATCH", url: `/projects/${projectId}/scenes/${d.scenes[3]!.id}`, payload: { presenter: false } });
    d = await detail();
    expect(d.currentRenderHashes).not.toContain(hash);
    await t.app.inject({ method: "PATCH", url: `/projects/${projectId}/scenes/${d.scenes[3]!.id}`, payload: { presenter: true } });
    expect((await detail()).currentRenderHashes).toContain(hash);
  });

  it("a translated copy keeps the chosen pages", async () => {
    const res = await t.app.inject({ method: "POST", url: `/projects/${projectId}/translations`, payload: { language: "en" } });
    expect(res.statusCode).toBeLessThan(300);
    const copyId = ((res.json() as { project: { id: string } }).project ?? (res.json() as { id: string })).id;
    await t.ctx.runner.drain();
    const copy = await detail(copyId);
    expect(copy.project.settings.avatar.pages).toBe("chosen");
    expect(copy.scenes.map((s) => s.presenter)).toEqual([true, false, false, true]);
  });
});

describe("slides hidden in PowerPoint", () => {
  it("are imported hidden, stay as the user set them, and follow a change made in the deck", async () => {
    const deck = new FakeParserRunner([
      { pageNumber: 1, title: "Intro", plainText: "Welcome", hiddenInSource: false },
      { pageNumber: 2, title: "Backup", plainText: "Extra numbers", hiddenInSource: true },
      { pageNumber: 3, title: "Appendix", plainText: "More", hiddenInSource: true },
      { pageNumber: 4, title: "End", plainText: "Thanks", hiddenInSource: false },
    ]);
    const s = await createTestServer({ parser: deck });
    try {
      const id = (await s.app.inject({ method: "POST", url: "/projects", payload: { name: "hidden" } })).json().id as string;
      const get = async () => (await s.app.inject({ method: "GET", url: `/projects/${id}` })).json() as ProjectDetail;
      const upload = async () => {
        const res = await s.app.inject({ method: "POST", url: `/projects/${id}/source`, ...multipart("deck.pptx", TINY_PDF, "application/pdf") });
        await s.ctx.runner.drain();
        const [job] = await s.ctx.db.select().from(jobs).where(eq(jobs.id, (res.json() as { job: Job }).job.id));
        return job!;
      };
      const job = await upload();
      expect(job.status).toBe("succeeded");
      expect((job.result as { hiddenFromSource?: number }).hiddenFromSource).toBe(2);
      let d = await get();
      expect(d.slides.map((sl) => sl.hidden)).toEqual([false, true, true, false]);
      // The hidden pages are not part of the video or of any job.
      expect(d.totalDurationSec).toBe(0);

      // The user shows page 2 here and hides page 4; the same deck uploaded again changes neither.
      await s.app.inject({ method: "PATCH", url: `/projects/${id}/slides/${d.slides[1]!.id}`, payload: { hidden: false } });
      await s.app.inject({ method: "PATCH", url: `/projects/${id}/slides/${d.slides[3]!.id}`, payload: { hidden: true } });
      await upload();
      d = await get();
      expect(d.slides.map((sl) => sl.hidden)).toEqual([false, false, true, true]);

      // In PowerPoint, page 3 is shown again and page 1 is hidden: those two follow the deck.
      deck.pages = deck.pages.map((p) => (p.pageNumber === 3 ? { ...p, hiddenInSource: false } : p.pageNumber === 1 ? { ...p, hiddenInSource: true } : p));
      const again = await upload();
      d = await get();
      expect(d.slides.map((sl) => sl.hidden)).toEqual([true, false, false, true]);
      expect((again.result as { hiddenFromSource?: number }).hiddenFromSource).toBe(1);
    } finally {
      await s.cleanup();
    }
  });

  it("a deck imported before this was recorded keeps its pages as they are on re-upload", async () => {
    const deck = new FakeParserRunner([
      { pageNumber: 1, title: "Intro", plainText: "Welcome" },
      { pageNumber: 2, title: "Backup", plainText: "Extra numbers" },
    ]);
    const s = await createTestServer({ parser: deck });
    try {
      const id = (await s.app.inject({ method: "POST", url: "/projects", payload: { name: "old" } })).json().id as string;
      const get = async () => (await s.app.inject({ method: "GET", url: `/projects/${id}` })).json() as ProjectDetail;
      await s.app.inject({ method: "POST", url: `/projects/${id}/source`, ...multipart("deck.pptx", TINY_PDF, "application/pdf") });
      await s.ctx.runner.drain();
      expect((await get()).slides.map((sl) => sl.hidden)).toEqual([false, false]);
      // The same deck, now read by a parser that reports page 2 as hidden in PowerPoint.
      deck.pages = [{ ...deck.pages[0]!, hiddenInSource: false }, { ...deck.pages[1]!, hiddenInSource: true }];
      await s.app.inject({ method: "POST", url: `/projects/${id}/source`, ...multipart("deck.pptx", TINY_PDF, "application/pdf") });
      await s.ctx.runner.drain();
      expect((await get()).slides.map((sl) => sl.hidden)).toEqual([false, false]);
    } finally {
      await s.cleanup();
    }
  });
});

import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Job, ProjectDetail, ProjectEvent, ScriptRevision } from "@lvs/shared";
import { jobs, outlineRevisions } from "../src/db/schema.js";
import { createTestServer, FakeParserRunner, multipart, TINY_PDF, type TestServer } from "./helpers.js";

let t: TestServer;
let projectId: string;

beforeAll(async () => {
  t = await createTestServer();
});
afterAll(async () => {
  await t.cleanup();
});

describe("project lifecycle", () => {
  it("health", async () => {
    const res = await t.app.inject({ method: "GET", url: "/health" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ok: true });
  });

  it("creates a project with default settings", async () => {
    const res = await t.app.inject({ method: "POST", url: "/projects", payload: { name: "運動生理學 第3週" } });
    expect(res.statusCode).toBe(201);
    const p = res.json();
    projectId = p.id;
    expect(p.settings.language).toBe("zh-TW");
    expect(p.settings.voice.voiceId).toBe("Orus");
    const list = await t.app.inject({ method: "GET", url: "/projects" });
    expect(list.json()).toHaveLength(1);
  });

  it("rejects an invalid body with ApiError shape", async () => {
    const res = await t.app.inject({ method: "POST", url: "/projects", payload: { name: "" } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe("bad_request");
  });

  it("answers a truncated or malformed project link with 404, not 500", async () => {
    for (const url of ["/projects/7684974e-b946a185", "/projects/abc", "/projects/00000000-0000-4000-8000-000000000000/jobs"]) {
      const res = await t.app.inject({ method: "GET", url });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe("not_found");
    }
  });

  it("rejects an unsupported upload", async () => {
    const res = await t.app.inject({ method: "POST", url: `/projects/${projectId}/source`, ...multipart("x.docx", Buffer.from("PK\x03\x04word/document.xml")) });
    expect(res.statusCode).toBe(400);
  });

  it("uploads a PDF, parses it, creates slides and scenes", async () => {
    const res = await t.app.inject({ method: "POST", url: `/projects/${projectId}/source`, ...multipart("deck.pdf", TINY_PDF, "application/pdf") });
    expect(res.statusCode).toBe(200);
    const { sourceDocument, job } = res.json();
    expect(sourceDocument.kind).toBe("pdf");
    expect(sourceDocument.version).toBe(1);
    expect(job.type).toBe("parse_document");

    await t.ctx.runner.drain();
    const [row] = await t.ctx.db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(row?.status).toBe("succeeded");
    expect(row?.progress).toBe(1);

    const detail = (await t.app.inject({ method: "GET", url: `/projects/${projectId}` })).json() as ProjectDetail;
    expect(detail.sourceDocument?.parseStatus).toBe("succeeded");
    expect(detail.sourceDocument?.pageCount).toBe(2);
    expect(detail.slides).toHaveLength(2);
    expect(detail.scenes).toHaveLength(2);
    expect(detail.slides[1]?.content.notes).toBe("mention effect size");
    expect(detail.scenes[0]?.script.status).toBe("missing");
    const imageId = detail.slides[0]!.imageAssetId!;
    expect(detail.assets[imageId]?.kind).toBe("slide_image");
    expect(detail.assets[imageId]?.width).toBe(1920);
  });

  it("serves assets through signed URLs with range support", async () => {
    const detail = (await t.app.inject({ method: "GET", url: `/projects/${projectId}` })).json() as ProjectDetail;
    const assetId = detail.slides[0]!.imageAssetId!;
    const unsigned = await t.app.inject({ method: "GET", url: `/assets/${assetId}` });
    expect(unsigned.statusCode).toBe(403);
    const { url } = (await t.app.inject({ method: "GET", url: `/projects/${projectId}/assets/${assetId}/url` })).json();
    expect(url).toMatch(/^http:\/\/api\.test\/assets\//);
    const path = url.replace("http://api.test", "");
    const full = await t.app.inject({ method: "GET", url: path });
    expect(full.statusCode).toBe(200);
    expect(full.headers["content-type"]).toBe("image/png");
    expect(full.rawPayload.length).toBeGreaterThan(20);
    const partial = await t.app.inject({ method: "GET", url: path, headers: { range: "bytes=0-3" } });
    expect(partial.statusCode).toBe(206);
    expect(partial.rawPayload.length).toBe(4);
    expect(partial.headers["content-range"]).toMatch(/^bytes 0-3\//);
  });

  it("PUT script creates revisions, no-ops on identical text, marks audio stale", async () => {
    let detail = (await t.app.inject({ method: "GET", url: `/projects/${projectId}` })).json() as ProjectDetail;
    const scene = detail.scenes[0]!;
    const r1 = await t.app.inject({ method: "PUT", url: `/projects/${projectId}/scenes/${scene.id}/script`, payload: { script: "各位好，  今天介紹  VO2max。" } });
    expect(r1.statusCode).toBe(200);
    const rev1 = r1.json() as ScriptRevision;
    expect(rev1.version).toBe(1);
    expect(rev1.source).toBe("user");
    expect(rev1.pronunciationText).toBe("各位好， 今天介紹 VO2max。");

    const again = (await t.app.inject({ method: "PUT", url: `/projects/${projectId}/scenes/${scene.id}/script`, payload: { script: "各位好，  今天介紹  VO2max。" } })).json();
    expect(again.id).toBe(rev1.id);

    // Pretend audio exists so we can observe it going stale.
    const { scenes: scenesTable } = await import("../src/db/schema.js");
    await t.ctx.db.update(scenesTable).set({ audio: { status: "ready", assetId: rev1.id, inputHash: "old" } }).where(eq(scenesTable.id, scene.id));

    const r2 = await t.app.inject({ method: "PUT", url: `/projects/${projectId}/scenes/${scene.id}/script`, payload: { script: "各位好，今天介紹最大攝氧量。" } });
    const rev2 = r2.json() as ScriptRevision;
    expect(rev2.version).toBe(2);
    detail = (await t.app.inject({ method: "GET", url: `/projects/${projectId}` })).json() as ProjectDetail;
    const updated = detail.scenes.find((s) => s.id === scene.id)!;
    expect(updated.scriptRevisionId).toBe(rev2.id);
    expect(updated.script.status).toBe("ready");
    expect(updated.audio.status).toBe("stale");
    expect(detail.scripts[scene.id]?.id).toBe(rev2.id);
    expect(detail.totalDurationSec).toBeGreaterThan(0);

    const history = (await t.app.inject({ method: "GET", url: `/projects/${projectId}/scenes/${scene.id}/scripts` })).json();
    expect(history.map((h: ScriptRevision) => h.version)).toEqual([2, 1]);
  });

  it("a subtitle-only fix re-times the cues and keeps the speech and presenter", async () => {
    let detail = (await t.app.inject({ method: "GET", url: `/projects/${projectId}` })).json() as ProjectDetail;
    const scene = detail.scenes.at(-1)!;
    const url = `/projects/${projectId}/scenes/${scene.id}/script`;
    const rev = (await t.app.inject({ method: "PUT", url, payload: { script: "在連續變異數方面，存活組較重。至於類別變異數，比例較高。" } })).json() as ScriptRevision;
    // Finished speech, presenter clip and subtitles for this text.
    const { scenes: scenesTable } = await import("../src/db/schema.js");
    const { audioInputHash } = await import("../src/jobs/hashes.js");
    const { buildCues } = await import("@lvs/pipeline");
    const settings = detail.project.settings;
    const aHash = audioInputHash({ pronunciationText: rev.pronunciationText, settings, glossaryReadings: detail.outline?.glossary });
    const cues = buildCues({ subtitleText: rev.subtitleText, durationSec: 6, maxCharsPerLine: settings.subtitles.style.maxCharsPerLine, language: settings.language });
    const audio = { status: "ready" as const, assetId: rev.id, inputHash: aHash };
    const avatar = { status: "ready" as const, assetId: rev.id, inputHash: "clip" };
    await t.ctx.db.update(scenesTable).set({ audio, avatar, durationSec: 6, subtitle: { status: "ready", assetId: rev.id, inputHash: "old", cues } }).where(eq(scenesTable.id, scene.id));

    const fixedText = "在連續變項方面，存活組較重。至於類別變項，比例較高。";
    const r = await t.app.inject({ method: "PUT", url, payload: { script: rev.script, pronunciationText: rev.pronunciationText, subtitleText: fixedText } });
    expect(r.statusCode).toBe(200);
    expect((r.json() as ScriptRevision).subtitleText).toBe(fixedText);
    const [row] = await t.ctx.db.select().from(scenesTable).where(eq(scenesTable.id, scene.id));
    expect(row!.audio).toEqual(audio);
    expect(row!.avatar).toEqual(avatar);
    expect(row!.subtitle.status).toBe("ready");
    expect(row!.subtitle.cues!.map((c) => c.text).join("")).toBe(fixedText);
    expect(row!.subtitle.assetId).not.toBe(rev.id);
    detail = (await t.app.inject({ method: "GET", url: `/projects/${projectId}` })).json() as ProjectDetail;
    const shown = detail.scenes.find((s) => s.id === scene.id)!;
    expect([shown.audio.status, shown.subtitle.status]).toEqual(["ready", "ready"]);

    // Saving the same script again (autosave, 「講稿沒問題」) keeps the corrected subtitle.
    const again = (await t.app.inject({ method: "PUT", url, payload: { script: rev.script } })).json() as ScriptRevision;
    expect(again.subtitleText).toBe(fixedText);
  });

  it("re-upload keeps scripts for unchanged pages and marks changed pages stale", async () => {
    t.parser.pages = [
      { pageNumber: 1, title: "Intro", plainText: "Welcome to the course" }, // unchanged => script survives
      { pageNumber: 2, title: "Methods v2", plainText: "ANOVA, VO2max and HRV", notes: "mention effect size" }, // changed => stale
      { pageNumber: 3, title: "New", plainText: "Brand new page" },
    ];
    let detail = (await t.app.inject({ method: "GET", url: `/projects/${projectId}` })).json() as ProjectDetail;
    const scene2 = detail.scenes[1]!;
    await t.app.inject({ method: "PUT", url: `/projects/${projectId}/scenes/${scene2.id}/script`, payload: { script: "第二頁講稿" } });
    const scene1Id = detail.scenes[0]!.id;

    const res = await t.app.inject({ method: "POST", url: `/projects/${projectId}/source`, ...multipart("deck-v2.pdf", TINY_PDF, "application/pdf") });
    expect(res.json().sourceDocument.version).toBe(2);
    await t.ctx.runner.drain();

    detail = (await t.app.inject({ method: "GET", url: `/projects/${projectId}` })).json() as ProjectDetail;
    expect(detail.slides).toHaveLength(3);
    expect(detail.scenes).toHaveLength(3);
    expect(detail.scenes[0]!.id).toBe(scene1Id);
    expect(detail.scenes[0]!.script.status).toBe("ready");
    expect(detail.scripts[scene1Id]?.version).toBe(2);
    expect(detail.scenes[1]!.id).toBe(scene2.id);
    expect(detail.scenes[1]!.script.status).toBe("stale");
    expect(detail.scripts[scene2.id]?.script).toBe("第二頁講稿");
    expect(detail.scenes[2]!.script.status).toBe("missing");
  });

  it("reorders and hides slides", async () => {
    let detail = (await t.app.inject({ method: "GET", url: `/projects/${projectId}` })).json() as ProjectDetail;
    const ids = detail.slides.map((s) => s.id);
    const reordered = [ids[2]!, ids[0]!, ids[1]!];
    const res = await t.app.inject({ method: "POST", url: `/projects/${projectId}/slides/reorder`, payload: { slideIds: reordered } });
    expect(res.statusCode).toBe(200);
    detail = (await t.app.inject({ method: "GET", url: `/projects/${projectId}` })).json() as ProjectDetail;
    expect(detail.slides.map((s) => s.id)).toEqual(reordered);
    expect(detail.scenes.map((s) => s.slideId)).toEqual(reordered);
    const bad = await t.app.inject({ method: "POST", url: `/projects/${projectId}/slides/reorder`, payload: { slideIds: [ids[0]] } });
    expect(bad.statusCode).toBe(400);
    const hide = await t.app.inject({ method: "PATCH", url: `/projects/${projectId}/slides/${ids[2]}`, payload: { hidden: true } });
    expect(hide.json().hidden).toBe(true);
    // restore order for later tests
    await t.app.inject({ method: "POST", url: `/projects/${projectId}/slides/reorder`, payload: { slideIds: ids } });
  });

  it("PATCH scene updates mute and layout", async () => {
    const detail = (await t.app.inject({ method: "GET", url: `/projects/${projectId}` })).json() as ProjectDetail;
    const scene = detail.scenes[0]!;
    const res = await t.app.inject({ method: "PATCH", url: `/projects/${projectId}/scenes/${scene.id}`, payload: { muted: true, avatarLayout: { anchor: "top-left" }, tailPauseSec: 1.5 } });
    expect(res.statusCode).toBe(200);
    expect(res.json().muted).toBe(true);
    expect(res.json().avatarLayout.anchor).toBe("top-left");
    expect(res.json().avatarLayout.size).toBe(0.35);
    const reset = await t.app.inject({ method: "PATCH", url: `/projects/${projectId}/scenes/${scene.id}`, payload: { muted: false, avatarLayout: null } });
    expect(reset.json().avatarLayout).toBeUndefined();
  });

  it("generate_script plans the outline first and fails non-retryably without a configured LLM key", async () => {
    const res = await t.app.inject({ method: "POST", url: `/projects/${projectId}/jobs`, payload: { type: "generate_script" } });
    expect(res.statusCode).toBe(202);
    const { job, estimate } = res.json() as { job: Job; estimate: { lines: unknown[] } };
    expect(job.status).toBe("queued");
    expect(estimate.lines.length).toBeGreaterThan(0);
    await t.ctx.runner.drain();
    const [row] = await t.ctx.db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(row?.status).toBe("failed");
    expect(row?.attempts).toBe(1); // configuration errors are non-retryable
    expect(row?.error).toMatch(/還沒有設定 API 金鑰/);
    const listed = (await t.app.inject({ method: "GET", url: `/projects/${projectId}/jobs?status=failed` })).json();
    expect(listed.some((j: Job) => j.id === job.id)).toBe(true);
  });

  it("render_video refuses when audio is missing", async () => {
    const res = await t.app.inject({ method: "POST", url: `/projects/${projectId}/jobs`, payload: { type: "render_video" } });
    const jobId = res.json().job.id;
    await t.ctx.runner.drain();
    const [row] = await t.ctx.db.select().from(jobs).where(eq(jobs.id, jobId));
    expect(row?.status).toBe("failed");
    expect(row?.error).toMatch(/^第 1、2 頁的語音不是最新的，請先按上方的「補齊語音」，或在「匯出影片」裡按「產生語音並匯出」$/);
  });

  it("estimate endpoint", async () => {
    const res = await t.app.inject({ method: "GET", url: `/projects/${projectId}/estimate?type=synthesize_speech` });
    expect(res.statusCode).toBe(200);
    expect(res.json().lines[0].unit).toBe("chars");
    const bad = await t.app.inject({ method: "GET", url: `/projects/${projectId}/estimate?type=nope` });
    expect(bad.statusCode).toBe(400);
  });

  it("exports the script as markdown (sync route and job)", async () => {
    const res = await t.app.inject({ method: "GET", url: `/projects/${projectId}/export/script?format=md` });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("# 運動生理學 第3週");
    expect(res.body).toContain("各位好，今天介紹最大攝氧量。");
    expect(res.body).not.toContain("Brand new page"); // hidden slide excluded
    const job = (await t.app.inject({ method: "POST", url: `/projects/${projectId}/jobs`, payload: { type: "export_script", format: "txt" } })).json().job as Job;
    await t.ctx.runner.drain();
    const [row] = await t.ctx.db.select().from(jobs).where(eq(jobs.id, job.id));
    expect(row?.status).toBe("succeeded");
    expect(row?.result).toMatchObject({ format: "txt" });
  });

  it("streams job events over SSE", async () => {
    await t.app.listen({ port: 0, host: "127.0.0.1" });
    const address = t.app.server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}/projects/${projectId}/events`, { signal: ac.signal });
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    // first chunk is the ": connected" comment
    const first = await reader.read();
    buffer += decoder.decode(first.value);
    expect(buffer).toContain(": connected");

    const enqueue = await t.app.inject({ method: "POST", url: `/projects/${projectId}/jobs`, payload: { type: "export_script", format: "md" } });
    const jobId = enqueue.json().job.id;
    let event: ProjectEvent | undefined;
    for (let i = 0; i < 10 && !event; i++) {
      const chunk = await reader.read();
      buffer += decoder.decode(chunk.value);
      const m = /event: job\ndata: (.*)\n\n/.exec(buffer);
      if (m) event = JSON.parse(m[1]!);
    }
    ac.abort();
    expect(event?.kind).toBe("job");
    expect((event as { job: Job }).job.id).toBe(jobId);
    await t.ctx.runner.drain();
  });

  it("deletes the project", async () => {
    const res = await t.app.inject({ method: "DELETE", url: `/projects/${projectId}` });
    expect(res.statusCode).toBe(204);
    const gone = await t.app.inject({ method: "GET", url: `/projects/${projectId}` });
    expect(gone.statusCode).toBe(404);
  });
});

describe("providers", () => {
  it("lists providers and stores an encrypted key", async () => {
    const before = (await t.app.inject({ method: "GET", url: "/providers" })).json();
    const el = before.find((p: { id: string }) => p.id === "elevenlabs");
    expect(el.configured).toBe(false);
    const set = await t.app.inject({ method: "PUT", url: "/providers/elevenlabs/key", payload: { apiKey: "sk-test-123" } });
    expect(set.json().configured).toBe(true);
    const { providerKeys } = await import("../src/db/schema.js");
    const [row] = await t.ctx.db.select().from(providerKeys);
    expect(row?.ciphertext).not.toContain("sk-test-123");
    expect((await t.ctx.providers.credentials("dev", "elevenlabs")).apiKey).toBe("sk-test-123");
    // A key encrypted under a different process key must read as "not configured", not as a run-time failure.
    const { KeyCrypto } = await import("../src/services/providers.js");
    await t.ctx.db
      .update(providerKeys)
      .set({ ciphertext: new KeyCrypto(Buffer.alloc(32, 5)).encrypt("sk-old") })
      .where(eq(providerKeys.providerId, "elevenlabs"));
    const stale = (await t.app.inject({ method: "GET", url: "/providers" })).json().find((p: { id: string }) => p.id === "elevenlabs");
    expect(stale.configured).toBe(false);
    const del = await t.app.inject({ method: "DELETE", url: "/providers/elevenlabs/key" });
    expect(del.json().configured).toBe(false);
    const unknown = await t.app.inject({ method: "PUT", url: "/providers/nope/key", payload: { apiKey: "x" } });
    expect(unknown.statusCode).toBe(404);
    const voices = await t.app.inject({ method: "GET", url: "/providers/elevenlabs/voices" });
    expect(voices.statusCode).toBe(400); // no key configured
    const mockVoices = await t.app.inject({ method: "GET", url: "/providers/mock/voices" });
    expect(mockVoices.statusCode).toBe(200);
    expect(mockVoices.json().length).toBeGreaterThan(0);
    // Custom characters (self-hosted / mock avatar providers): upload, list, preview, delete.
    const mockInfo = (await t.app.inject({ method: "GET", url: "/providers" })).json().find((p: { id: string; kind: string }) => p.id === "mock" && p.kind === "avatar");
    expect(mockInfo.customCharacters).toBe(true);
    const png = Buffer.from("89504e470d0a1a0a", "hex");
    const up = multipart("me.png", png, "image/png");
    const created = await t.app.inject({ method: "POST", url: "/providers/mock/characters", payload: up.payload, headers: up.headers });
    expect(created.statusCode).toBe(201);
    expect(created.json()).toMatchObject({ name: "me", kind: "personal" });
    const listed = (await t.app.inject({ method: "GET", url: "/providers/mock/avatars" })).json();
    expect(listed.some((a: { id: string }) => a.id === created.json().id)).toBe(true);
    const delChar = await t.app.inject({ method: "DELETE", url: `/providers/mock/characters/${created.json().id}` });
    expect(delChar.statusCode).toBe(204);
    const rejected = await t.app.inject({ method: "POST", url: "/providers/heygen/characters", payload: up.payload, headers: up.headers });
    expect(rejected.statusCode).toBe(400); // no key configured in tests -> 400 from requireAvatar
    // Custom voices (self-hosted / mock TTS): upload a reference clip, list, delete.
    const ttsInfo = (await t.app.inject({ method: "GET", url: "/providers" })).json().find((p: { id: string; kind: string }) => p.id === "mock" && p.kind === "tts");
    expect(ttsInfo.customVoices).toBe(true);
    const wav = multipart("my-voice.wav", Buffer.from("RIFF"), "audio/wav");
    const voice = await t.app.inject({ method: "POST", url: "/providers/mock/voices", payload: wav.payload, headers: wav.headers });
    expect(voice.statusCode).toBe(201);
    expect(voice.json()).toMatchObject({ name: "我的聲音・my-voice" });
    const voicesNow = (await t.app.inject({ method: "GET", url: "/providers/mock/voices" })).json();
    expect(voicesNow[0].id).toBe(voice.json().id);
    // The browser sends the name field before the file; a Chinese name arrives intact, and can be changed.
    const boundary = "----lvsNameFirst";
    const named = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\n我的上課聲音\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="錄音.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
      Buffer.from("RIFF"),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const zh = await t.app.inject({ method: "POST", url: "/providers/mock/voices", payload: named, headers: { "content-type": `multipart/form-data; boundary=${boundary}` } });
    expect(zh.json()).toMatchObject({ name: "我的聲音・我的上課聲音" });
    const renamed = await t.app.inject({ method: "PATCH", url: `/providers/mock/voices/${zh.json().id}`, payload: { name: "上課用" } });
    expect(renamed.statusCode).toBe(204);
    expect((await t.app.inject({ method: "GET", url: "/providers/mock/voices" })).json()[0].name).toBe("我的聲音・上課用");
    expect((await t.app.inject({ method: "PATCH", url: `/providers/mock/voices/${zh.json().id}`, payload: { name: " " } })).statusCode).toBe(400);
    expect((await t.app.inject({ method: "DELETE", url: `/providers/mock/voices/${voice.json().id}` })).statusCode).toBe(204);
    const mockAvatars = await t.app.inject({ method: "GET", url: "/providers/mock/avatars" });
    expect(mockAvatars.json()[0].id).toBe("mock-teacher");
  });
});

describe("replacing the deck", () => {
  it("keeps hidden pages hidden, keeps hand-written pages that vanished, and waits for running jobs", async () => {
    const parser = new FakeParserRunner([
      { pageNumber: 1, title: "Intro", plainText: "Welcome" },
      { pageNumber: 2, title: "Methods", plainText: "ANOVA" },
      { pageNumber: 3, title: "Results", plainText: "Effects" },
    ]);
    const t = await createTestServer({ parser });
    try {
      const id = (await t.app.inject({ method: "POST", url: "/projects", payload: { name: "replace" } })).json().id as string;
      const get = async () => (await t.app.inject({ method: "GET", url: `/projects/${id}` })).json() as ProjectDetail;
      await t.app.inject({ method: "POST", url: `/projects/${id}/source`, ...multipart("v1.pdf", TINY_PDF, "application/pdf") });
      await t.ctx.runner.drain();
      let d = await get();
      await t.app.inject({ method: "PATCH", url: `/projects/${id}/slides/${d.slides[0]!.id}`, payload: { hidden: true } });
      await t.app.inject({ method: "PUT", url: `/projects/${id}/scenes/${d.scenes[2]!.id}/script`, payload: { script: "我親手寫的結果說明。" } });

      // While a job runs, the deck can't be replaced.
      await t.app.inject({ method: "POST", url: `/projects/${id}/jobs`, payload: { type: "synthesize_speech", force: false } });
      const refused = await t.app.inject({ method: "POST", url: `/projects/${id}/source`, ...multipart("v2.pdf", TINY_PDF, "application/pdf") });
      expect(refused.statusCode).toBe(409);
      await t.ctx.runner.drain();

      // New deck: page 3 is gone, page 1 (hidden) got a small edit, page 2 unchanged.
      parser.pages = [{ pageNumber: 1, title: "Intro", plainText: "Welcome (2026)" }, parser.pages[1]!];
      await t.app.inject({ method: "POST", url: `/projects/${id}/source`, ...multipart("v2.pdf", TINY_PDF, "application/pdf") });
      await t.ctx.runner.drain();
      d = await get();
      expect(d.slides[0]!.hidden).toBe(true); // hidden by the user, edited: still hidden
      expect(d.slides).toHaveLength(3);
      const kept = d.slides[2]!;
      expect(kept.hidden).toBe(true);
      const keptScene = d.scenes.find((sc) => sc.slideId === kept.id)!;
      expect(d.scripts[keptScene.id]?.script).toBe("我親手寫的結果說明。");
      // A hand-written script marked stale (slide changed) is confirmed by saving the same text.
      const { scenes: scenesTable } = await import("../src/db/schema.js");
      await t.ctx.db.update(scenesTable).set({ script: { status: "stale" } }).where(eq(scenesTable.id, keptScene.id));
      expect((await get()).scenes.find((sc) => sc.id === keptScene.id)!.script.status).toBe("stale");
      await t.app.inject({ method: "PUT", url: `/projects/${id}/scenes/${keptScene.id}/script`, payload: { script: "我親手寫的結果說明。" } });
      expect((await get()).scenes.find((sc) => sc.id === keptScene.id)!.script.status).toBe("ready");
      expect(d.sourceDocument?.pageCount).toBe(2); // the parsed pages, not the kept one

      // The slide comes back: its kept page shows again (with the hand-written script), and while
      // the new deck is being read no page job can start.
      parser.pages = [
        { pageNumber: 1, title: "Intro", plainText: "Welcome" },
        { pageNumber: 2, title: "Methods", plainText: "ANOVA" },
        { pageNumber: 3, title: "Results", plainText: "Effects" },
      ];
      await t.app.inject({ method: "POST", url: `/projects/${id}/source`, ...multipart("v3.pdf", TINY_PDF, "application/pdf") });
      const during = await t.app.inject({ method: "POST", url: `/projects/${id}/jobs`, payload: { type: "synthesize_speech", force: false } });
      expect(during.statusCode).toBe(409);
      // A second deck while the first is still being read would delete its pages: refused.
      const second = await t.app.inject({ method: "POST", url: `/projects/${id}/source`, ...multipart("v4.pdf", TINY_PDF, "application/pdf") });
      expect(second.statusCode).toBe(409);
      await t.ctx.runner.drain();
      d = await get();
      expect(d.slides).toHaveLength(3);
      const back = d.scenes.find((sc) => sc.id === keptScene.id)!;
      expect(d.slides.find((sl) => sl.id === back.slideId)!.hidden).toBe(false);
      expect(d.slides[0]!.hidden).toBe(true); // the page the user hid stays hidden
    } finally {
      await t.close();
    }
  });
});

describe("stopping a deck that is still waiting", () => {
  it("marks the document stopped, so the editor offers the upload again", async () => {
    const t = await createTestServer();
    try {
      const id = (await t.app.inject({ method: "POST", url: "/projects", payload: { name: "stop-parse" } })).json().id as string;
      const up = await t.app.inject({ method: "POST", url: `/projects/${id}/source`, ...multipart("deck.pdf", TINY_PDF, "application/pdf") });
      const jobId = up.json().job.id as string;
      await t.app.inject({ method: "POST", url: `/projects/${id}/jobs/${jobId}/cancel` });
      const d = (await t.app.inject({ method: "GET", url: `/projects/${id}` })).json() as ProjectDetail;
      expect(d.sourceDocument?.parseStatus).toBe("cancelled");
    } finally {
      await t.close();
    }
  });
});

describe("outline vs. deck replacement", () => {
  it("refuses an outline while a deck is being read, and a deck while an outline is planned", async () => {
    const t = await createTestServer();
    try {
      const mk = async (name: string) => (await t.app.inject({ method: "POST", url: "/projects", payload: { name } })).json().id as string;
      const a = await mk("outline-a");
      await t.app.inject({ method: "POST", url: `/projects/${a}/source`, ...multipart("deck.pdf", TINY_PDF, "application/pdf") });
      const outline = await t.app.inject({ method: "POST", url: `/projects/${a}/jobs`, payload: { type: "generate_outline", force: true } });
      expect(outline.statusCode).toBe(409);

      const b = await mk("outline-b");
      expect((await t.app.inject({ method: "POST", url: `/projects/${b}/jobs`, payload: { type: "generate_outline", force: true } })).statusCode).toBe(202);
      const up = await t.app.inject({ method: "POST", url: `/projects/${b}/source`, ...multipart("deck.pdf", TINY_PDF, "application/pdf") });
      expect(up.statusCode).toBe(409);
      expect(up.json().error.message).toContain("產生大綱");
    } finally {
      await t.close();
    }
  });
});

describe("deleting a project", () => {
  it("removes its files too", async () => {
    const t = await createTestServer();
    try {
      const id = (await t.app.inject({ method: "POST", url: "/projects", payload: { name: "gone" } })).json().id as string;
      await t.app.inject({ method: "POST", url: `/projects/${id}/source`, ...multipart("deck.pdf", TINY_PDF, "application/pdf") });
      await t.ctx.runner.drain();
      const d = (await t.app.inject({ method: "GET", url: `/projects/${id}` })).json() as ProjectDetail;
      const key = d.sourceDocument!.storageKey;
      expect(await t.ctx.storage.stat(key)).not.toBeNull();
      expect((await t.app.inject({ method: "DELETE", url: `/projects/${id}` })).statusCode).toBe(204);
      expect(await t.ctx.storage.stat(key)).toBeNull();
    } finally {
      await t.close();
    }
  });
});

describe("readings vs. voices being made", () => {
  it("refuses a new outline or a reading change while voices are being made, and voices while an outline is planned", async () => {
    const t = await createTestServer();
    try {
      const mk = async (name: string) => (await t.app.inject({ method: "POST", url: "/projects", payload: { name } })).json().id as string;
      const a = await mk("voice-a");
      expect((await t.app.inject({ method: "POST", url: `/projects/${a}/jobs`, payload: { type: "synthesize_speech", force: false } })).statusCode).toBe(202);
      const outline = await t.app.inject({ method: "POST", url: `/projects/${a}/jobs`, payload: { type: "generate_outline", force: true } });
      expect(outline.statusCode).toBe(409);
      expect(outline.json().error.message).toContain("產生語音");
      const glossary = await t.app.inject({ method: "PUT", url: `/projects/${a}/outline/glossary`, payload: { glossary: [] } });
      expect(glossary.statusCode).toBe(409);
      expect(glossary.json().error.message).toContain("產生語音");

      const b = await mk("voice-b");
      expect((await t.app.inject({ method: "POST", url: `/projects/${b}/jobs`, payload: { type: "generate_outline", force: true } })).statusCode).toBe(202);
      const voice = await t.app.inject({ method: "POST", url: `/projects/${b}/jobs`, payload: { type: "synthesize_speech", force: false } });
      expect(voice.statusCode).toBe(409);
    } finally {
      await t.close();
    }
  });
});

describe("duplicate jobs", () => {
  it("refuses a second job of the same kind for the same pages while one is queued (double click, two tabs)", async () => {
    const t = await createTestServer();
    try {
      const id = (await t.app.inject({ method: "POST", url: "/projects", payload: { name: "dup" } })).json().id as string;
      const first = await t.app.inject({ method: "POST", url: `/projects/${id}/jobs`, payload: { type: "synthesize_speech", force: false } });
      expect(first.statusCode).toBe(202);
      const again = await t.app.inject({ method: "POST", url: `/projects/${id}/jobs`, payload: { type: "synthesize_speech", force: false } });
      expect(again.statusCode).toBe(409);
      expect(again.json().error.message).toContain("已經在進行中");
      // Writing the scripts of pages being voiced would leave the voices stale the moment they land.
      const other = await t.app.inject({ method: "POST", url: `/projects/${id}/jobs`, payload: { type: "generate_script", force: false } });
      expect(other.statusCode).toBe(409);
      expect(other.json().error.message).toContain("產生語音");
      // A presenter job also makes narration: it waits for the speech job too.
      const avatar = await t.app.inject({ method: "POST", url: `/projects/${id}/jobs`, payload: { type: "generate_avatar", force: false } });
      expect(avatar.statusCode).toBe(409);
      expect(avatar.json().error.message).toContain("產生語音");
    } finally {
      await t.close();
    }
  });
});

describe("settings patch", () => {
  it("replaces the presenter layout as a whole, so a preset after a drag drops the dragged position", async () => {
    const t = await createTestServer();
    try {
      const id = (await t.app.inject({ method: "POST", url: "/projects", payload: { name: "layout" } })).json().id as string;
      const patch = (layout: Record<string, unknown>) =>
        t.app.inject({ method: "PATCH", url: `/projects/${id}`, payload: { settings: { avatar: { layout } } } });
      await patch({ shape: "circle", anchor: "bottom-right", size: 0.35, margin: 0.03, visible: true, x: 0.2, y: 0.3 });
      const res = await patch({ shape: "rect", anchor: "top-left", size: 0.4, margin: 0.03, visible: true });
      const layout = res.json().settings.avatar.layout;
      expect(layout).toMatchObject({ shape: "rect", anchor: "top-left", size: 0.4 });
      expect(layout.x).toBeUndefined();
      expect(layout.y).toBeUndefined();
      // Other avatar settings still merge field by field.
      const other = await t.app.inject({ method: "PATCH", url: `/projects/${id}`, payload: { settings: { avatar: { enabled: false } } } });
      expect(other.json().settings.avatar.layout).toMatchObject({ anchor: "top-left" });
    } finally {
      await t.close();
    }
  });
});

describe("cors", () => {
  it("allows the browser preflight for PUT/PATCH/DELETE from the editor origin", async () => {
    const t = await createTestServer();
    try {
      for (const method of ["PUT", "PATCH", "DELETE"]) {
        const res = await t.app.inject({
          method: "OPTIONS",
          url: "/projects/x/scenes/y/script",
          headers: { origin: "http://localhost:5173", "access-control-request-method": method, "access-control-request-headers": "content-type" },
        });
        expect(res.statusCode).toBeLessThan(300);
        expect(res.headers["access-control-allow-methods"]).toContain(method);
        expect(res.headers["access-control-allow-origin"]).toBe("http://localhost:5173");
      }
    } finally {
      await t.close();
    }
  });
});

describe("project isolation", () => {
  it("parsing a document in one project never touches another project's slides, and a re-upload restores scripts", async () => {
    const t = await createTestServer();
    try {
      const mk = async (name: string) => (await t.app.inject({ method: "POST", url: "/projects", payload: { name } })).json().id as string;
      const upload = async (pid: string) => {
        const res = await t.app.inject({ method: "POST", url: `/projects/${pid}/source`, ...multipart("deck.pdf", TINY_PDF, "application/pdf") });
        expect(res.statusCode).toBe(200);
        await t.ctx.runner.drain();
      };
      const a = await mk("A");
      const b = await mk("B");
      await upload(a);
      let da = (await t.app.inject({ method: "GET", url: `/projects/${a}` })).json() as ProjectDetail;
      const slidesA = da.slides.length;
      expect(slidesA).toBeGreaterThan(0);
      const sceneA = da.scenes[0]!;
      await t.app.inject({ method: "PUT", url: `/projects/${a}/scenes/${sceneA.id}/script`, payload: { script: "A 專案第一頁的講稿" } });

      await upload(b);
      da = (await t.app.inject({ method: "GET", url: `/projects/${a}` })).json() as ProjectDetail;
      expect(da.slides.length).toBe(slidesA);
      expect(da.scripts[sceneA.id]?.script).toBe("A 專案第一頁的講稿");

      // Re-uploading the same deck keeps the scene (matched by content hash) and its script.
      await upload(a);
      da = (await t.app.inject({ method: "GET", url: `/projects/${a}` })).json() as ProjectDetail;
      expect(da.slides.length).toBe(slidesA);
      expect(Object.values(da.scripts).some((s) => s.script === "A 專案第一頁的講稿")).toBe(true);

      // The outline follows the pages to their new slide ids (else 大綱 shows 「?」 and time shares fall back).
      const before = da.slides[0]!.id;
      await t.ctx.db.insert(outlineRevisions).values({
        id: randomUUID(), projectId: a, version: 1, sections: [{ title: "一", slideIds: [before] }] as never, timeAllocation: { [before]: 42 }, inputHash: "x",
      });
      await upload(a);
      da = (await t.app.inject({ method: "GET", url: `/projects/${a}` })).json() as ProjectDetail;
      const after = da.slides[0]!.id;
      expect(after).not.toBe(before);
      const [o] = await t.ctx.db.select().from(outlineRevisions).where(eq(outlineRevisions.projectId, a));
      expect(o!.sections[0]!.slideIds).toEqual([after]);
      expect(o!.timeAllocation).toEqual({ [after]: 42 });
    } finally {
      await t.close();
    }
  });
});

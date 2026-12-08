/**
 * Paid-work safety: workers stop on the first failure, avatar polling rides out network blips and
 * resumes an earlier job's task, job checks are atomic per project, page jobs re-read the current
 * page before paying, translation pairs are fixed at creation, hand-written narration survives a
 * glossary change, and storage writes are atomic. Fake seams and providers only.
 */
import { randomUUID } from "node:crypto";
import { readdir } from "node:fs/promises";
import { dirname } from "node:path";
import { Readable } from "node:stream";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { AvatarProvider, AvatarTaskStatus, Job, Project, ProjectDetail } from "@lvs/shared";
import { HttpError } from "@lvs/providers";
import { jobs, outlineRevisions, projects, scenes } from "../src/db/schema.js";
import type { JobContext } from "../src/jobs/context.js";
import type { GenerationSeams } from "../src/jobs/handlers/generation.js";
import { runUntilFirstFailure, unimplementedSeams } from "../src/jobs/handlers/generation.js";
import { outlineInputHash } from "../src/jobs/hashes.js";
import { JobRunner } from "../src/jobs/runner.js";
import { adoptEarlierAvatarTask, downloadWithRetry, pollAvatar, positiveOr } from "../src/services/generation.js";
import { createScriptRevision } from "../src/services/scripts.js";
import { withProjectLock } from "../src/util/projectLock.js";
import { createTestServer, FakeParserRunner, multipart, TINY_PDF, type TestServer } from "./helpers.js";

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

describe("runUntilFirstFailure", () => {
  it("stops every worker from taking more after one fails, and waits for the calls under way", async () => {
    const started: number[] = [];
    let inFlightDone = false;
    const err = new Error("boom");
    const run = runUntilFirstFailure([0, 1, 2, 3, 4, 5, 6, 7], 3, new AbortController().signal, async (i) => {
      started.push(i);
      if (i === 1) {
        await tick(5);
        throw err;
      }
      if (i === 0) {
        await tick(30);
        inFlightDone = true;
        return;
      }
      await tick(10);
    });
    await expect(run).rejects.toBe(err);
    // Page 0 was under way when page 1 failed: it finished before the error was rethrown.
    expect(inFlightDone).toBe(true);
    // Only pages already taken ran (0,1,2 at once, then at most the one taken before the failure).
    expect(started.length).toBeLessThanOrEqual(4);
  });
});

function fakeCtx(overrides: Partial<JobContext> = {}): JobContext {
  return {
    job: { id: "j", projectId: "p" } as JobContext["job"],
    db: undefined as never,
    storage: undefined as never,
    config: undefined as never,
    parserRunner: undefined as never,
    signal: new AbortController().signal,
    emit: async () => {},
    setProviderTaskId: async () => {},
    critical: (fn) => fn(),
    publish: () => {},
    log: { info: () => {}, warn: () => {}, error: () => {} },
    ...overrides,
  };
}

function fakeAvatar(getTask: (id: string) => Promise<AvatarTaskStatus>): AvatarProvider & { cancelled: string[] } {
  const cancelled: string[] = [];
  return {
    id: "heygen",
    cancelled,
    getTask,
    cancelTask: async (id: string) => void cancelled.push(id),
  } as unknown as AvatarProvider & { cancelled: string[] };
}

describe("avatar polling", () => {
  it("rides through a network outage while the task keeps rendering", async () => {
    let calls = 0;
    const provider = fakeAvatar(async (id) => {
      calls++;
      if (calls <= 4) throw new Error("request to https://api.heygen.com/v3/videos/x failed after 4 attempts: fetch failed");
      if (calls === 5) throw new HttpError(503, "https://api.heygen.com/v3/videos/x", "unavailable");
      return { taskId: id, status: "succeeded", resultUrl: "https://cdn.test/clip.mp4", durationSec: 3 };
    });
    const st = await pollAvatar(provider, "t1", fakeCtx(), 1, 0, { deadlineMs: 60_000, maxErrorBackoffMs: 2 });
    expect(st.status).toBe("succeeded");
    expect(calls).toBe(6);
  });

  it("does not ride through an answer that says the task is gone", async () => {
    const provider = fakeAvatar(async () => {
      throw new HttpError(404, "https://api.heygen.com/v3/videos/x", "not found");
    });
    await expect(pollAvatar(provider, "t1", fakeCtx(), 1, 0, { deadlineMs: 60_000 })).rejects.toThrow(/404/);
  });

  it("gives up at the deadline with a retryable error (the retry resumes the same task)", async () => {
    let now = 0;
    const provider = fakeAvatar(async (id) => {
      now += 1000;
      return { taskId: id, status: "processing", progress: 0.5 };
    });
    const err = await pollAvatar(provider, "t1", fakeCtx(), 1, 2, { deadlineMs: 5000, now: () => now }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("Error"); // not NonRetryableJobError
    expect(err.message).toMatch(/第 3 頁/);
  });
});

describe("result download", () => {
  it("retries a dropped download and a gateway error, not an expired link", async () => {
    let calls = 0;
    const flaky = (async () => {
      calls++;
      if (calls === 1) throw new TypeError("fetch failed");
      if (calls === 2) return new Response("", { status: 502 });
      return new Response(new Uint8Array([1, 2, 3]));
    }) as unknown as typeof fetch;
    const buf = await downloadWithRetry("https://cdn.test/clip.mp4", undefined, { baseDelayMs: 0, fetchImpl: flaky });
    expect([...buf]).toEqual([1, 2, 3]);
    expect(calls).toBe(3);

    let gone = 0;
    const expired = (async () => {
      gone++;
      return new Response("", { status: 403 });
    }) as unknown as typeof fetch;
    await expect(downloadWithRetry("https://cdn.test/clip.mp4", undefined, { baseDelayMs: 0, fetchImpl: expired })).rejects.toThrow(/403/);
    expect(gone).toBe(1);
  });

  it("treats a provider duration of 0 or NaN as unknown", () => {
    expect(positiveOr(0, 4.2)).toBe(4.2);
    expect(positiveOr(Number.NaN, 4.2)).toBe(4.2);
    expect(positiveOr(undefined, 4.2)).toBe(4.2);
    expect(positiveOr(3, 4.2)).toBe(3);
  });
});

describe("withProjectLock", () => {
  it("runs one section per project at a time, others in parallel", async () => {
    const order: string[] = [];
    const section = (pid: string, name: string, ms: number) =>
      withProjectLock(pid, async () => {
        order.push(`${name}:in`);
        await tick(ms);
        order.push(`${name}:out`);
      });
    await Promise.all([section("a", "a1", 20), section("a", "a2", 1), section("b", "b1", 1)]);
    expect(order.indexOf("a1:out")).toBeLessThan(order.indexOf("a2:in"));
    expect(order.indexOf("b1:out")).toBeLessThan(order.indexOf("a1:out"));
  });
});

// ---------------------------------------------------------------- with a server --

const speechScripts: Array<{ sceneId: string; pronunciationText: string; voiceId: string }> = [];
let onSpeech: ((sceneId: string) => Promise<void>) | undefined;
const seams: GenerationSeams = {
  ...unimplementedSeams,
  async synthesizeSpeech({ ctx, scene, script, settings, inputHash }) {
    speechScripts.push({ sceneId: scene.id, pronunciationText: script.pronunciationText, voiceId: settings.voice.voiceId });
    await onSpeech?.(scene.id);
    await ctx.db.update(scenes).set({ durationSec: 5, audio: { status: "ready", assetId: randomUUID(), inputHash, jobId: ctx.job.id } }).where(eq(scenes.id, scene.id));
  },
  async translateScript({ script }) {
    const text = `EN:${script}`;
    return { script: text, pronunciationText: text, subtitleText: text, estimatedDurationSec: 2 };
  },
};

let t: TestServer;
let projectId: string;
const detail = async (pid = projectId) => (await t.app.inject({ method: "GET", url: `/projects/${pid}` })).json() as ProjectDetail;
const putScript = (sceneId: string, payload: Record<string, unknown>, pid = projectId) =>
  t.app.inject({ method: "PUT", url: `/projects/${pid}/scenes/${sceneId}/script`, payload });

beforeAll(async () => {
  t = await createTestServer({
    seams,
    parser: new FakeParserRunner([
      { pageNumber: 1, title: "A", plainText: "第一頁" },
      { pageNumber: 2, title: "B", plainText: "第二頁" },
      { pageNumber: 3, title: "C", plainText: "第三頁" },
    ]),
  });
  const res = await t.app.inject({
    method: "POST",
    url: "/projects",
    payload: { name: "rel", settings: { llmProviderId: "mock", voice: { providerId: "mock", voiceId: "mock-zh-f" } } },
  });
  projectId = res.json().id;
  await t.app.inject({ method: "POST", url: `/projects/${projectId}/source`, ...multipart("deck.pdf", TINY_PDF, "application/pdf") });
  await t.ctx.runner.drain();
  const d = await detail();
  for (const [i, sc] of d.scenes.entries()) await putScript(sc.id, { script: `第 ${i + 1} 頁的講稿。` });
});
afterAll(async () => {
  await t.cleanup();
});

describe("starting page jobs", () => {
  it("two requests at the same moment for the same pages: one starts, the other is refused", async () => {
    const post = () => t.app.inject({ method: "POST", url: `/projects/${projectId}/jobs`, payload: { type: "synthesize_speech", force: true } });
    const [a, b] = await Promise.all([post(), post()]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([202, 409]);
    await t.ctx.db.update(jobs).set({ status: "cancelled" }).where(eq(jobs.projectId, projectId));
  });

  it("refuses writing or translating scripts on pages being voiced, and voicing pages being written", async () => {
    const d = await detail();
    const one = [d.scenes[0]!.id];
    const speech = await t.app.inject({ method: "POST", url: `/projects/${projectId}/jobs`, payload: { type: "synthesize_speech", sceneIds: one, force: true } });
    expect(speech.statusCode).toBe(202);
    const script = await t.app.inject({ method: "POST", url: `/projects/${projectId}/jobs`, payload: { type: "generate_script", sceneIds: one, force: true } });
    expect(script.statusCode).toBe(409);
    // Other pages are free.
    const other = await t.app.inject({ method: "POST", url: `/projects/${projectId}/jobs`, payload: { type: "synthesize_speech", sceneIds: [d.scenes[2]!.id], force: true } });
    expect(other.statusCode).toBe(202);
    await t.ctx.db.update(jobs).set({ status: "cancelled" }).where(eq(jobs.projectId, projectId));
  });
});

describe("speech jobs use the page as it is now", () => {
  it("a script edited while the job runs is voiced from the new text", async () => {
    const d = await detail();
    speechScripts.length = 0;
    onSpeech = async (sceneId) => {
      if (sceneId !== d.scenes[0]!.id) return;
      // Page 2's script and the project's voice change while page 1 is being voiced.
      await putScript(d.scenes[1]!.id, { script: "改過的第二頁講稿。" });
      const [p] = await t.ctx.db.select().from(projects).where(eq(projects.id, projectId));
      await t.ctx.db.update(projects).set({ settings: { ...p!.settings, voice: { ...p!.settings.voice, voiceId: "mock-zh-m" } } }).where(eq(projects.id, projectId));
    };
    const res = await t.app.inject({ method: "POST", url: `/projects/${projectId}/jobs`, payload: { type: "synthesize_speech", force: true } });
    expect(res.statusCode).toBe(202);
    await t.ctx.runner.drain();
    onSpeech = undefined;
    const [row] = await t.ctx.db.select().from(jobs).where(eq(jobs.id, (res.json() as { job: Job }).job.id));
    expect(row!.error ?? "").toBe("");
    const page2 = speechScripts.find((c) => c.sceneId === d.scenes[1]!.id)!;
    expect(page2.pronunciationText).toContain("改過的第二頁講稿");
    expect(page2.voiceId).toBe("mock-zh-m");
  });
});

describe("avatar task resume across jobs", () => {
  it("a new job takes over the task of a failed job for the same page and inputs, once", async () => {
    const sceneId = randomUUID();
    const hash = "a".repeat(64);
    const prefix = `${sceneId}:${hash.slice(0, 16)}:`;
    const failedId = randomUUID();
    await t.ctx.db.insert(jobs).values({
      id: failedId,
      projectId,
      type: "generate_avatar",
      status: "failed",
      payload: { type: "generate_avatar", force: false },
      providerTaskId: `${prefix}heygen-task-1`,
      finishedAt: new Date(),
    });
    const newId = randomUUID();
    await t.ctx.db.insert(jobs).values({ id: newId, projectId, type: "generate_avatar", status: "running", payload: { type: "generate_avatar", force: false } });
    const provider = fakeAvatar(async (id) => ({ taskId: id, status: "processing", progress: 0.4 }));
    const ctx = fakeCtx({ db: t.ctx.db, job: { id: newId, projectId } as JobContext["job"] });
    expect(await adoptEarlierAvatarTask(ctx, provider, prefix)).toBe("heygen-task-1");
    const [oldRow] = await t.ctx.db.select().from(jobs).where(eq(jobs.id, failedId));
    const [newRow] = await t.ctx.db.select().from(jobs).where(eq(jobs.id, newId));
    expect(oldRow!.providerTaskId).toBeNull();
    expect(newRow!.providerTaskId).toBe(`${prefix}heygen-task-1`);
    // Already taken: a third job does not get it again.
    expect(await adoptEarlierAvatarTask(fakeCtx({ db: t.ctx.db, job: { id: randomUUID(), projectId } as JobContext["job"] }), provider, prefix)).toBeUndefined();
    // Another page's or other inputs' task is never taken.
    expect(await adoptEarlierAvatarTask(ctx, provider, `${sceneId}:${"b".repeat(16)}:`)).toBeUndefined();
    await t.ctx.db.delete(jobs).where(eq(jobs.projectId, projectId));
  });

  it("leaves a task the provider reports failed or cancelled", async () => {
    const prefix = `${randomUUID()}:${"c".repeat(16)}:`;
    await t.ctx.db.insert(jobs).values({
      id: randomUUID(),
      projectId,
      type: "generate_avatar",
      status: "cancelled",
      payload: { type: "generate_avatar", force: false },
      providerTaskId: `${prefix}t-dead`,
      finishedAt: new Date(),
    });
    const provider = fakeAvatar(async (id) => ({ taskId: id, status: "cancelled" }));
    expect(await adoptEarlierAvatarTask(fakeCtx({ db: t.ctx.db, job: { id: randomUUID(), projectId } as JobContext["job"] }), provider, prefix)).toBeUndefined();
    await t.ctx.db.delete(jobs).where(eq(jobs.projectId, projectId));
  });

  it("stopping a job that waits to retry cancels the provider task it holds", async () => {
    const seen: string[] = [];
    const runner = new JobRunner({
      db: t.ctx.db,
      storage: t.ctx.storage,
      bus: t.ctx.bus,
      config: t.ctx.config,
      parserRunner: t.parser,
      handlers: {},
      cancelProviderTask: async (row) => void seen.push(row.providerTaskId ?? ""),
    });
    const id = randomUUID();
    await t.ctx.db.insert(jobs).values({
      id,
      projectId,
      type: "generate_avatar",
      status: "queued",
      payload: { type: "generate_avatar", force: false },
      providerTaskId: "s:h:task-9",
      runAfter: new Date(Date.now() + 60_000),
    });
    const job = await runner.cancel(id);
    expect(job?.status).toBe("cancelled");
    expect(seen).toEqual(["s:h:task-9"]);
    await t.ctx.db.delete(jobs).where(eq(jobs.projectId, projectId));
  });
});

describe("translation pairs", () => {
  it("are fixed when the copy is made: a reorder before the job runs does not swap scripts", async () => {
    const src = await detail();
    const res = await t.app.inject({ method: "POST", url: `/projects/${projectId}/translations`, payload: { language: "en" } });
    expect(res.statusCode).toBe(201);
    const { project, job } = res.json() as { project: Project; job: Job };
    expect((job.payload as { scenePairs?: unknown[] }).scenePairs).toHaveLength(3);
    // Pages 1 and 2 of the copy swap places before the job runs.
    const en = await detail(project.id);
    const [a, b] = [en.scenes[0]!, en.scenes[1]!];
    await t.ctx.db.update(scenes).set({ index: 1 }).where(eq(scenes.id, a.id));
    await t.ctx.db.update(scenes).set({ index: 0 }).where(eq(scenes.id, b.id));
    await t.ctx.runner.drain();
    const after = await detail(project.id);
    const srcScript = (i: number) => src.scripts[src.scenes[i]!.id]!.script.trim();
    expect(after.scripts[a.id]?.script).toBe(`EN:${srcScript(0)}`);
    expect(after.scripts[b.id]?.script).toBe(`EN:${srcScript(1)}`);
  });
});

describe("glossary changes", () => {
  it("keep narration text the lecturer wrote by hand, and re-derive the rest", async () => {
    const d = await detail();
    const slides = d.scenes.map((sc) => d.slides.find((s) => s.id === sc.slideId)!);
    await t.ctx.db.delete(outlineRevisions).where(eq(outlineRevisions.projectId, projectId));
    await t.ctx.db.insert(outlineRevisions).values({
      id: randomUUID(),
      projectId,
      version: 1,
      objectives: [],
      summary: "",
      sections: [],
      glossary: [{ term: "VO2max", reading: "最大攝氧量" }],
      timeAllocation: {},
      inputHash: outlineInputHash(slides, d.project.settings),
    });
    const [p1, p2] = [d.scenes[0]!.id, d.scenes[1]!.id];
    await putScript(p1, { script: "今天談 VO2max。" });
    // Page 2: the narration was corrected by hand.
    await putScript(p2, { script: "再談 VO2max。", pronunciationText: "再談 V O 二 max，也就是攝氧能力。" });
    const res = await t.app.inject({ method: "PUT", url: `/projects/${projectId}/outline/glossary`, payload: { glossary: [{ term: "VO2max", reading: "最大攝氧" }] } });
    expect(res.statusCode).toBe(200);
    const after = await detail();
    expect(after.scripts[p1]!.pronunciationText).toContain("最大攝氧");
    expect(after.scripts[p1]!.pronunciationText).not.toContain("最大攝氧量");
    expect(after.scripts[p2]!.pronunciationText).toBe("再談 V O 二 max，也就是攝氧能力。");
  });
});

describe("storage", () => {
  it("a write that fails part-way leaves nothing under the key", async () => {
    const key = `projects/${projectId}/tmp/partial.bin`;
    const broken = new Readable({
      read() {
        this.push(Buffer.from("half"));
        this.destroy(new Error("connection lost"));
      },
    });
    await expect(t.ctx.storage.put(key, broken, "application/octet-stream")).rejects.toThrow(/connection lost/);
    expect(await t.ctx.storage.stat(key)).toBeNull();
    const dir = dirname(t.ctx.storage.localPath!(key));
    expect((await readdir(dir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    await t.ctx.storage.put(key, Buffer.from("whole"), "application/octet-stream");
    expect(await t.ctx.storage.stat(key)).toEqual({ sizeBytes: 5 });
  });
});

/**
 * Real implementations of the generation seams: @lvs/pipeline for prompts/texts/subtitles,
 * @lvs/providers for LLM / TTS / avatar calls, @lvs/render for the final MP4.
 * Each seam persists its own result (asset rows, scene state, usage) and publishes events.
 */
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { and, desc, eq, gte, inArray, like, ne } from "drizzle-orm";
import { applyGlossaryChange, mergeGlossary } from "./glossary.js";
import { getProjectDetail } from "./projects.js";
import type {
  Asset,
  AvatarProvider,
  OutlineRevision,
  ProjectSettings,
  RenderScene,
  RenderSpec,
  Scene,
  ScriptRevision,
  Slide,
  SubtitleCue,
  Track,
} from "@lvs/shared";
import { fittedSlideScale } from "@lvs/shared";
import { detectPauses } from "./audio.js";
import {
  avatarEngine,
  buildCues,
  cuesToSrt,
  rechunkCues,
  generateOutline as pipelineOutline,
  generateSceneScript,
  translateSceneScript,
  type PipelineSlide,
} from "@lvs/pipeline";
import { render } from "@lvs/render";
import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import { toAsset, toOutline, toScene } from "../db/mappers.js";
import { assets, jobs, outlineRevisions, projects, scenes, scriptRevisions, slides as slidesTable, timelineRevisions, type SceneRow } from "../db/schema.js";
import { NonRetryableJobError, providerErrorMessage } from "../errors.js";
import type { JobContext } from "../jobs/context.js";
import { abortedByShutdown, throwIfAborted } from "../jobs/context.js";
import { AVATAR_NOT_SELECTED, type GenerationSeams } from "../jobs/handlers/generation.js";
import { scriptInputHash, subtitleBuiltWidth, subtitleInputHash } from "../jobs/hashes.js";
import { ProviderNotConfiguredError, providerLabel, type ProviderService } from "./providers.js";
import { createScriptRevision } from "./scripts.js";
import { recordUsage, type UsageLine } from "./usage.js";
import type { StorageService } from "../storage/types.js";

export interface GenerationDeps {
  providers: ProviderService;
  config: Config;
}

function scaleSubtitleStyle<T extends { fontSizePx: number; marginPx: number; outlineWidthPx?: number }>(style: T, factor: number): T {
  if (factor === 1) return style;
  return {
    ...style,
    fontSizePx: Math.max(10, Math.round(style.fontSizePx * factor)),
    marginPx: Math.max(0, Math.round(style.marginPx * factor)),
    ...(style.outlineWidthPx ? { outlineWidthPx: Math.max(1, Math.round(style.outlineWidthPx * factor)) } : {}),
  };
}

const PRESETS: Record<string, Record<ProjectSettings["aspectRatio"], { width: number; height: number }>> = {
  preview_540p: { "16:9": { width: 960, height: 540 }, "9:16": { width: 540, height: 960 }, "1:1": { width: 540, height: 540 } },
  hd_1080p: { "16:9": { width: 1920, height: 1080 }, "9:16": { width: 1080, height: 1920 }, "1:1": { width: 1080, height: 1080 } },
};

const AUDIO_EXT: Record<string, string> = { "audio/wav": "wav", "audio/x-wav": "wav", "audio/mpeg": "mp3", "audio/mp3": "mp3", "audio/ogg": "ogg" };

/** Providers whose avatar clips come on a green screen instead of an alpha channel. */
// The local worker composites its own person matte onto the same green (lvs_avatar/matting.py).
const CHROMA_KEY_BY_PROVIDER: Record<string, string> = { heygen: "#00FF00", local: "#00FF00" };

/**
 * Prefix a provider failure with a Chinese summary for the editor ("HeyGen 產生失敗：HTTP 401 …")
 * while keeping its retry semantics: non-retryable stays non-retryable, aborts pass through.
 */
async function labelled<P>(label: string, fn: () => Promise<P>): Promise<P> {
  try {
    return await fn();
  } catch (e) {
    const err = e as Error;
    if (err?.name === "AbortError" || err instanceof ProviderNotConfiguredError) throw e;
    const msg = providerErrorMessage(e);
    if (msg.startsWith(label)) throw e;
    // A paid request that may have reached the vendor (connection lost before the answer): the
    // job's own retry would buy it again, so this one stops and says why.
    if (err?.name === "RequestMaybeSentError") {
      throw Object.assign(new NonRetryableJobError(`${label}：${MAYBE_SENT_MESSAGE}`), { cause: e });
    }
    const wrapped = err instanceof NonRetryableJobError ? new NonRetryableJobError(`${label}：${msg}`) : new Error(`${label}：${msg}`);
    throw Object.assign(wrapped, { cause: e });
  }
}

export const MAYBE_SENT_MESSAGE = "連線在等待回應時中斷，無法確定服務商是否已收到並計費，為避免重複付費沒有自動重試。請稍後確認網路後再按一次產生";

/** Hold time for a muted scene with no narration. */
const MUTED_SCENE_SEC = 3;

export function createGenerationSeams(deps: GenerationDeps): GenerationSeams {
  const { providers, config } = deps;

  async function ownerOf(ctx: JobContext): Promise<string> {
    const [p] = await ctx.db.select({ ownerId: projects.ownerId }).from(projects).where(eq(projects.id, ctx.job.projectId)).limit(1);
    if (!p) throw new NonRetryableJobError("找不到這個專案");
    return p.ownerId;
  }

  /** Missing keys are a configuration problem, not a transient failure. */
  async function withProvider<P>(fn: () => Promise<P>): Promise<P> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ProviderNotConfiguredError) throw new NonRetryableJobError(e.message);
      throw e;
    }
  }

  async function assetById(db: Db, id: string): Promise<Asset> {
    const [row] = await db.select().from(assets).where(eq(assets.id, id)).limit(1);
    if (!row) throw new NonRetryableJobError(`找不到素材檔案（${id}）`);
    return toAsset(row);
  }

  async function sceneRow(db: Db, id: string): Promise<SceneRow> {
    const [row] = await db.select().from(scenes).where(eq(scenes.id, id)).limit(1);
    if (!row) throw new NonRetryableJobError(`找不到頁面（${id}），可能已重新上傳簡報`);
    return row;
  }

  async function readAsset(storage: StorageService, asset: Asset): Promise<Buffer> {
    const { stream } = await storage.getStream(asset.storageKey);
    const chunks: Buffer[] = [];
    for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
    return Buffer.concat(chunks);
  }

  /** Local file for an asset: the storage path when the backend is local, else a copy in `dir`. */
  async function localFile(storage: StorageService, asset: Asset, dir: string): Promise<string> {
    if (storage.localPath) return storage.localPath(asset.storageKey);
    const out = join(dir, "inputs", asset.id + (asset.storageKey.match(/\.[a-z0-9]+$/i)?.[0] ?? ""));
    await mkdir(dirname(out), { recursive: true });
    await writeFile(out, await readAsset(storage, asset));
    return out;
  }

  async function toPipelineSlides(ctx: JobContext, slidesInOrder: Slide[], maxImages: number): Promise<PipelineSlide[]> {
    const imageIds = slidesInOrder.slice(0, maxImages).map((s) => s.imageAssetId).filter((id): id is string => !!id);
    const imageRows = imageIds.length ? await ctx.db.select().from(assets).where(inArray(assets.id, imageIds)) : [];
    const byId = new Map(imageRows.map((r) => [r.id, toAsset(r)]));
    const out: PipelineSlide[] = [];
    for (let i = 0; i < slidesInOrder.length; i++) {
      const s = slidesInOrder[i]!;
      const img = s.imageAssetId ? byId.get(s.imageAssetId) : undefined;
      out.push({
        id: s.id,
        index: i,
        content: s.content,
        ...(img ? { imagePng: new Uint8Array(await readAsset(ctx.storage, img)) } : {}),
      });
    }
    return out;
  }

  async function putAsset(
    ctx: JobContext,
    args: { kind: Asset["kind"]; key: string; data: Buffer | string; mimeType: string; inputHash?: string; durationSec?: number; width?: number; height?: number; providerId?: string; providerTaskId?: string },
  ): Promise<Asset> {
    const { storage, db, job } = ctx;
    const put = typeof args.data === "string" ? await storage.put(args.key, createReadStream(args.data), args.mimeType) : await storage.put(args.key, args.data, args.mimeType);
    const [row] = await db
      .insert(assets)
      .values({
        id: randomUUID(),
        projectId: job.projectId,
        kind: args.kind,
        storageKey: args.key,
        mimeType: args.mimeType,
        sizeBytes: put.sizeBytes,
        durationSec: args.durationSec ?? null,
        width: args.width ?? null,
        height: args.height ?? null,
        inputHash: args.inputHash ?? null,
        producedBy: { jobId: job.id, ...(args.providerId ? { providerId: args.providerId } : {}), ...(args.providerTaskId ? { providerTaskId: args.providerTaskId } : {}) },
      })
      .returning();
    const asset = toAsset(row!);
    ctx.publish({ kind: "asset", asset });
    return asset;
  }

  async function publishScene(ctx: JobContext, sceneId: string): Promise<Scene> {
    const scene = toScene(await sceneRow(ctx.db, sceneId));
    ctx.publish({ kind: "scene", scene });
    return scene;
  }

  async function usage(ctx: JobContext, providerId: string, deltas: UsageLine[]) {
    await recordUsage(ctx.db, { projectId: ctx.job.projectId, jobId: ctx.job.id, providerId, usage: deltas });
  }

  return {
    async generateOutline({ ctx, slidesInOrder, settings, inputHash }) {
      const ownerId = await ownerOf(ctx);
      const llm = await withProvider(() => providers.llm(ownerId, settings.llmProviderId));
      const slides = await toPipelineSlides(ctx, slidesInOrder, config.OUTLINE_MAX_IMAGES);
      throwIfAborted(ctx.signal);
      ctx.log.info("calling LLM for the outline", { provider: llm.id, model: llm.defaultModel, slides: slides.length, images: Math.min(slides.length, config.OUTLINE_MAX_IMAGES) });
      const { outline, usage: used } = await labelled(`${providerLabel(llm.id)} 大綱產生失敗`, () =>
        pipelineOutline({ llm, slides, settings, maxImages: config.OUTLINE_MAX_IMAGES, attachImages: config.OUTLINE_MAX_IMAGES > 0 }),
      );
      ctx.log.info("outline received", { sections: outline.sections.length, glossary: outline.glossary.length });
      await usage(ctx, llm.id, used);
      // The deck was replaced while the outline was being planned: its slide ids are gone, and an
      // outline stored now would point at nothing (「?」 in 大綱, no sections or time shares).
      const ids = slidesInOrder.map((s) => s.id);
      const still = ids.length ? await ctx.db.select({ id: slidesTable.id }).from(slidesTable).where(inArray(slidesTable.id, ids)) : [];
      if (still.length !== ids.length) throw new Error("簡報在規劃大綱時被替換了，將以新的簡報重新規劃");
      const [latest] = await ctx.db
        .select({ version: outlineRevisions.version, glossary: outlineRevisions.glossary, removedTerms: outlineRevisions.removedTerms })
        .from(outlineRevisions)
        .where(eq(outlineRevisions.projectId, ctx.job.projectId))
        .orderBy(desc(outlineRevisions.version))
        .limit(1);
      // The readings the lecturer corrected survive a new plan (and pages whose narration doesn't
      // change keep their voice and presenter: re-stamped below).
      // Terms the lecturer deleted stay out (recorded when the glossary was saved).
      const removedTerms = latest?.removedTerms ?? [];
      const glossary = latest ? mergeGlossary(latest.glossary, outline.glossary, new Set(removedTerms)) : outline.glossary;
      // Read before the new outline is stored: statuses are judged against the glossary in use, so
      // read afterwards every page would already look 需更新 and nothing would be carried over.
      const before = latest ? await getProjectDetail(ctx.db, ownerId, ctx.job.projectId) : undefined;
      const [row] = await ctx.db
        .insert(outlineRevisions)
        .values({
          id: randomUUID(),
          projectId: ctx.job.projectId,
          version: (latest?.version ?? 0) + 1,
          objectives: outline.objectives,
          summary: outline.summary,
          sections: outline.sections,
          glossary,
          timeAllocation: outline.timeAllocation,
          removedTerms,
          inputHash,
        })
        .returning();
      if (latest && before) await applyGlossaryChange({ db: ctx.db, publish: ctx.publish }, before, latest.glossary, glossary, row!.id);
      await ctx.emit(1, "大綱完成");
      return toOutline(row!);
    },

    async generateScript({ ctx, scene, slide, prev, next, outline, settings, previousScript, instruction, currentScript }) {
      if (!outline) throw new NonRetryableJobError("還沒有全篇大綱，請先產生大綱");
      const ownerId = await ownerOf(ctx);
      const llm = await withProvider(() => providers.llm(ownerId, settings.llmProviderId));
      const mk = async (s: Slide | undefined, index: number, withImage: boolean): Promise<PipelineSlide | undefined> => {
        if (!s) return undefined;
        const img = withImage && s.imageAssetId ? await assetById(ctx.db, s.imageAssetId) : undefined;
        return { id: s.id, index, content: s.content, ...(img ? { imagePng: new Uint8Array(await readAsset(ctx.storage, img)) } : {}) };
      };
      const allocated = outline.timeAllocation[slide.id] ?? 30;
      const thisSlide = (await mk(slide, scene.index, config.SCRIPT_ATTACH_IMAGE))!;
      const prevSlide = await mk(prev, scene.index - 1, false);
      const nextSlide = await mk(next, scene.index + 1, false);
      const result = await labelled(`第 ${scene.index + 1} 頁講稿產生失敗（${providerLabel(llm.id)}）`, () => generateSceneScript({
        llm,
        slide: thisSlide,
        prevSlide,
        nextSlide,
        outline,
        settings,
        allocatedSec: allocated,
        previousScripts: previousScript ? [previousScript] : [],
        attachImage: config.SCRIPT_ATTACH_IMAGE,
        instruction,
        currentScript,
      }));
      await usage(ctx, llm.id, result.usage);
      throwIfAborted(ctx.signal);
      const { revision } = await createScriptRevision(ctx.db, {
        scene: await sceneRow(ctx.db, scene.id),
        script: result.script,
        pronunciationText: result.pronunciationText,
        subtitleText: result.subtitleText,
        source: "ai",
        language: settings.language,
        outlineRevisionId: outline.id,
        inputHash: scriptInputHash({ slide, prev, next, outlineInputHash: outline.inputHash, settings }),
        jobId: ctx.job.id,
        glossary: outline.glossary,
        estimatedDurationSec: result.estimatedDurationSec,
      });
      await publishScene(ctx, scene.id);
      return revision;
    },

    async translateScript({ ctx, settings, from, to, script, previousScript, nextScript, glossary, title, pageNumber, pageCount }) {
      const ownerId = await ownerOf(ctx);
      const llm = await withProvider(() => providers.llm(ownerId, settings.llmProviderId));
      const result = await labelled(`第 ${pageNumber} 頁翻譯失敗（${providerLabel(llm.id)}）`, () =>
        translateSceneScript({ llm, script, from, to, previousScript, nextScript, glossary, title, pageNumber, pageCount }),
      );
      await usage(ctx, llm.id, result.usage);
      return result;
    },

    async synthesizeSpeech({ ctx, scene, script, settings, inputHash, outline, progress }) {
      const report = progress ?? (async () => {});
      const ownerId = await ownerOf(ctx);
      const tts = await withProvider(() => providers.tts(ownerId, settings.voice.providerId));
      await report(0.1, "呼叫語音服務");
      const glossary = outline?.glossary ?? [];
      const res = await labelled(`${providerLabel(tts.id)} 語音產生失敗`, () => tts.synthesize({
        text: script.pronunciationText,
        voiceId: settings.voice.voiceId,
        language: settings.language,
        speed: settings.voice.speed,
        sentencePauseSec: settings.voice.sentencePauseSec,
        pronunciation: glossary,
      }));
      await usage(ctx, tts.id, res.usage);
      await report(0.7, "儲存語音");
      throwIfAborted(ctx.signal);
      const { audio, mimeType, durationSec, timestamps } = res.data;
      const ext = AUDIO_EXT[mimeType] ?? "bin";
      const base = `projects/${ctx.job.projectId}/scenes/${scene.id}`;
      const audioAsset = await putAsset(ctx, {
        kind: "audio",
        key: `${base}/audio-${inputHash.slice(0, 12)}.${ext}`,
        data: Buffer.from(audio),
        mimeType,
        inputHash,
        durationSec,
        providerId: tts.id,
      });

      // Without provider timestamps, snap cue boundaries to the pauses the TTS put at sentence ends.
      const audioLocal = ctx.storage.localPath?.(audioAsset.storageKey);
      const pauses = !timestamps?.length && audioLocal ? await detectPauses(audioLocal, { ffmpegBin: config.FFMPEG_BIN, signal: ctx.signal }) : [];
      await report(0.85, "對齊字幕");
      const cues = buildCues({
        subtitleText: script.subtitleText,
        timestamps,
        pauses,
        durationSec,
        maxCharsPerLine: settings.subtitles.style.maxCharsPerLine,
        language: settings.language,
      });
      const subHash = subtitleInputHash({ audioInputHash: inputHash, subtitleText: script.subtitleText, settings });
      const srtAsset = await putAsset(ctx, {
        kind: "subtitle",
        key: `${base}/subtitle-${subHash.slice(0, 12)}.srt`,
        data: Buffer.from(cuesToSrt(cues), "utf8"),
        mimeType: "application/x-subrip",
        inputHash: subHash,
        durationSec,
      });

      const row = await sceneRow(ctx.db, scene.id);
      const prevAvatar = row.avatar;
      await ctx.db
        .update(scenes)
        .set({
          durationSec,
          audio: { status: "ready", assetId: audioAsset.id, inputHash, jobId: ctx.job.id },
          subtitle: { status: "ready", assetId: srtAsset.id, inputHash: subHash, jobId: ctx.job.id, cues },
          // New audio invalidates any avatar clip driven by the old audio.
          avatar: prevAvatar.status === "missing" ? prevAvatar : { ...prevAvatar, status: "stale" },
        })
        .where(eq(scenes.id, scene.id));
      await publishScene(ctx, scene.id);
    },

    async generateAvatar({ ctx, scene, audioAssetId, settings, inputHash }) {
      const providerId = settings.avatar.providerId;
      const avatarId = settings.avatar.avatarId;
      if (!providerId || !avatarId) throw new NonRetryableJobError(AVATAR_NOT_SELECTED);

      const ownerId = await ownerOf(ctx);
      const provider = await withProvider(() => providers.avatar(ownerId, providerId));
      const audioAsset = await assetById(ctx.db, audioAssetId);

      // Reuse the provider task a crashed attempt already created for this scene (no double billing).
      // The task is tied to this page's inputs: a clip made from older audio or another presenter
      // (script edited while the server was down) is never reused.
      const prefix = `${scene.id}:${inputHash.slice(0, 16)}:`;
      let taskId: string | undefined;
      const saved = ctx.job.providerTaskId;
      if (saved?.startsWith(prefix)) taskId = saved.slice(prefix.length);
      else if (saved?.startsWith(`${scene.id}:`)) {
        const rest = saved.slice(scene.id.length + 1);
        // Saved before tasks carried their inputs (no second colon): resumed as before.
        if (!rest.includes(":")) taskId = rest;
        else {
          await provider.cancelTask(rest.slice(rest.indexOf(":") + 1)).catch(() => undefined);
          await ctx.setProviderTaskId(null);
        }
      }
      // A previous job for this page and these inputs failed or was stopped while its task was
      // still rendering (network gone while polling): pick that task up instead of buying another.
      if (!taskId) taskId = await adoptEarlierAvatarTask(ctx, provider, prefix);
      if (!taskId) {
        const { url } = ctx.storage.signUrl(audioAsset.id, config.AVATAR_AUDIO_URL_TTL_SEC);
        // Hand the provider the bytes as well as a URL: HeyGen uploads them as an asset, which
        // also works when the API runs on localhost where no vendor could fetch the URL.
        const audioBytes = await streamToBuffer((await ctx.storage.getStream(audioAsset.storageKey)).stream);
        // Stopped or shutting down already: don't start paid work.
        throwIfAborted(ctx.signal);
        // Creating the task and storing its id is one step a shutdown waits for: cut off in between,
        // the clip would be paid for and then bought again after the restart.
        taskId = await ctx.critical(async () => {
          const created = await labelled(`${providerLabel(provider.id)} 產生失敗`, () => provider.createTask({
          avatarId,
          aspectRatio: settings.aspectRatio,
          audio: { data: audioBytes, mimeType: audioAsset.mimeType, fileName: `scene-${scene.index + 1}.${AUDIO_EXT[audioAsset.mimeType] ?? "bin"}` },
          audioUrl: url,
          clientReference: ctx.job.id,
          // Video twins → Avatar III (motion from the recording, a third of Avatar IV's price).
          ...(avatarEngine(settings.avatar) ? { engine: avatarEngine(settings.avatar) } : {}),
          }));
          await ctx.setProviderTaskId(prefix + created.taskId);
          return created.taskId;
        });
      }

      const label = `${providerLabel(provider.id)} 產生失敗`;
      const polledTaskId = taskId;
      const status = await labelled(label, () =>
        pollAvatar(provider, polledTaskId, ctx, config.AVATAR_POLL_INTERVAL_MS, scene.index, { deadlineMs: config.AVATAR_POLL_DEADLINE_MS }),
      );
      const resultUrl = status.resultUrl;
      if (!resultUrl) throw new Error(`${label}：第 ${scene.index + 1} 頁的人像影片沒有回傳下載網址（task ${taskId}）`);
      const clip = await labelled(`下載第 ${scene.index + 1} 頁人像影片失敗`, () => downloadWithRetry(resultUrl, ctx.signal));
      const durationSec = positiveOr(status.durationSec, audioAsset.durationSec ?? 0);
      await usage(ctx, provider.id, [{ unit: "avatar_seconds", quantity: durationSec }]);
      const asset = await putAsset(ctx, {
        kind: "avatar_video",
        key: `projects/${ctx.job.projectId}/scenes/${scene.id}/avatar-${inputHash.slice(0, 12)}.mp4`,
        data: clip,
        mimeType: "video/mp4",
        inputHash,
        durationSec,
        providerId: provider.id,
        providerTaskId: taskId,
      });
      await ctx.db
        .update(scenes)
        .set({ avatar: { status: "ready", assetId: asset.id, inputHash, jobId: ctx.job.id } })
        .where(eq(scenes.id, scene.id));
      // The clip is stored: no provider task left to resume (crash recovery may give up again).
      await ctx.setProviderTaskId(null);
      await publishScene(ctx, scene.id);
    },

    async renderVideo({ ctx, scenesInOrder, settings, inputHash, preset, burnSubtitles }) {
      const size = PRESETS[preset]?.[settings.aspectRatio];
      if (!size) throw new NonRetryableJobError(`不支援的影片規格：${preset}`);
      const workDir = resolve(config.RENDER_WORK_DIR, ctx.job.projectId, ctx.job.id);
      const cacheDir = resolve(config.RENDER_WORK_DIR, ctx.job.projectId, "cache");
      await mkdir(workDir, { recursive: true });
      // The job's own working copy goes however the job ends (failed, stopped, shut down): a
      // retry starts a new folder. The per-project scene cache next to it is kept.
      try {
      const assetIds = new Set<string>();
      for (const s of scenesInOrder) for (const id of [s.audio.assetId, s.avatar.assetId]) if (id) assetIds.add(id);
      const slideRows = await ctx.db.select().from(scenes).where(inArray(scenes.id, scenesInOrder.map((s) => s.id)));
      const slideIdByScene = new Map(slideRows.map((r) => [r.id, r.slideId]));
      // Subtitle text per scene: to tell which line width its stored cues were built for.
      const revIds = slideRows.map((r) => r.scriptRevisionId).filter((id): id is string => !!id);
      const revRows = revIds.length ? await ctx.db.select().from(scriptRevisions).where(inArray(scriptRevisions.id, revIds)) : [];
      const subtitleTextByRev = new Map(revRows.map((r) => [r.id, r.subtitleText]));
      const subtitleTextByScene = new Map(slideRows.map((r) => [r.id, r.scriptRevisionId ? (subtitleTextByRev.get(r.scriptRevisionId) ?? "") : ""]));
      const { slides } = await import("../db/schema.js");
      const slideRowsAll = await ctx.db.select().from(slides).where(inArray(slides.id, [...slideIdByScene.values()]));
      for (const s of slideRowsAll) if (s.imageAssetId) assetIds.add(s.imageAssetId);
      const assetRows = assetIds.size ? await ctx.db.select().from(assets).where(inArray(assets.id, [...assetIds])) : [];
      const assetMap = new Map(assetRows.map((r) => [r.id, toAsset(r)]));
      const imageBySlide = new Map(slideRowsAll.map((s) => [s.id, s.imageAssetId]));
      const frameRatio = size.width / size.height;

      const renderScenes: RenderScene[] = [];
      for (let i = 0; i < scenesInOrder.length; i++) {
        const s = scenesInOrder[i]!;
        const imageId = imageBySlide.get(slideIdByScene.get(s.id) ?? "");
        const image = imageId ? assetMap.get(imageId) : undefined;
        if (!image) throw new NonRetryableJobError(`第 ${s.index + 1} 頁沒有投影片圖片，請重新上傳簡報`);
        const audio = !s.muted && s.audio.assetId ? assetMap.get(s.audio.assetId) : undefined;
        // A provider that reported 0 (or nothing usable) is treated as unknown, not as a 0 s page.
        const narration = s.muted ? MUTED_SCENE_SEC : positiveOr(audio?.durationSec, positiveOr(s.durationSec, 0));
        const durationSec = Math.max(0.5, narration + s.tailPauseSec);
        // 「只在指定頁面」: a page that is not chosen is the slide alone, at full size (a clip it still
        // has from before is left out).
        const presenterHere = settings.avatar.pages !== "chosen" || s.presenter;
        const avatarAsset =
          settings.avatar.enabled && presenterHere && !s.muted && s.avatar.status === "ready" && s.avatar.assetId ? assetMap.get(s.avatar.assetId) : undefined;
        const layout = presenterHere ? (s.avatarLayout ?? settings.avatar.layout) : { ...(s.avatarLayout ?? settings.avatar.layout), visible: false };
        const chroma = avatarAsset?.producedBy.providerId ? CHROMA_KEY_BY_PROVIDER[avatarAsset.producedBy.providerId] : undefined;
        // Cues built for another line width are re-wrapped (free; a width change alone needs no
        // new speech). At the width they were built for they are used as they are.
        const width = settings.subtitles.style.maxCharsPerLine;
        const built = subtitleBuiltWidth({ subtitleInputHash: s.subtitle.inputHash, audioInputHash: s.audio.inputHash, subtitleText: subtitleTextByScene.get(s.id) ?? "", settings });
        const stored = s.subtitle.cues ?? [];
        // Width unknown (text changed, or cues from an older recipe): re-wrap only if a line is too long.
        const tooLong = built === undefined && stored.some((c) => c.text.split("\n").some((l) => [...l].length > width));
        const cues: SubtitleCue[] = settings.subtitles.enabled && !s.muted ? ((built !== undefined && built !== width) || tooLong ? rechunkCues(stored, width) : stored) : [];
        renderScenes.push({
          sceneId: s.id,
          imagePath: await localFile(ctx.storage, image, workDir),
          ...(audio ? { audioPath: await localFile(ctx.storage, audio, workDir) } : {}),
          durationSec,
          ...(avatarAsset && layout.visible
            ? { avatar: { videoPath: await localFile(ctx.storage, avatarAsset, workDir), layout, hasAlpha: false, ...(chroma ? { chromaKey: chroma } : {}) } }
            : {}),
          subtitles: cues,
          // No clip on this page (not made yet, or muted) while the project shows a presenter:
          // keep the presenter pages' slide size and side so pages don't jump.
          ...(!avatarAsset && settings.avatar.enabled && settings.avatar.avatarId && layout.visible
            ? { slideFrame: { slideScale: fittedSlideScale(layout, frameRatio), slideAlign: layout.slideAlign } }
            : {}),
          transitionIn: i === 0 ? "none" : (s.transitionIn ?? settings.transition),
          transitionDurationSec: 0.4,
        });
      }

      const spec: RenderSpec = {
        schemaVersion: 1,
        width: size.width,
        height: size.height,
        fps: 30,
        scenes: renderScenes,
        // Style sizes are authored for 1080p; scale them to the preset so previews wrap the same way.
        subtitleStyle: scaleSubtitleStyle(settings.subtitles.style, size.height / 1080),
        burnSubtitles: burnSubtitles && settings.subtitles.enabled,
        backgroundColor: settings.backgroundColor ?? "#000000",
        outputs: { mp4Path: join(workDir, "output.mp4"), srtPath: join(workDir, "output.srt") },
      };
      await ctx.emit(0.1, "正在合成影片");
      const result = await render(spec, {
        workDir,
        cacheDir,
        ffmpegBin: config.FFMPEG_BIN,
        ffprobeBin: config.FFPROBE_BIN,
        signal: ctx.signal,
        // Best effort: a failed progress write must not become an unhandled rejection (fatal in main.ts).
        onProgress: (p: number, msg: string) => void ctx.emit(0.1 + p * 0.8, renderProgressMessage(msg, scenesInOrder)).catch(() => undefined),
      });
      await usage(ctx, "render", [{ unit: "render_seconds", quantity: result.renderSeconds }]);

      await ctx.emit(0.92, "儲存影片");
      const base = `projects/${ctx.job.projectId}/renders/${inputHash.slice(0, 12)}`;
      const video = await putAsset(ctx, {
        kind: "video",
        key: `${base}.mp4`,
        data: result.mp4Path,
        mimeType: "video/mp4",
        inputHash,
        durationSec: result.durationSec,
        width: result.width,
        height: result.height,
      });
      let srtAssetId: string | undefined;
      if (result.srtPath && (await stat(result.srtPath).catch(() => null))) {
        const srt = await putAsset(ctx, { kind: "subtitle", key: `${base}.srt`, data: result.srtPath, mimeType: "application/x-subrip", inputHash, durationSec: result.durationSec });
        srtAssetId = srt.id;
      }

      // Stored: the job's working copy goes (the per-page cache next to it stays for the next export).
      await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
      // Derived timeline: one clip per scene on each track, so the editor can draw it.
      const tracks = buildTimelineTracks(renderScenes, scenesInOrder);
      const [latest] = await ctx.db
        .select({ version: timelineRevisions.version })
        .from(timelineRevisions)
        .where(eq(timelineRevisions.projectId, ctx.job.projectId))
        .orderBy(desc(timelineRevisions.version))
        .limit(1);
      await ctx.db.insert(timelineRevisions).values({
        id: randomUUID(),
        projectId: ctx.job.projectId,
        version: (latest?.version ?? 0) + 1,
        totalDurationSec: result.durationSec,
        tracks,
      });
      await ctx.emit(1, "影片合成完成");
      return { videoAssetId: video.id, ...(srtAssetId ? { srtAssetId } : {}) };
      } finally {
        await rm(workDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }).catch(() => undefined);
      }
    },
  };
}

/** `n` when it is a usable positive number, else `fallback` (a provider's 0 or NaN means "unknown"). */
export function positiveOr(n: number | null | undefined, fallback: number): number {
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * A failure that says nothing about the task itself: the network, a timeout, the vendor's
 * gateway or rate limit. Anything else (401, 404, a malformed answer) is final.
 */
export function isTransientProviderError(err: unknown): boolean {
  const e = err as { name?: string; status?: number } | undefined;
  if (!e || e.name === "AbortError" || err instanceof NonRetryableJobError || err instanceof ProviderNotConfiguredError) return false;
  if (e.name === "HttpError" && typeof e.status === "number") return e.status === 408 || e.status === 425 || e.status === 429 || e.status >= 500;
  return true;
}

/** `scene:hash16:task` (or the older `scene:task`) → the provider's task id. */
export function taskIdFromSaved(saved: string): string {
  const rest = saved.slice(saved.indexOf(":") + 1);
  return rest.includes(":") ? rest.slice(rest.indexOf(":") + 1) : rest;
}

/** Earlier avatar jobs whose task is still worth resuming (older ones' result links have lapsed). */
const ADOPT_WINDOW_MS = 7 * 24 * 3600 * 1000;

/**
 * Takes over the provider task of the latest failed or stopped avatar job made for the same page
 * and inputs, when the provider still has it (rendering or done). The task moves to this job in
 * one step, so two jobs never adopt it and it is never adopted twice.
 */
export async function adoptEarlierAvatarTask(ctx: JobContext, provider: AvatarProvider, prefix: string): Promise<string | undefined> {
  const [prior] = await ctx.db
    .select({ id: jobs.id, providerTaskId: jobs.providerTaskId })
    .from(jobs)
    .where(
      and(
        eq(jobs.projectId, ctx.job.projectId),
        eq(jobs.type, "generate_avatar"),
        inArray(jobs.status, ["failed", "cancelled"]),
        ne(jobs.id, ctx.job.id),
        like(jobs.providerTaskId, `${prefix}%`),
        gte(jobs.finishedAt, new Date(Date.now() - ADOPT_WINDOW_MS)),
      ),
    )
    .orderBy(desc(jobs.finishedAt))
    .limit(1);
  if (!prior?.providerTaskId) return undefined;
  const saved = prior.providerTaskId;
  const taskId = saved.slice(prefix.length);
  let st: Awaited<ReturnType<AvatarProvider["getTask"]>>;
  try {
    st = await provider.getTask(taskId);
  } catch (err) {
    // Unknown to the provider now (expired, deleted): make a new one. Network trouble: try again
    // later rather than risk paying for a second clip of the same page.
    if (!isTransientProviderError(err)) return undefined;
    throw err;
  }
  if (st.status === "failed" || st.status === "cancelled") return undefined;
  const moved = await ctx.db.transaction(async (tx) => {
    const [claimed] = await tx
      .update(jobs)
      .set({ providerTaskId: null })
      .where(and(eq(jobs.id, prior.id), eq(jobs.providerTaskId, saved)))
      .returning({ id: jobs.id });
    if (!claimed) return false;
    await tx.update(jobs).set({ providerTaskId: saved }).where(eq(jobs.id, ctx.job.id));
    return true;
  });
  if (!moved) return undefined;
  ctx.log.info("resuming the avatar task of an earlier job", { fromJobId: prior.id, taskId });
  return taskId;
}

/**
 * Stops the provider task a queued avatar job (waiting to retry) still holds. Best effort: a
 * finished clip cannot be cancelled, and the task id stays on the job so a later job for the
 * same page can still pick up a clip that was finished anyway.
 */
export async function cancelSavedAvatarTask(db: Db, providers: ProviderService, job: { projectId: string; type: string; providerTaskId?: string | null }): Promise<void> {
  if (job.type !== "generate_avatar" || !job.providerTaskId) return;
  const [p] = await db.select({ ownerId: projects.ownerId, settings: projects.settings }).from(projects).where(eq(projects.id, job.projectId)).limit(1);
  const providerId = p?.settings.avatar.providerId;
  if (!p || !providerId) return;
  const provider = await providers.avatar(p.ownerId, providerId);
  await provider.cancelTask(taskIdFromSaved(job.providerTaskId));
}

export interface PollOptions {
  /** Give up after this long (the job's retry resumes the same task). */
  deadlineMs: number;
  /** Longest wait between status checks while the network is failing. */
  maxErrorBackoffMs?: number;
  now?: () => number;
}

export async function pollAvatar(provider: AvatarProvider, taskId: string, ctx: JobContext, intervalMs: number, sceneIndex: number, opts: PollOptions) {
  const now = opts.now ?? Date.now;
  const deadline = now() + opts.deadlineMs;
  const maxErrorBackoff = opts.maxErrorBackoffMs ?? 60_000;
  let delay = intervalMs;
  let errorDelay = intervalMs;
  let failures = 0;
  for (;;) {
    if (ctx.signal.aborted) {
      // Stopped by the user: cancel the task. Shutting down: leave it running at the provider,
      // the re-queued job resumes polling the same (already paid) task after the restart.
      if (!abortedByShutdown(ctx.signal)) await provider.cancelTask(taskId).catch(() => undefined);
      throwIfAborted(ctx.signal);
    }
    let st: Awaited<ReturnType<AvatarProvider["getTask"]>>;
    try {
      st = await provider.getTask(taskId);
    } catch (err) {
      // The task keeps rendering at the provider while our network is down: keep asking, with a
      // growing (capped) pause, until the deadline. The task id stays on the job either way.
      if (!isTransientProviderError(err) || now() >= deadline) throw err;
      failures++;
      ctx.log.warn("avatar status check failed, will ask again", { taskId, failures, err: (err as Error).message });
      await ctx.emit(0.1, `等待第 ${sceneIndex + 1} 頁人像產生（連線不穩，稍後再查）`).catch(() => undefined);
      await sleep(Math.min(errorDelay, Math.max(0, deadline - now())), ctx.signal);
      errorDelay = Math.min(errorDelay * 2, maxErrorBackoff);
      continue;
    }
    errorDelay = intervalMs;
    if (st.status === "succeeded") return st;
    if (st.status === "failed") throw new NonRetryableJobError(`第 ${sceneIndex + 1} 頁：${st.error ?? "未知錯誤"}`);
    if (st.status === "cancelled") throw Object.assign(new Error("avatar task cancelled"), { name: "AbortError" });
    if (now() >= deadline) {
      throw new Error(`第 ${sceneIndex + 1} 頁的人像等候超過 ${Math.round(opts.deadlineMs / 60_000)} 分鐘仍未完成，稍後會繼續等同一個任務（不另收費）`);
    }
    await ctx.emit(Math.min(0.95, 0.1 + (st.progress ?? 0) * 0.8), `等待第 ${sceneIndex + 1} 頁人像產生`);
    await sleep(Math.min(delay, Math.max(0, deadline - now())), ctx.signal);
    delay = Math.min(delay * 1.5, Math.max(intervalMs, 30_000));
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((res) => {
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      res();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

async function download(url: string, signal?: AbortSignal, fetchImpl: typeof fetch = fetch): Promise<Buffer> {
  if (url.startsWith("file://")) return readFile(fileURLToPath(url));
  // A stalled transfer must not hold the job forever.
  const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS);
  const res = await fetchImpl(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
  return Buffer.from(await res.arrayBuffer());
}

const DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * The finished clip is already paid for: a dropped connection or a gateway error while fetching it
 * is tried again a few times (growing pauses) before the job fails; the job's retry then resumes
 * the same task, which hands out a fresh link.
 */
export async function downloadWithRetry(
  url: string,
  signal?: AbortSignal,
  opts: { attempts?: number; baseDelayMs?: number; fetchImpl?: typeof fetch } = {},
): Promise<Buffer> {
  const attempts = opts.attempts ?? 4;
  const base = opts.baseDelayMs ?? 2000;
  for (let i = 1; ; i++) {
    try {
      return await download(url, signal, opts.fetchImpl);
    } catch (err) {
      const status = (err as { status?: number }).status;
      // 4xx (expired or forbidden link) will not get better by asking again.
      const final = signal?.aborted || (typeof status === "number" && status < 500 && status !== 408 && status !== 429);
      if (final || i >= attempts) throw err;
      await new Promise<void>((r) => setTimeout(r, base * 2 ** (i - 1)));
    }
  }
}

function buildTimelineTracks(renderScenes: RenderScene[], scenesInOrder: Scene[]): Track[] {
  const slide: Track = { kind: "slide", clips: [] };
  const avatar: Track = { kind: "avatar", clips: [] };
  const narration: Track = { kind: "narration", clips: [] };
  const subtitle: Track = { kind: "subtitle", clips: [] };
  let t = 0;
  for (let i = 0; i < renderScenes.length; i++) {
    const rs = renderScenes[i]!;
    const sc = scenesInOrder[i]!;
    const overlap = i > 0 && rs.transitionIn === "fade" ? rs.transitionDurationSec : 0;
    const start = Math.max(0, t - overlap);
    const clip = (assetId: string | undefined) => ({
      id: randomUUID(),
      sceneId: sc.id,
      ...(assetId ? { assetId } : {}),
      startSec: round(start),
      durationSec: round(rs.durationSec),
      speed: 1,
      transitionIn: rs.transitionIn,
    });
    slide.clips.push(clip(undefined));
    if (rs.audioPath) narration.clips.push(clip(sc.audio.assetId));
    if (rs.avatar) avatar.clips.push(clip(sc.avatar.assetId));
    if (rs.subtitles.length) subtitle.clips.push(clip(sc.subtitle.assetId));
    t = start + rs.durationSec;
  }
  return [slide, avatar, narration, subtitle];
}

const round = (n: number) => Math.round(n * 1000) / 1000;

/** @lvs/render reports English progress ("scene 2/6 rendered"); show it in Chinese with editor page numbers. */
export function renderProgressMessage(msg: string, scenesInOrder: Array<Pick<Scene, "index">>): string {
  const m = /^scene (\d+)\/(\d+)/.exec(msg);
  if (m) {
    const i = Number(m[1]) - 1;
    const page = (scenesInOrder[i]?.index ?? i) + 1;
    return `正在合成第 ${page} 頁（${m[1]}/${m[2]}）`;
  }
  if (/^rendering/.test(msg)) return "準備合成影片";
  if (/^(assembling|concatenating)/.test(msg)) return "正在串接各頁影片";
  if (msg === "done") return "影片合成完成";
  return "正在合成影片";
}


async function streamToBuffer(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
  return Buffer.concat(chunks);
}

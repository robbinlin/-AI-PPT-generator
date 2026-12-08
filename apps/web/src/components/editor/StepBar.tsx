import { useRef } from "react";
import { avatarInVideo, presenterOnScene } from "@lvs/shared";
import { Check, ChevronRight, Download } from "lucide-react";
import type { ProjectDetail } from "@lvs/shared";
import type { EstimateType } from "../../api/types";
import type { EditorActions } from "../../hooks/useEditorActions";
import { ACCEPTED_EXTENSIONS } from "../../hooks/useEditorActions";
import { usePendingEstimate } from "../../hooks/usePendingEstimate";
import { fmt, t } from "../../i18n";
import { twdShort } from "../../lib/paidJobs";
import { confirmReplaceSource } from "../../lib/replaceSource";
import { isVideoCurrent, latestProjectAsset } from "../../lib/scenes";
import { visibleScenes } from "../../lib/settingsImpact";
import { useAssetUrl } from "../../api/context";
import { saveVideo } from "../../lib/saveFiles";
import { useEditor } from "../../store/editorStore";
import { toast } from "../../store/toastStore";
import { Button } from "../ui/Button";
import { Spinner } from "../ui/Misc";
import { useFreshUndownloadedVideo } from "./ExportMenu";
import { openEditorTab, type Tab } from "./RightPanel";

export const OPEN_EXPORT_EVENT = "lvs:open-export";

type StepId = "upload" | "script" | "voice" | "avatar" | "export";

interface Step {
  id: StepId;
  done: boolean;
  /** Done because the exported video is current, though not every page has it (left out on purpose). */
  partial?: boolean;
  skipped?: boolean;
  busy: boolean;
  count?: { done: number; total: number };
  tab?: Tab;
}

/** Job behind each step's 下一步 button, for the price shown on it. */
const COST_TYPE: Partial<Record<StepId, EstimateType>> = {
  script: "generate_script",
  voice: "synthesize_speech",
  avatar: "generate_avatar",
};

export function buildSteps(detail: ProjectDetail, uploading = false): { steps: Step[]; next: Step | undefined; allHidden: boolean } {
  const busy = (type: string) => detail.activeJobs.some((j) => j.type === type);
  const scenes = visibleScenes(detail);
  const spoken = scenes.filter((s) => !s.muted);
  const countReady = (list: typeof scenes, field: "script" | "audio" | "avatar") => ({
    done: list.filter((s) => s[field].status === "ready").length,
    total: list.length,
  });
  // A script written from an older outline still exists and still reads fine: it does not hold
  // up the next step (rewriting it would replace the text and its finished audio). Only pages
  // without a script do; the page list and the script panel point out the outdated ones.
  const scriptCount = {
    done: scenes.filter((s) => s.script.status === "ready" || s.script.status === "stale").length,
    total: scenes.length,
  };
  const audioCount = countReady(spoken, "audio");
  const avatarOn = avatarInVideo(detail.project.settings.avatar);
  // 「只在指定頁面」: only the chosen pages count.
  const presenterPages = spoken.filter((s) => presenterOnScene(detail.project.settings.avatar, s));
  const avatarCount = countReady(presenterPages, "avatar");
  const video = latestProjectAsset(detail.assets, detail.scenes, "video");
  const videoCurrent = isVideoCurrent(detail.currentRenderHashes, video);
  const hasSlides = detail.slides.length > 0;
  // Every page hidden: nothing to make or export (0/0 is not 「已完成」).
  const allHidden = hasSlides && scenes.length === 0;

  const steps: Step[] = [
    { id: "upload", done: hasSlides, busy: uploading || busy("parse_document") || detail.sourceDocument?.parseStatus === "running" },
    { id: "script", done: hasSlides && scriptCount.done === scriptCount.total, busy: busy("generate_script") || busy("translate_script"), count: scriptCount, tab: "script" },
    { id: "voice", done: hasSlides && audioCount.done === audioCount.total, busy: busy("synthesize_speech"), count: audioCount, tab: "studio" },
    {
      id: "avatar",
      done: avatarOn && hasSlides && avatarCount.done === avatarCount.total,
      // No narrated page (all muted) means no presenter clip either.
      skipped: !avatarOn || presenterPages.length === 0,
      busy: busy("generate_avatar"),
      count: avatarOn ? avatarCount : undefined,
      tab: "studio",
    },
    { id: "export", done: videoCurrent, busy: busy("render_video") },
  ];
  if (allHidden) {
    for (const s of steps) if (s.id !== "upload") s.done = false;
    return { steps, next: undefined, allHidden };
  }
  // A current exported video means the work is done: pages without a presenter (or anything else)
  // were left that way on purpose, e.g. a presenter on the first page only. The step reads as
  // done, with its count; filling the rest stays in 批次產生 as an optional extra.
  if (videoCurrent) {
    for (const s of steps) {
      if (s.done || s.skipped || s.id === "upload" || s.id === "export") continue;
      s.done = true;
      s.partial = true;
    }
  }
  return { steps, next: steps.find((s) => !s.done && !s.skipped), allHidden };
}

/**
 * The guided path VoAI offers, on top of the free-form editor: 上傳 → 講稿 → 語音 → 人像 → 匯出,
 * each with its progress, and one button (with its price) for the next thing to do.
 */
export function StepBar({ actions }: { actions: EditorActions }) {
  const detail = useEditor((s) => s.detail);
  const fileInput = useRef<HTMLInputElement>(null);
  const uploadPct = useEditor((s) => s.upload.progress);
  const plan = detail ? buildSteps(detail, uploadPct !== null) : undefined;
  const costType = plan?.next ? COST_TYPE[plan.next.id] : undefined;
  // The price follows every status or settings change.
  const revision = detail
    ? detail.scenes.map((s) => `${s.script.status}${s.audio.status}${s.avatar.status}${s.muted}${s.presenter}`).join("") + JSON.stringify(detail.project.settings)
    : "";
  // The script step only writes pages without a script, so its price covers just those.
  const missingScripts = detail && costType === "generate_script" ? visibleScenes(detail).filter((s) => s.script.status === "missing" || s.script.status === "failed").map((s) => s.id) : undefined;
  const nextCost = usePendingEstimate(detail?.project.id, costType, revision, "pending", missingScripts);
  const undownloaded = useFreshUndownloadedVideo();
  // All done: the next thing to do is to save the video, right here.
  const doneVideo = detail && plan && !plan.next && !plan.allHidden ? latestProjectAsset(detail.assets, detail.scenes, "video") : undefined;
  const doneVideoUrl = useAssetUrl(detail?.project.id, doneVideo?.id);
  if (!detail || !plan) return null;
  const { steps, next, allHidden } = plan;
  const translateJob = detail.activeJobs.find((j) => j.type === "translate_script");

  // A finished upload step looks like "look back", so replacing the deck always asks first.
  const pickFile = async () => {
    if (!(await confirmReplaceSource(detail))) return;
    fileInput.current?.click();
  };

  const lastPaid: StepId = steps.find((s) => s.id === "avatar")?.skipped ? "voice" : "avatar";
  const subs = detail.project.settings.subtitles;
  const thenRender = { preset: "hd_1080p" as const, burnSubtitles: subs.enabled && subs.burnIn };
  const runNext = () => {
    if (!next) return;
    switch (next.id) {
      case "upload":
        void pickFile();
        return;
      case "script": {
        openEditorTab("script");
        // Only the pages that have no script (missing/failed); never rewrite existing ones from here.
        const ids = visibleScenes(detail).filter((s) => s.script.status === "missing" || s.script.status === "failed").map((s) => s.id);
        if (ids.length) void actions.enqueue({ type: "generate_script", force: false, sceneIds: ids });
        return;
      }
      // The last paid step exports by itself when it finishes (rendering is free), so a presenter
      // video is one wait, not three; the confirmation and a toast say so.
      case "voice":
        void actions.enqueue({ type: "synthesize_speech", force: false, ...(lastPaid === "voice" ? { thenRender } : {}) }).then((job) => job && lastPaid === "voice" && toast(t.export.autoExportArmed));
        return;
      case "avatar":
        void actions.enqueue({ type: "generate_avatar", force: false, thenRender }).then((job) => job && toast(t.export.autoExportArmed));
        return;
      case "export":
        window.dispatchEvent(new Event(OPEN_EXPORT_EVENT));
        return;
    }
  };

  const stepTitle: Record<StepId, string> = {
    upload: detail.sourceDocument ? t.steps.titleReplace : t.steps.titleUpload,
    script: t.steps.titleScript,
    voice: t.steps.titleStudio,
    avatar: t.steps.titleStudio,
    export: t.steps.titleExport,
  };

  // 「補齊 3 頁語音」: the button only makes what is missing; 「全部」 would suggest redoing hand edits.
  const left = (s: Step | undefined) => (s?.count ? s.count.total - s.count.done : 0);
  const nextLabel: Record<StepId, string> = {
    upload: t.editor.upload,
    script: fmt(t.steps.fillScript, { n: left(steps.find((s) => s.id === "script")) }),
    voice: fmt(t.steps.fillSpeech, { n: left(steps.find((s) => s.id === "voice")) }) + (lastPaid === "voice" ? t.steps.andExport : ""),
    avatar: fmt(t.steps.fillAvatar, { n: left(steps.find((s) => s.id === "avatar")) }) + t.steps.andExport,
    export: t.editor.export,
  };

  return (
    <nav aria-label={t.steps.label} className="flex h-10 shrink-0 items-center gap-1 overflow-x-auto border-b border-neutral-800 bg-neutral-900/60 px-3 text-xs" data-testid="step-bar">
      <ol className="flex min-w-0 items-center gap-1">
        {steps.map((step, i) => {
          const current = next?.id === step.id;
          return (
            <li key={step.id} className="flex items-center gap-1">
              {i > 0 && <ChevronRight className="size-3.5 shrink-0 text-neutral-600" aria-hidden />}
              <button
                type="button"
                onClick={() => {
                  // Every step does something: open its tab, the upload dialog, or the export menu.
                  if (step.id === "export") window.dispatchEvent(new Event(OPEN_EXPORT_EVENT));
                  else if (step.id === "upload") void pickFile();
                  else if (step.tab) {
                    openEditorTab(step.tab);
                    // 語音 and 人像 share a tab (presenter first): land on the voice picker for step 3.
                    if (step.id === "voice") scrollToVoice();
                  }
                }}
                title={stepTitle[step.id]}
                aria-current={current ? "step" : undefined}
                className={`flex items-center gap-1.5 rounded-full px-2 py-1 whitespace-nowrap hover:bg-neutral-800 ${
                  current ? "bg-accent-500/15 text-accent-200 ring-1 ring-accent-500/50" : step.done ? "text-emerald-300" : "text-neutral-400"
                }`}
              >
                <span
                  className={`flex size-5 items-center justify-center rounded-full text-xs font-semibold ${
                    step.done ? "bg-emerald-500 text-neutral-950" : current ? "bg-accent-600 text-white" : "bg-neutral-700 text-neutral-200"
                  }`}
                  aria-hidden
                >
                  {step.done ? <Check className="size-3" /> : i + 1}
                </span>
                {t.steps[step.id]}
                {step.done && <span className="sr-only">{t.steps.doneSr}</span>}
                {step.busy ? (
                  <Spinner className="size-3" />
                ) : step.skipped ? (
                  <span className="text-neutral-400">（{t.steps.skipped}）</span>
                ) : step.count && !step.done && step.count.total > 0 ? (
                  <span className="text-neutral-400">{fmt(t.steps.progress, step.count)}</span>
                ) : step.partial && step.count ? (
                  <span className="text-neutral-400" data-testid={`step-partial-${step.id}`}>{fmt(t.steps.partial, step.count)}</span>
                ) : null}
              </button>
            </li>
          );
        })}
      </ol>
      <div className="ml-auto flex shrink-0 items-center gap-2 pl-3">
        {next ? (
          <>
            <span className="hidden text-neutral-400 min-[1200px]:inline">{t.steps.next}</span>
            <Button
              size="sm"
              variant="primary"
              // aria-disabled, not disabled: a disabled button drops keyboard focus to the page.
              aria-disabled={next.busy || undefined}
              className={next.busy ? "cursor-default opacity-60" : ""}
              onClick={() => !next.busy && runNext()}
              data-testid="step-next"
            >
              {next.id === "upload" && next.busy
                ? uploadPct !== null
                  ? fmt(t.upload.uploading, { pct: Math.round(uploadPct * 100) })
                  : t.steps.parsing
                : next.id === "script" && translateJob
                  ? fmt(t.steps.translating, { pct: Math.round(translateJob.progress * 100) })
                  : nextLabel[next.id]}
              {nextCost && nextCost.sceneCount !== 0 && !translateJob && <span className="font-normal">（{twdShort(nextCost.total, nextCost.currency)}）</span>}
            </Button>
          </>
        ) : (
          // Done is only done once the file is saved: until then point at the download.
          allHidden ? (
            <span className="text-amber-300">{t.steps.allHidden}</span>
          ) : (
            <>
              <span className="hidden text-emerald-300 min-[1200px]:inline">{undownloaded ? t.steps.doneDownload : t.steps.allDone}</span>
              {doneVideo && (
                <Button
                  size="sm"
                  variant={undownloaded ? "primary" : "secondary"}
                  icon={Download}
                  disabled={!doneVideoUrl}
                  onClick={() => doneVideoUrl && void saveVideo(doneVideoUrl, detail.project.name, doneVideo).then(() => undefined)}
                  data-testid="step-download"
                >
                  {t.export.download}
                </Button>
              )}
            </>
          )
        )}
      </div>
      <input
        ref={fileInput}
        type="file"
        hidden
        accept={ACCEPTED_EXTENSIONS.join(",")}
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) void actions.upload(file);
          e.target.value = "";
        }}
      />
    </nav>
  );
}

/** The voice list may still be loading when the tab opens: try for a moment. */
function scrollToVoice(tries = 15): void {
  setTimeout(() => {
    const list = document.querySelector<HTMLElement>("[data-testid=voice-list]");
    if (!list) return void (tries > 0 && scrollToVoice(tries - 1));
    (list.closest("section") ?? list).scrollIntoView({ block: "start" });
    list.querySelector<HTMLElement>("[aria-pressed=true]")?.focus({ preventScroll: true });
  }, 100);
}

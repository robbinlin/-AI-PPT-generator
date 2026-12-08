import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { Link, useBlocker, useParams } from "react-router";
import { FileQuestion } from "lucide-react";
import { useApiEnv } from "../api/context";
import { ApiRequestError, errorMessage } from "../api/types";
import { ConfirmHost } from "../components/ConfirmHost";
import { CenterPane } from "../components/editor/CenterPane";
import { EditorHeader } from "../components/editor/EditorHeader";
import { saveVideo } from "../lib/saveFiles";
import { JobsDrawer } from "../components/editor/JobsDrawer";
import { PageList } from "../components/editor/PageList";
import { RightPanel } from "../components/editor/RightPanel";
import { StepBar } from "../components/editor/StepBar";
import { Spinner } from "../components/ui/Misc";
import { useEditorActions } from "../hooks/useEditorActions";
import { dropDeck } from "../lib/replaceSource";
import { useDocumentTitle } from "../hooks/useDocumentTitle";
import { useEditorKeyboard } from "../hooks/useEditorKeyboard";
import { useScriptAutosave, type SaveScript } from "../hooks/useScriptAutosave";
import { fmt, t } from "../i18n";
import { friendlyJobError } from "../lib/jobErrors";
import { notifyIfHidden } from "../lib/notify";
import { changesRenderInputs, hasExportedVideo } from "../lib/scenes";
import { takePendingUpload } from "../lib/pendingUpload";
import { confirmDiscard, hasUnsaved, setUnsaved } from "../lib/unsavedGuard";
import { editorStore, unsavedSubtitlePages, useEditor } from "../store/editorStore";
import { useConfirm } from "../store/confirmStore";
import { toast } from "../store/toastStore";
import { useReconnectingToast } from "../hooks/useReconnectingToast";

export function EditorPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const { client: api, assetUrls } = useApiEnv();
  const actions = useEditorActions();
  // The event handler below lives as long as the project; it reads the latest actions from here.
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const loaded = useEditor((s) => s.detail?.project.id === projectId);
  const projectName = useEditor((s) => (s.detail && s.detail.project.id === projectId ? s.detail.project.name : undefined));
  const dirty = useEditor((s) => s.dirty);
  const [error, setError] = useState<string | null>(null);
  // The tab title shows a running job's progress, and 「✓」 once something finished while the tab was
  // in the background, so a glance at the tab strip answers 「好了嗎？」.
  const runningJob = useEditor((s) => s.detail?.activeJobs[0]);
  const [doneUnseen, setDoneUnseen] = useState(false);
  /** "lost": reconnecting; "failed": it keeps failing, reloading the page is the way out. */
  const [offline, setOffline] = useState<false | "lost" | "failed">(false);
  // A confirmation still open when the editor goes away (Back, another project) is a 「no」.
  useEffect(() => () => useConfirm.getState().answer(false), [projectId]);
  useEffect(() => {
    const onVisible = () => !document.hidden && setDoneUnseen(false);
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, []);
  const titlePrefix = doneUnseen ? "✓ " : runningJob ? `（${Math.round(runningJob.progress * 100)}%）` : "";
  useDocumentTitle(projectName ? titlePrefix + projectName : error ? t.editor.errorTitle : undefined);
  const [jobsOpen, setJobsOpen] = useState(false);

  // Arriving from 建立並上傳 or the project list leaves focus on <body>, so the first Tab landed in
  // the page list: start keyboard users at the top of the editor instead. Not on 下一步 itself,
  // where a Space meant for play would start a job.
  useEffect(() => {
    if (!loaded) return;
    const id = setTimeout(() => {
      const a = document.activeElement;
      if (a && a !== document.body) return;
      document.querySelector<HTMLElement>("[data-editor-start]")?.focus({ preventScroll: true });
    }, 50);
    return () => clearTimeout(id);
  }, [loaded, projectId]);

  // Load the project and follow its event stream. Events that arrive while any snapshot is on its
  // way (this first one, after reconnecting, after a parse, a settings or glossary change) are
  // held back by the store and replayed on top of it (editorStore.refresh).
  useEffect(() => {
    if (!projectId) return;
    const store = editorStore.getState();
    store.reset();
    setError(null);
    let ready = false;
    let alive = true;
    // Jobs already reported, so repeated events for one job toast once.
    const announced = new Set<string>();

    const refresh = () =>
      editorStore
        .getState()
        .refresh(() => api.getProject(projectId))
        .then(() => {
          if (alive) ready = true;
        });
    const first = refresh();

    // Whether the exported video still matches the project is worked out on the server, and no
    // event carries it. Without this the step bar kept saying 「下一步：匯出影片」 after an export
    // finished, and 「已完成」 after a script edit, until the page was reloaded.
    let freshnessTimer: ReturnType<typeof setTimeout> | undefined;
    let freshnessSeq = 0;
    const refreshFreshness = () => {
      clearTimeout(freshnessTimer);
      freshnessTimer = setTimeout(() => {
        const seq = ++freshnessSeq;
        api.getProject(projectId).then(
          (fresh) => {
            // A newer change is already being looked up: its answer is the one that counts.
            if (alive && seq === freshnessSeq) editorStore.getState().setRenderHashes(fresh.currentRenderHashes);
          },
          () => undefined,
        );
      }, 400);
    };

    const unsubscribe = api.subscribe(projectId, (event) => {
      editorStore.getState().applyEvent(event);
      // Before the first snapshot there is nothing to announce (it shows the outcome itself).
      if (!ready) return;
      // Only a project that has a video can show a wrong export state; progress ticks change nothing.
      if (changesRenderInputs(event) && hasExportedVideo(editorStore.getState().detail)) refreshFreshness();
      // There is no SourceDocument event: after a parse finishes, take a fresh snapshot.
      // Also when it failed or was stopped: the server then shows the deck still in place.
      if (event.kind === "job" && event.job.type === "parse_document" && ["succeeded", "failed", "cancelled"].includes(event.job.status)) {
        void refresh().catch(() => undefined);
        // Slides hidden in PowerPoint come in hidden: say so, or the deck seems to have lost pages.
        const hiddenFromSource = Number((event.job.result as { hiddenFromSource?: number } | undefined)?.hiddenFromSource ?? 0);
        if (event.job.status === "succeeded" && hiddenFromSource > 0 && !announced.has(event.job.id)) {
          announced.add(event.job.id);
          toast(fmt(t.upload.hiddenFromSource, { n: hiddenFromSource }), "info", undefined, 20_000);
        }
      }
      // A failed job otherwise only shows in the jobs drawer, which reads as "nothing happened".
      if (event.kind === "job" && event.job.status === "failed" && !announced.has(event.job.id)) {
        announced.add(event.job.id);
        const message = fmt(t.jobs.failedToast, { type: t.jobs.types[event.job.type], message: friendlyJobError(event.job.error) ?? event.job.error ?? "" });
        toast(message, "error");
        notifyIfHidden(message, editorStore.getState().detail?.project.name ?? "");
      }
      // Long jobs (HeyGen takes minutes) need a visible "done", also when the tab is in the background.
      if (event.kind === "job" && event.job.status === "succeeded" && event.job.type !== "parse_document" && event.job.type !== "export_script" && !announced.has(event.job.id)) {
        announced.add(event.job.id);
        const type = t.jobs.types[event.job.type];
        const videoAssetId = event.job.type === "render_video" ? (event.job.result as { videoAssetId?: string } | undefined)?.videoAssetId : undefined;
        if (videoAssetId) {
          // Resolve the URL first so the click on 下載影片 opens the save dialog right away.
          const name = editorStore.getState().detail?.project.name ?? "video";
          void assetUrls.get(projectId, videoAssetId).then(
            (url) => toast(t.export.readyToast, "success", { label: t.export.readyAction, run: () => void saveVideo(url, name, editorStore.getState().detail?.assets[videoAssetId] ?? { id: videoAssetId }) }, 120_000),
            () => toast(fmt(t.jobs.doneToast, { type }), "success"),
          );
        } else {
          toast(fmt(t.jobs.doneToast, { type }), "success");
        }
        notifyIfHidden(fmt(t.jobs.doneToast, { type }), fmt(t.jobs.notifyBody, { name: editorStore.getState().detail?.project.name ?? "", type }));
        if (document.hidden) setDoneUnseen(true);
      }
    }, (state) => {
      // Lost: say so (edits can't be saved). Back: reload, so jobs that finished meanwhile show,
      // and send the script edits that could not be saved while it was down.
      if (state === "lost" || state === "failed") setOffline(state);
      else {
        setOffline(false);
        void refresh().then(() => {
          toast(t.editor.reconnected, "success");
          const { drafts, saveState } = editorStore.getState();
          for (const [sceneId, text] of Object.entries(drafts)) {
            if (saveState[sceneId]?.status === "error") void actionsRef.current.saveScript(sceneId, text);
          }
        }, () => undefined);
      }
    });

    first
      .then(() => {
        // A deck picked in the new-project dialog: upload it now that the editor shows progress.
        const file = alive ? takePendingUpload(projectId) : undefined;
        if (file) void actionsRef.current.upload(file);
      })
      .catch((err: unknown) => {
        if (!alive) return;
        // A wrong or deleted project gets a plain explanation, not the API's English text.
        setError(err instanceof ApiRequestError && (err.status === 404 || err.status === 400) ? t.editor.notFound : fmt(t.editor.loadFailed, { message: errorMessage(err) }));
      });
    api.listJobs(projectId).then(
      (jobs) => alive && editorStore.getState().setRecentJobs(jobs),
      () => undefined,
    );

    return () => {
      alive = false;
      clearTimeout(freshnessTimer);
      unsubscribe();
      editorStore.getState().stopPlayback();
    };
  }, [api, assetUrls, projectId]);


  // Unsaved edits (glossary, or script text not saved yet): any navigation away (a link, the gear,
  // the browser's back) first saves the scripts; whatever still could not be saved is asked about.
  const blocker = useBlocker(
    ({ currentLocation, nextLocation }) => (hasUnsaved("leave") || editorStore.getState().dirty) && currentLocation.pathname !== nextLocation.pathname,
  );
  const blockerRef = useRef(blocker);
  blockerRef.current = blocker;
  useEffect(() => {
    if (blocker.state !== "blocked") return;
    void (async () => {
      // A save that already failed is not retried here (that took seconds with nothing on screen):
      // it goes straight to the question. Edits not yet sent are saved now.
      const { drafts: open, saveState } = editorStore.getState();
      const pending = Object.entries(open).filter(([sceneId]) => saveState[sceneId]?.status !== "error");
      if (pending.length) toast(t.unsaved.saving, "info");
      await Promise.all(pending.map(([sceneId, text]) => actions.saveScript(sceneId, text, { quiet: true })));
      // Worked out when asking, and only for this question: a page saved since is not named, and
      // a later tab switch never asks about scripts (they survive it).
      setUnsaved("scripts", unsavedScriptsMessage, { scope: "leave" });
      const ok = await confirmDiscard("leave");
      setUnsaved("scripts", null);
      if (ok) blockerRef.current.proceed?.();
      else blockerRef.current.reset?.();
    })();
  }, [blocker.state]); // eslint-disable-line react-hooks/exhaustive-deps
  // Subtitle corrections are saved only on 「儲存字幕」: leaving the editor asks about them.
  useEffect(() => {
    setUnsaved("subtitles", unsavedSubtitlesMessage, { scope: "leave", onDiscard: () => editorStore.getState().clearSubtitleDrafts() });
    return () => {
      setUnsaved("scripts", null);
      setUnsaved("subtitles", null);
    };
  }, []);

  useReconnectingToast();

  // Warn before closing the tab with unsaved script edits or subtitle corrections.
  const subtitlesDirty = useEditor((s) => unsavedSubtitlePages(s).length > 0);
  useEffect(() => {
    if (!dirty && !subtitlesDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty, subtitlesDirty]);

  useEditorKeyboard({
    onPrev: useCallback(() => editorStore.getState().selectRelative(-1), []),
    onNext: useCallback(() => editorStore.getState().selectRelative(1), []),
    onTogglePlay: useCallback(() => editorStore.getState().togglePlaying(), []),
  });

  const closeJobs = useCallback(() => setJobsOpen(false), []);

  // A deck dropped anywhere on the editor (not only on the empty-state drop zone, which handles
  // its own drop first) goes through the same steps as 「替換簡報」: check, ask, upload.
  const onDropDeck = (e: DragEvent<HTMLDivElement>) => {
    if (e.defaultPrevented) return;
    const file = e.dataTransfer.files[0];
    if (!file) return;
    e.preventDefault();
    void dropDeck(file, actions);
  };

  if (error) {
    return (
      <div className="flex h-full items-center justify-center bg-neutral-950 p-6">
        <div className="w-full max-w-md rounded-lg border border-neutral-800 bg-neutral-900 p-6 text-center" role="alert">
          <FileQuestion className="mx-auto mb-3 size-8 text-neutral-400" aria-hidden />
          <p className="text-sm text-neutral-200">{error}</p>
          <Link to="/" className="mt-4 inline-flex items-center rounded-md bg-accent-600 px-3 py-1.5 text-sm font-medium text-white hover:bg-accent-500">
            {t.app.backToProjects}
          </Link>
        </div>
      </div>
    );
  }
  if (!loaded) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-sm text-neutral-400">
        <Spinner /> {t.app.loading}
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col" onDrop={onDropDeck}>
      <ScriptAutosave save={actions.saveScript} />
      <EditorHeader actions={actions} onOpenJobs={() => setJobsOpen(true)} />
      {offline && (
        <div role="alert" className="flex items-center gap-2 border-b border-rose-500/40 bg-rose-500/15 px-4 py-1.5 text-xs text-rose-200" data-testid="offline-banner">
          {offline === "failed" ? t.editor.offlineReload : t.editor.offline}
          {offline === "failed" && (
            <button type="button" className="ml-auto shrink-0 rounded border border-rose-300/50 px-2 py-0.5 hover:bg-rose-500/20" onClick={() => window.location.reload()}>
              {t.editor.reload}
            </button>
          )}
        </div>
      )}
      <StepBar actions={actions} />
      <div className="grid min-h-0 flex-1 grid-cols-[176px_minmax(0,1fr)_300px] min-[1100px]:grid-cols-[200px_minmax(0,1fr)_330px] min-[1360px]:grid-cols-[260px_minmax(0,1fr)_380px]">
        <PageList actions={actions} />
        <CenterPane onUpload={(file) => void actions.upload(file)} actions={actions} />
        <RightPanel actions={actions} />
      </div>
      <JobsDrawer open={jobsOpen} onClose={closeJobs} actions={actions} />
      <ConfirmHost />
    </div>
  );
}

/**
 * Autosave lives in its own component: it follows every keystroke (all drafts), and only this
 * empty component re-renders for it, not the whole editor.
 */
function ScriptAutosave({ save }: { save: SaveScript }) {
  const drafts = useEditor((s) => s.drafts);
  useScriptAutosave(drafts, save);
  return null;
}

/** 「第 3、5 頁的講稿修改沒能儲存…」 from the drafts as they are now, or null when all are saved. */
function unsavedScriptsMessage(): string | null {
  const { drafts, detail } = editorStore.getState();
  const pages = Object.keys(drafts)
    .map((id) => (detail?.scenes.find((s) => s.id === id)?.index ?? 0) + 1)
    .sort((a, b) => a - b);
  return pages.length ? fmt(t.unsaved.scripts, { pages: pages.join("、") }) : null;
}

function unsavedSubtitlesMessage(): string | null {
  const pages = unsavedSubtitlePages(editorStore.getState());
  return pages.length ? fmt(t.unsaved.subtitles, { pages: pages.join("、") }) : null;
}


import type { ProjectDetail } from "@lvs/shared";
import { fmt, t } from "../i18n";
import { confirmAction } from "../store/confirmStore";
import { toast } from "../store/toastStore";
import { editorStore } from "../store/editorStore";
import { validateUpload, type EditorActions } from "../hooks/useEditorActions";

const BLOCKING = new Set(["generate_script", "synthesize_speech", "generate_avatar", "translate_script", "render_video", "parse_document"]);
import { presenterOnScene } from "@lvs/shared";

/**
 * Asks before a new upload replaces the deck (a finished step looks like "look back", not "redo").
 * Resolves true straight away when there is nothing to replace yet.
 */
export function confirmReplaceSource(detail: ProjectDetail | null | undefined): Promise<boolean> {
  const doc = detail?.sourceDocument;
  if (!doc) return Promise.resolve(true);
  // Before the file picker, not after the upload: the server refuses a new deck while pages are
  // being written, voiced, animated or exported.
  const busy = detail.activeJobs.find((j) => BLOCKING.has(j.type));
  if (busy) {
    toast(fmt(t.upload.replaceBusy, { job: t.jobs.types[busy.type] }), "info");
    return Promise.resolve(false);
  }
  // Finished presenters were paid for: say how many are at stake, and that this can't be undone.
  const paid = detail.scenes.filter((s) => presenterOnScene(detail.project.settings.avatar, s) && s.avatar.status === "ready").length;
  return confirmAction({
    title: t.upload.replaceTitle,
    lines: [
      fmt(t.upload.replaceCurrent, { name: doc.filename, n: detail.slides.length }),
      ...(paid ? [fmt(t.upload.replacePaid, { n: paid })] : []),
      t.upload.replaceNoUndo,
    ],
    note: t.upload.replaceConfirm,
    confirmLabel: t.upload.replaceAction,
    danger: true,
  });
}

/** A deck dropped on the editor: refused early if it can't be used, else asked about like 替換簡報. */
export async function dropDeck(file: File, actions: Pick<EditorActions, "upload">): Promise<void> {
  const invalid = validateUpload(file);
  if (invalid) {
    toast(invalid, "error");
    return;
  }
  const { detail, upload } = editorStore.getState();
  if (upload.progress !== null) {
    toast(t.upload.uploadingBusy, "info");
    return;
  }
  if (!(await confirmReplaceSource(detail))) return;
  await actions.upload(file);
}

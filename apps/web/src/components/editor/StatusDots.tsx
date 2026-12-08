import { avatarInVideo, presenterOnScene } from "@lvs/shared";
import type { DerivedStatus, ProjectSettings, Scene } from "@lvs/shared";
import { fmt, t } from "../../i18n";
import { friendlyJobError } from "../../lib/jobErrors";
import { isProjectDone } from "../../lib/scenes";
import { useEditor } from "../../store/editorStore";

export const STATUS_FIELDS = ["script", "audio", "avatar", "subtitle"] as const;
export type StatusField = (typeof STATUS_FIELDS)[number];

export const statusDotClass: Record<DerivedStatus, string> = {
  missing: "bg-neutral-600",
  queued: "bg-sky-800 ring-1 ring-sky-400/60",
  generating: "bg-sky-400 animate-pulse",
  ready: "bg-emerald-500",
  stale: "bg-amber-400",
  failed: "bg-rose-500",
};

/** Chip look per status: colour plus a distinct border style, so it does not rely on hue alone. */
const chipClass: Record<DerivedStatus, string> = {
  missing: "border-neutral-600 border-dashed text-neutral-400",
  queued: "border-sky-400/70 text-sky-200",
  generating: "border-sky-400 bg-sky-500/20 text-sky-100 animate-pulse",
  ready: "border-emerald-500/70 bg-emerald-500/20 text-emerald-200",
  stale: "border-amber-400 bg-amber-400/25 text-amber-100 border-[1.5px]",
  failed: "border-rose-500 bg-rose-500/30 text-rose-100 border-[1.5px]",
};

export function statusLabel(field: StatusField, status: DerivedStatus): string {
  return `${t.status[field]}：${t.status[status]}`;
}

/** Fields the project actually produces: no avatar / subtitles when they are switched off. */
export function activeFields(settings: Pick<ProjectSettings, "avatar" | "subtitles"> | undefined): StatusField[] {
  if (!settings) return [...STATUS_FIELDS];
  return STATUS_FIELDS.filter((f) => (f === "avatar" ? avatarInVideo(settings.avatar) : f === "subtitle" ? settings.subtitles.enabled : true));
}

/** For one page: with the presenter on chosen pages only, the other pages have no 人像 to make. */
function useActiveFields(scene: Scene): StatusField[] {
  const avatarOn = useEditor((s) => (s.detail ? presenterOnScene(s.detail.project.settings.avatar, scene) : true));
  const subtitlesOn = useEditor((s) => s.detail?.project.settings.subtitles.enabled ?? true);
  return STATUS_FIELDS.filter((f) => (f === "avatar" ? avatarOn : f === "subtitle" ? subtitlesOn : true));
}

/** Four labelled chips (講/語/人/字), each showing its asset's state by colour and border. */
export function StatusDots({ scene }: { scene: Scene }) {
  const fields = useActiveFields(scene);
  return (
    <ul className="flex items-center gap-1" aria-label={t.pageList.title}>
      {STATUS_FIELDS.map((field) => {
        const state = scene[field];
        if (!fields.includes(field)) {
          const label = `${t.status[field]}：${t.status.unused}`;
          return (
            <li
              key={field}
              role="img"
              aria-label={label}
              title={label}
              data-field={field}
              data-status="unused"
              className="flex h-5 min-w-5 items-center justify-center rounded border border-dashed border-neutral-600 px-0.5 text-xs leading-none font-medium text-neutral-400 opacity-60"
            >
              {t.status[field].slice(0, 1)}
            </li>
          );
        }
        const label = statusLabel(field, state.status) + (state.error ? `（${friendlyJobError(state.error) ?? state.error}）` : "");
        return (
          <li
            key={field}
            role="img"
            aria-label={label}
            title={label}
            data-field={field}
            data-status={state.status}
            className={`flex h-5 min-w-5 items-center justify-center rounded border px-0.5 text-xs leading-none font-medium ${chipClass[state.status]}`}
          >
            {t.status[field].slice(0, 1)}
          </li>
        );
      })}
    </ul>
  );
}

/** One line in words for the most urgent state, e.g. "語音、人像需更新". Null when all is fine. */
export function statusSummary(
  scene: Scene,
  active: readonly StatusField[] = STATUS_FIELDS,
  /** Who wrote the script: a hand-written one goes stale only when its slide changed. */
  scriptSource?: "ai" | "user" | "translation",
  /** Fields whose absence is not worth a line (the video is exported without them, on purpose). */
  optional: readonly StatusField[] = [],
): { text: string; tone: "error" | "warn" | "muted" } | null {
  const fields = (status: DerivedStatus) => active.filter((f) => scene[f].status === status && !(status === "missing" && optional.includes(f))).map((f) => t.status[f]);
  const failed = fields("failed");
  if (failed.length) return { text: fmt(t.pageList.failed, { list: failed.join("、") }), tone: "error" };
  // A script from an older outline is optional to redo: say so calmly, not as 「需更新」.
  const stale = active.filter((f) => f !== "script" && scene[f].status === "stale").map((f) => t.status[f]);
  if (stale.length) return { text: fmt(t.pageList.needsWork, { list: stale.join("、") }), tone: "warn" };
  if (active.includes("script") && scene.script.status === "stale")
    return scriptSource && scriptSource !== "ai" ? { text: t.pageList.scriptSlideChanged, tone: "warn" } : { text: t.pageList.scriptOldOutline, tone: "muted" };
  const missing = fields("missing");
  if (missing.length && missing.length < active.length) return { text: fmt(t.pageList.notMade, { list: missing.join("、") }), tone: "muted" };
  return null;
}

export function StatusSummary({ scene }: { scene: Scene }) {
  // A new translated copy has no scripts until the translation job writes them: say it's coming.
  const translating = useEditor((s) => !!s.detail?.activeJobs.some((j) => j.type === "translate_script"));
  const fields = useActiveFields(scene); // before any condition: hooks keep their order
  const source = useEditor((s) => s.detail?.scripts[scene.id]?.source);
  // Video exported and current: a page without a presenter was left that way on purpose.
  const done = useEditor((s) => isProjectDone(s.detail));
  const summary = translating && scene.script.status !== "ready" ? { text: t.pageList.translating, tone: "muted" as const } : statusSummary(scene, fields, source, done ? ["avatar"] : []);
  if (!summary) return null;
  const color = summary.tone === "error" ? "text-rose-300" : summary.tone === "warn" ? "text-amber-200" : "text-neutral-400";
  return <p className={`mt-1 text-xs leading-snug ${color}`}>{summary.text}</p>;
}

/** Legend shown under the page list. */
export function StatusLegend() {
  const statuses: DerivedStatus[] = ["ready", "generating", "stale", "failed", "missing"];
  return (
    <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-neutral-400">
      <span>{STATUS_FIELDS.map((f) => `${t.status[f].slice(0, 1)}＝${t.status[f]}`).join("　")}</span>
      {statuses.map((s) => (
        <span key={s} className="inline-flex items-center gap-1">
          <span className={`inline-block size-3 rounded-sm border ${chipClass[s]}`} aria-hidden />
          {t.status[s]}
        </span>
      ))}
      <span className="inline-flex items-center gap-1">
        <span className="inline-block size-3 rounded-sm border border-dashed border-neutral-600 opacity-60" aria-hidden />
        {t.status.unused}
      </span>
    </div>
  );
}

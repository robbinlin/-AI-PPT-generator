import { t } from "../i18n";
import { confirmAction } from "../store/confirmStore";

/**
 * Edits that are not saved automatically register here (the glossary editor, subtitle
 * corrections), so switching tabs or leaving the editor asks before throwing them away.
 *
 * - `scope: "tab"`: kept in a panel, lost when the right panel switches tabs (the glossary).
 *   Leaving the editor asks about these too.
 * - `scope: "leave"`: kept by the editor itself (subtitle corrections, script drafts), only lost
 *   when leaving the editor or closing the window.
 *
 * The message can be a function: it is worked out when asking, so it never names something that
 * has been saved since it was registered.
 */
export type UnsavedScope = "tab" | "leave";
type Message = string | (() => string | null);

interface Entry {
  message: Message;
  scope: UnsavedScope;
  /** Throws the edits away once the user agreed to discard them. */
  onDiscard?: () => void;
}

// Kept on globalThis: the guard must be one register even if the module is loaded twice
// (a dev-server reload can leave the panel and the editor page holding different copies).
const store = globalThis as typeof globalThis & { __lvsUnsavedEntries?: Map<string, Entry> };
const unsaved = (store.__lvsUnsavedEntries ??= new Map<string, Entry>());

/** `message` names what would be lost; null clears it. */
export function setUnsaved(key: string, message: Message | null, options: { scope?: UnsavedScope; onDiscard?: () => void } = {}): void {
  if (message) unsaved.set(key, { message, scope: options.scope ?? "tab", ...(options.onDiscard ? { onDiscard: options.onDiscard } : {}) });
  else unsaved.delete(key);
}

function current(scope: UnsavedScope, only?: readonly string[]): Array<[string, Entry, string]> {
  const out: Array<[string, Entry, string]> = [];
  for (const [key, entry] of unsaved) {
    if (only && !only.includes(key)) continue;
    if (scope === "tab" && entry.scope !== "tab") continue;
    const text = typeof entry.message === "function" ? entry.message() : entry.message;
    if (text) out.push([key, entry, text]);
  }
  return out;
}

/** Whether anything would be lost by `scope` (default: leaving the editor). */
export function hasUnsaved(scope: UnsavedScope = "leave"): boolean {
  return current(scope).length > 0;
}

/**
 * Resolves true when nothing would be lost (by switching a tab, or by leaving: `scope`) or the
 * user agrees to discard it. `only` limits the question to some keys (a panel's own cancel).
 */
export async function confirmDiscard(scope: UnsavedScope = "tab", only?: readonly string[]): Promise<boolean> {
  const lost = current(scope, only);
  if (lost.length === 0) return true;
  const ok = await confirmAction({
    title: t.unsaved.title,
    lines: lost.map(([, , text]) => text),
    confirmLabel: t.unsaved.discard,
    danger: true,
  });
  if (ok) {
    for (const [key, entry] of lost) {
      entry.onDiscard?.();
      // A fixed message describes edits that are gone now; a worked-out one stays registered
      // (it answers for itself next time).
      if (typeof entry.message === "string") unsaved.delete(key);
    }
  }
  return ok;
}

import { useCallback, useEffect, useId, useRef, useState, type CSSProperties } from "react";
import type { DraggableAttributes, DraggableSyntheticListeners } from "@dnd-kit/core";
import { avatarInVideo, type Scene, type Slide } from "@lvs/shared";
import { Eye, EyeOff, GripVertical, ImageOff, MoreHorizontal, UserRound, UserRoundX, Volume2, VolumeX } from "lucide-react";
import { fmt, t } from "../../i18n";
import { firstLine } from "../../lib/scenes";
import { useMenuFocus } from "../../hooks/useMenuFocus";
import { useEditor } from "../../store/editorStore";
import { StatusDots, StatusSummary } from "./StatusDots";

export interface PageListItemProps {
  slide: Slide;
  scene: Scene | undefined;
  /** Display position, 1-based. */
  position: number;
  scriptText: string;
  thumbnailUrl: string | undefined;
  selected: boolean;
  onSelect: () => void;
  onToggleHidden: () => void;
  onToggleMuted: () => void;
  /** 「只在指定頁面」: puts the presenter on this page, or takes it off. */
  onTogglePresenter?: () => void;
  /** Sortable wiring from dnd-kit; omitted in static renders. */
  dragAttributes?: DraggableAttributes;
  dragListeners?: DraggableSyntheticListeners;
  style?: CSSProperties;
  setNodeRef?: (el: HTMLElement | null) => void;
  dragging?: boolean;
}

export function PageListItem(props: PageListItemProps) {
  const uid = useId();
  const { slide, scene, position, scriptText, thumbnailUrl, selected, dragging = false } = props;
  const [menuOpen, setMenuOpen] = useState(false);
  const closeMenu = useCallback(() => setMenuOpen(false), []);
  // Only this page re-renders while its script is typed (the list itself doesn't follow drafts).
  const draft = useEditor((s) => (scene ? s.drafts[scene.id] : undefined));
  const line = firstLine(draft ?? scriptText);
  const muted = scene?.muted ?? false;
  // The project puts the presenter on chosen pages only: each page says whether it is one of them.
  const chosenPages = useEditor((s) => !!s.detail && avatarInVideo(s.detail.project.settings.avatar) && s.detail.project.settings.avatar.pages === "chosen");
  const presenterHere = chosenPages && !!scene?.presenter && !slide.hidden && !muted;

  return (
    <li
      ref={props.setNodeRef}
      style={props.style}
      data-scene-id={scene?.id}
      aria-current={selected ? "true" : undefined}
      className={`group relative rounded-lg border p-2 transition-colors ${
        selected ? "border-accent-500 bg-accent-500/10" : "border-transparent hover:bg-neutral-800/60"
      } ${dragging ? "z-10 opacity-80 shadow-xl" : ""}`}
      onContextMenu={(e) => {
        e.preventDefault();
        setMenuOpen(true);
      }}
    >
      <button
        type="button"
        className="block w-full text-left"
        // Roving focus: only the current page is a Tab stop; ↑／↓ move between pages.
        tabIndex={selected ? 0 : -1}
        data-page-button
        onClick={props.onSelect}
        // Name = 「第 N 頁」 (+ 已隱藏／靜音); the script line and status are its description, so a
        // screen reader hears them too instead of only the page number.
        aria-labelledby={`${uid}-name`}
        aria-describedby={`${uid}-desc`}
      >
        <span id={`${uid}-name`} className="sr-only">
          {[fmt(t.editor.pageOf, { n: position }), slide.hidden ? t.pageList.hidden : "", muted ? t.pageList.muted : ""].filter(Boolean).join("，")}
        </span>
        <div className={`relative aspect-video overflow-hidden rounded-md bg-neutral-800 ${slide.hidden ? "opacity-40" : ""}`}>
          {thumbnailUrl ? (
            <img src={thumbnailUrl} alt="" className="size-full object-cover" draggable={false} />
          ) : (
            <div className="flex size-full items-center justify-center">
              <ImageOff className="size-5 text-neutral-600" aria-hidden />
            </div>
          )}
          <span aria-hidden className="absolute top-1 left-1 rounded on-dark bg-black/70 px-1.5 py-0.5 text-xs font-semibold text-white">
            P{position}
          </span>
          <span className="absolute top-1 right-1 flex gap-1">
            {slide.hidden && (
              <span title={t.pageList.hidden} className="rounded on-dark bg-black/70 p-0.5">
                <EyeOff className="size-3 text-neutral-200" aria-label={t.pageList.hidden} />
              </span>
            )}
            {muted && (
              <span title={t.pageList.muted} className="rounded on-dark bg-black/70 p-0.5">
                <VolumeX className="size-3 text-neutral-200" aria-label={t.pageList.muted} />
              </span>
            )}
            {presenterHere && (
              <span title={t.pageList.presenterHere} className="rounded on-dark bg-accent-600/90 p-0.5" data-testid="presenter-here">
                <UserRound className="size-3 text-white" aria-label={t.pageList.presenterHere} />
              </span>
            )}
          </span>
        </div>
        <span id={`${uid}-desc`} className="block">
        <p className={`mt-1.5 line-clamp-2 text-xs leading-snug [@media(max-height:800px)]:line-clamp-1 ${line ? "text-neutral-300" : "text-neutral-400 italic"}`}>
          {line || t.pageList.noScript}
        </p>
        {scene && <StatusSummary scene={scene} />}
        </span>
      </button>
      <div className="mt-1.5 flex items-center justify-between">
        {scene ? <StatusDots scene={scene} /> : <span />}
        <div className="flex items-center gap-0.5 opacity-60 group-hover:opacity-100">
          <button
            type="button"
            // 「第 2 頁的動作」: with one per page, a screen reader must hear which page.
            aria-label={fmt(t.pageList.actionsFor, { n: position })}
            title={t.pageList.actions}
            tabIndex={selected ? 0 : -1}
            className="rounded p-0.5 text-neutral-400 hover:bg-neutral-700 hover:text-neutral-100"
            onClick={() => setMenuOpen((v) => !v)}
          >
            <MoreHorizontal className="size-3.5" aria-hidden />
          </button>
          <button
            type="button"
            aria-label={fmt(t.pageList.dragFor, { n: position })}
            title={t.pageList.dragHandle}
            className="cursor-grab touch-none rounded p-0.5 text-neutral-400 hover:bg-neutral-700 hover:text-neutral-100 active:cursor-grabbing"
            {...props.dragAttributes}
            {...props.dragListeners}
            tabIndex={selected ? 0 : -1}
          >
            <GripVertical className="size-3.5" aria-hidden />
          </button>
        </div>
      </div>
      {menuOpen && (
        <PageMenu
          hidden={slide.hidden}
          muted={muted}
          canMute={scene !== undefined}
          presenter={chosenPages && scene && props.onTogglePresenter ? !!scene.presenter : undefined}
          onClose={closeMenu}
          onToggleHidden={props.onToggleHidden}
          onToggleMuted={props.onToggleMuted}
          onTogglePresenter={props.onTogglePresenter}
        />
      )}
    </li>
  );
}

interface PageMenuProps {
  hidden: boolean;
  muted: boolean;
  canMute: boolean;
  /** Undefined unless the project puts the presenter on chosen pages only. */
  presenter?: boolean;
  onClose: () => void;
  onToggleHidden: () => void;
  onToggleMuted: () => void;
  onTogglePresenter?: () => void;
}

function PageMenu({ hidden, muted, canMute, presenter, onClose, onToggleHidden, onToggleMuted, onTogglePresenter }: PageMenuProps) {
  const ref = useRef<HTMLDivElement>(null);
  useMenuFocus(true, ref, onClose);
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onClose();
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const item =
    "flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-neutral-200 hover:bg-neutral-700 disabled:opacity-40";
  return (
    <div
      ref={ref}
      role="menu"
      className="absolute right-2 bottom-8 z-20 w-40 overflow-hidden rounded-md border border-neutral-700 bg-neutral-800 py-1 shadow-xl"
    >
      <button
        type="button"
        role="menuitem"
        className={item}
        onClick={() => {
          onToggleHidden();
          onClose();
        }}
      >
        {hidden ? <Eye className="size-3.5" aria-hidden /> : <EyeOff className="size-3.5" aria-hidden />}
        {hidden ? t.pageList.unhide : t.pageList.hide}
      </button>
      <button
        type="button"
        role="menuitem"
        className={item}
        disabled={!canMute}
        onClick={() => {
          onToggleMuted();
          onClose();
        }}
      >
        {muted ? <Volume2 className="size-3.5" aria-hidden /> : <VolumeX className="size-3.5" aria-hidden />}
        {muted ? t.pageList.unmute : t.pageList.mute}
      </button>
      {presenter !== undefined && (
        <button
          type="button"
          role="menuitem"
          className={item}
          data-testid="toggle-presenter"
          onClick={() => {
            onTogglePresenter?.();
            onClose();
          }}
        >
          {presenter ? <UserRoundX className="size-3.5" aria-hidden /> : <UserRound className="size-3.5" aria-hidden />}
          {presenter ? t.pageList.presenterOff : t.pageList.presenterOn}
        </button>
      )}
    </div>
  );
}

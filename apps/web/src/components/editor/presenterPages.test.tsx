import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectDetail } from "@lvs/shared";
import { MemoryRouter } from "react-router";
import { ApiProvider, makeEnv } from "../../api/context";
import { MockApiClient } from "../../api/mock";
import { fmt, t } from "../../i18n";
import { editorStore } from "../../store/editorStore";
import { makeDetail, makeRevision, testId } from "../../test/fixtures";
import { PageList } from "./PageList";
import { buildSteps } from "./StepBar";
import { StudioPanel } from "./StudioPanel";

/**
 * 「人像只在指定頁面」: four narrated pages, the presenter on pages 1 and 4 only. Page 1 has its
 * clip; page 4 does not yet. Pages 2 and 3 are narration only.
 */
function chosenPages(): ProjectDetail {
  const detail = makeDetail(4);
  detail.project.settings.avatar = { ...detail.project.settings.avatar, enabled: true, pages: "chosen" };
  for (const s of detail.scenes) {
    s.script = { status: "ready" };
    s.audio = { status: "ready", assetId: testId() };
    s.subtitle = { status: "ready" };
    detail.scripts[s.id] = makeRevision(s.id, `第 ${s.index + 1} 頁講稿`);
  }
  detail.scenes[0]!.presenter = true;
  detail.scenes[0]!.avatar = { status: "ready", assetId: testId() };
  detail.scenes[3]!.presenter = true;
  return detail;
}

afterEach(() => editorStore.getState().reset());

describe("presenter on chosen pages only", () => {
  it("counts only the chosen pages as presenter work", () => {
    const { steps, next } = buildSteps(chosenPages());
    const avatar = steps.find((s) => s.id === "avatar")!;
    expect(avatar.count).toEqual({ done: 1, total: 2 });
    expect(next?.id).toBe("avatar");
    // Both chosen pages made: nothing left before the export, though pages 2 and 3 have no clip.
    const done = chosenPages();
    done.scenes[3]!.avatar = { status: "ready", assetId: testId() };
    const after = buildSteps(done);
    expect(after.steps.find((s) => s.id === "avatar")!.done).toBe(true);
    expect(after.next?.id).toBe("export");
  });

  it("skips the presenter step while no page is chosen", () => {
    const detail = chosenPages();
    for (const s of detail.scenes) s.presenter = false;
    const { steps, next } = buildSteps(detail);
    expect(steps.find((s) => s.id === "avatar")!.skipped).toBe(true);
    expect(next?.id).toBe("export");
  });

  it("marks the chosen pages in the page list and switches a page from its menu", async () => {
    const user = userEvent.setup();
    editorStore.getState().load(chosenPages());
    const actions = { reorder: vi.fn(async () => undefined), setHidden: vi.fn(async () => undefined), updateScene: vi.fn(async () => true) };
    render(
      <ApiProvider env={makeEnv(new MockApiClient({ seed: false }), "requested", "http://test")}>
        <PageList actions={actions} />
      </ApiProvider>,
    );
    const items = screen.getAllByRole("listitem").filter((li) => li.hasAttribute("data-scene-id")) as HTMLElement[];
    const status = (li: HTMLElement) => li.querySelector('[data-field="avatar"]')?.getAttribute("data-status");
    // Pages 2 and 3 have no presenter to make: 未使用, not 尚未產生.
    expect(items.map(status)).toEqual(["ready", "unused", "unused", "missing"]);
    expect(items.map((li) => !!within(li).queryByTestId("presenter-here"))).toEqual([true, false, false, true]);

    await user.click(within(items[1]!).getByRole("button", { name: fmt(t.pageList.actionsFor, { n: 2 }) }));
    await user.click(screen.getByRole("menuitem", { name: t.pageList.presenterOn }));
    const scenes = editorStore.getState().detail!.scenes;
    expect(actions.updateScene).toHaveBeenCalledWith(scenes[1]!.id, { presenter: true });
    await user.click(within(items[0]!).getByRole("button", { name: fmt(t.pageList.actionsFor, { n: 1 }) }));
    await user.click(screen.getByRole("menuitem", { name: t.pageList.presenterOff }));
    expect(actions.updateScene).toHaveBeenCalledWith(scenes[0]!.id, { presenter: false });
  });

  it("does not offer the per-page switch while the presenter is on every page", async () => {
    const user = userEvent.setup();
    const detail = chosenPages();
    detail.project.settings.avatar.pages = "all";
    editorStore.getState().load(detail);
    const actions = { reorder: vi.fn(async () => undefined), setHidden: vi.fn(async () => undefined), updateScene: vi.fn(async () => true) };
    render(
      <ApiProvider env={makeEnv(new MockApiClient({ seed: false }), "requested", "http://test")}>
        <PageList actions={actions} />
      </ApiProvider>,
    );
    const first = screen.getAllByRole("listitem").filter((li) => li.hasAttribute("data-scene-id"))[0] as HTMLElement;
    expect(within(first).queryByTestId("presenter-here")).toBeNull();
    await user.click(within(first).getByRole("button", { name: fmt(t.pageList.actionsFor, { n: 1 }) }));
    expect(screen.queryByTestId("toggle-presenter")).toBeNull();
  });

  it("the studio panel shows the choice, toggles a page and offers the quick picks", async () => {
    const user = userEvent.setup();
    editorStore.getState().load(chosenPages());
    const actions = {
      updateProject: vi.fn(async () => true),
      changeSettings: vi.fn(async () => true),
      updateScene: vi.fn(async () => true),
      setPresenterPages: vi.fn(async () => true),
    };
    render(
      <ApiProvider env={makeEnv(new MockApiClient({ seed: false }), "requested", "http://test")}>
        <MemoryRouter>
          <StudioPanel actions={actions} />
        </MemoryRouter>
      </ApiProvider>,
    );
    const scenes = editorStore.getState().detail!.scenes;
    expect(screen.getByTestId("presenter-pages-count")).toHaveTextContent(fmt(t.studio.presenterCount, { n: 2, total: 4, pages: "1、4" }));
    const chips = within(screen.getByTestId("presenter-page-chips")).getAllByRole("button");
    expect(chips.map((c) => c.getAttribute("aria-pressed"))).toEqual(["true", "false", "false", "true"]);
    await user.click(chips[2]!);
    expect(actions.updateScene).toHaveBeenCalledWith(scenes[2]!.id, { presenter: true });
    await user.click(screen.getByRole("button", { name: t.studio.presenterFirst }));
    expect(actions.setPresenterPages).toHaveBeenCalledWith([scenes[0]!.id]);
    await user.click(screen.getByRole("button", { name: t.studio.presenterFirstLast }));
    expect(actions.setPresenterPages).toHaveBeenCalledWith([scenes[0]!.id, scenes[3]!.id]);
    // Back to every page: a settings change, the marks themselves are kept.
    await user.click(within(screen.getByTestId("presenter-pages-mode")).getByRole("radio", { name: t.studio.presenterAll }));
    expect(actions.changeSettings).toHaveBeenCalledWith({ avatar: expect.objectContaining({ pages: "all" }) }, "none");
  });
});

describe("mock API", () => {
  it("starts 「只在指定頁面」 from the pages that already have a clip", async () => {
    const api = new MockApiClient({ seed: true, latencyMs: 0 });
    const [project] = await api.listProjects();
    if (!project) throw new Error("seed");
    let detail = await api.getProject(project.id);
    const withClip = detail.scenes.filter((s) => !!s.avatar.assetId).map((s) => s.id);
    await api.updateProject(project.id, { settings: { avatar: { pages: "chosen" } } });
    detail = await api.getProject(project.id);
    expect(detail.scenes.filter((s) => s.presenter).map((s) => s.id)).toEqual(withClip);
    const first = detail.scenes[0]!;
    const changed = await api.setPresenterPages(project.id, [first.id]);
    expect((await api.getProject(project.id)).scenes.filter((s) => s.presenter).map((s) => s.id)).toEqual([first.id]);
    expect(changed.every((s) => s.presenter === (s.id === first.id))).toBe(true);
  });
});

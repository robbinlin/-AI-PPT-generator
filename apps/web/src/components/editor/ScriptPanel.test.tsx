import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiProvider, makeEnv } from "../../api/context";
import { MockApiClient } from "../../api/mock";
import { fmt, t } from "../../i18n";
import { editorStore, unsavedSubtitlePages } from "../../store/editorStore";
import { makeDetail, makeJob, makeRevision } from "../../test/fixtures";
import { ScriptPanel, SubtitleEditor } from "./ScriptPanel";

const env = () => makeEnv(new MockApiClient({ seed: false }), "requested", "http://test");
const actions = { enqueue: vi.fn(), saveScript: vi.fn(), saveSubtitle: vi.fn(), updateScene: vi.fn() } as never;

beforeEach(() => editorStore.getState().reset());

describe("ScriptPanel while a paid job covers the page", () => {
  it("warns before editing a page a running speech job is voicing", () => {
    const detail = makeDetail();
    const page = detail.scenes[0]!;
    detail.activeJobs = [makeJob(detail.project.id, { type: "synthesize_speech", status: "running", payload: { type: "synthesize_speech", force: false, sceneIds: [page.id] } as never })];
    editorStore.getState().load(detail);
    editorStore.getState().select(page.id);
    render(
      <ApiProvider env={env()}>
        <ScriptPanel actions={actions} />
      </ApiProvider>,
    );
    expect(screen.queryByTestId("edit-warning")).toBeNull();
    fireEvent.focus(screen.getByRole("textbox", { name: fmt(t.script.heading, { n: 1 }) }));
    expect(screen.getByTestId("edit-warning")).toHaveTextContent(fmt(t.script.editWarnJob, { job: t.jobs.types.synthesize_speech }));
  });

  it("says nothing for a speech job on other pages", () => {
    const detail = makeDetail();
    const [page, other] = detail.scenes;
    detail.activeJobs = [makeJob(detail.project.id, { type: "synthesize_speech", status: "running", payload: { type: "synthesize_speech", force: false, sceneIds: [other!.id] } as never })];
    editorStore.getState().load(detail);
    editorStore.getState().select(page!.id);
    render(
      <ApiProvider env={env()}>
        <ScriptPanel actions={actions} />
      </ApiProvider>,
    );
    fireEvent.focus(screen.getByRole("textbox", { name: fmt(t.script.heading, { n: 1 }) }));
    expect(screen.queryByTestId("edit-warning")).toBeNull();
  });
});

describe("SubtitleEditor", () => {
  it("keeps a correction when a new revision of the page arrives and when it is unmounted", () => {
    const detail = makeDetail();
    const page = detail.scenes[0]!;
    editorStore.getState().load(detail);
    const onSave = vi.fn(async () => true);
    const view = render(<SubtitleEditor sceneId={page.id} revision={detail.scripts[page.id]!} locked={false} onSave={onSave} />);
    fireEvent.change(screen.getByTestId("subtitle-text"), { target: { value: "改正的字幕" } });
    expect(unsavedSubtitlePages(editorStore.getState())).toEqual([1]);

    // The page's script was saved again meanwhile: same editor, newer revision.
    const newer = makeRevision(page.id, "新講稿", 2, "user");
    act(() => editorStore.getState().applyEvent({ kind: "script", script: newer }));
    view.rerender(<SubtitleEditor sceneId={page.id} revision={newer} locked={false} onSave={onSave} />);
    expect(screen.getByTestId("subtitle-text")).toHaveValue("改正的字幕");
    expect(screen.getByTestId("subtitle-rebased")).toBeInTheDocument();

    // Another page or tab (unmount) and back: still there.
    view.unmount();
    render(<SubtitleEditor sceneId={page.id} revision={newer} locked={false} onSave={onSave} />);
    expect(screen.getByTestId("subtitle-text")).toHaveValue("改正的字幕");
  });

  it("drops the correction once saved", async () => {
    const detail = makeDetail();
    const page = detail.scenes[0]!;
    editorStore.getState().load(detail);
    const onSave = vi.fn(async () => true);
    render(<SubtitleEditor sceneId={page.id} revision={detail.scripts[page.id]!} locked={false} onSave={onSave} />);
    fireEvent.change(screen.getByTestId("subtitle-text"), { target: { value: "改正的字幕" } });
    await act(async () => void fireEvent.click(screen.getByTestId("save-subtitle")));
    expect(onSave).toHaveBeenCalledWith("改正的字幕");
    expect(editorStore.getState().subtitleDrafts).toEqual({});
  });
});

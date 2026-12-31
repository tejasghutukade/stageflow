// @vitest-environment happy-dom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RunDetail, StageSnapshot } from "../../api";
import { createHttpSource } from "../../catalog/httpSource";
import { createRunCatalog } from "../../catalog/runCatalog";
import { RunCatalogProvider } from "../../catalog/useRunCatalog";
import { RunDetailPageRedesign } from "../../pages/runDetail/RunDetailPageRedesign";
import { RunArtifactsPanel } from "./RunArtifactsPanel";

// The answer panel re-registers its actions on every render, which never lets `act` settle.
vi.mock("../gate/GateAnswerPanel", () => ({ GateAnswerPanel: () => null }));

const draft = "stages/draft/attempts/1/artifacts/draft.txt";

const stage: StageSnapshot = {
  stage_id: "draft",
  status: "waiting_for_input",
  attempt_count: 1,
  artifacts: [],
  envelope: null,
  events: [],
  pending_prompt: { kind: "artifact_backed", id: "p", message: "Approve the draft?", artifacts: [draft] },
};

const run = {
  run_id: "run-1",
  pipeline_id: "pipe",
  status: "running",
  created_at: "2026-08-18T00:00:00.000Z",
  task_yaml: "goal: test",
  waiting_stage_id: "draft",
  stages: [stage],
  pipeline_track: { nodes: [], edges: [] },
  feedback_loops: [],
} as RunDetail;

let root: Root | null = null;

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://host");
      if (url.pathname === "/api/runs/run-1/artifact") {
        return url.searchParams.get("path") === draft
          ? new Response("The weekend announcement")
          : new Response(JSON.stringify({ error: "Artifact not found" }), { status: 404 });
      }
      if (url.pathname === "/api/runs/run-1") return new Response(JSON.stringify(run));
      return new Response("{}", { status: 503 });
    }),
  );
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

async function mount(element: ReactElement): Promise<() => string> {
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root?.render(element));
  return () => container.textContent ?? "";
}

const panel = (initialPath: string) =>
  createElement(RunArtifactsPanel, { runId: "run-1", run, stage, initialPath });

const noop = () => undefined;

describe("artifacts with an empty stage list", () => {
  it("opens a given path the Host can serve", async () => {
    const text = await mount(panel(draft));
    await vi.waitFor(() => expect(text()).toContain("The weekend announcement"));
    expect(text()).not.toContain("File not found");
  });

  it("says the file is not found when the Host cannot serve it", async () => {
    const text = await mount(panel("stages/draft/ghost.txt"));
    await vi.waitFor(() => expect(text()).toContain("File not found"));
    expect(text()).toContain("stages/draft/ghost.txt");
  });

  it.each([
    [draft, "The weekend announcement"],
    ["nobody/ghost.txt", "File not found"],
  ])("shows %s with the gate when the run page is opened on its link", async (path, shown) => {
    const text = await mount(
      createElement(
        RunCatalogProvider,
        { catalog: createRunCatalog({ source: createHttpSource() }) } as never,
        createElement(RunDetailPageRedesign, {
          runId: "run-1",
          view: { kind: "artifact", path },
          onBack: noop,
          onReran: noop,
          onOpenStream: noop,
          onOpenArtifact: noop,
          onOpenEnvelope: noop,
        }),
      ),
    );
    await vi.waitFor(() => expect(text()).toContain(shown));
    expect(text()).toContain("is asking you");
    expect(text()).toContain("Accept");
    expect(text()).not.toContain("Select a stage to view the transcript");
  });

  // happy-dom does no layout, so this checks the rules that keep the buttons in view.
  it("pins the gate's buttons when the Artifacts tab is opened by hand", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ height: 700 } as DOMRect);
    const text = await mount(
      createElement(
        RunCatalogProvider,
        { catalog: createRunCatalog({ source: createHttpSource() }) } as never,
        createElement(RunDetailPageRedesign, {
          runId: "run-1",
          view: { kind: "stream", stageId: "draft" },
          onBack: noop,
          onReran: noop,
          onOpenStream: noop,
          onOpenArtifact: noop,
          onOpenEnvelope: noop,
        }),
      ),
    );
    await vi.waitFor(() => expect(text()).toContain("Accept"));
    const button = (label: string) =>
      [...document.querySelectorAll("button")].find((b) => b.textContent?.startsWith(label))!;
    await act(async () => button("Artifacts").click());
    expect(button("Accept").closest(".sticky")).not.toBeNull();
    const work = document.querySelector<HTMLElement>(".pane")!.lastElementChild as HTMLElement;
    expect(work.style.height).toBe("560px");
  });
});

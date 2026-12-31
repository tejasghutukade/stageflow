// @vitest-environment happy-dom
import { readdirSync, readFileSync } from "node:fs";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemorySource } from "./catalog/memorySource";
import { createRunCatalog } from "./catalog/runCatalog";
import { RunCatalogContext } from "./catalog/useRunCatalog";
import { setHostInfoForTests } from "./hostInfo";
import { setOneProjectForTests } from "./hostPlaces";
import type { FunctionDetail } from "./api/functions";
import { mergePipelineDirectoryOptionsWithCatalogRoots } from "./redesign/catalog/catalogStageModel";
import { editorReadOnlyNotice, editorSaveLabel } from "./redesign/editor/editorHeaderModel";
import { createReadOnlyCopy } from "./redesign/editor/pipelineEditorModel";
import { ConfigTab } from "./redesign/evals/results/ConfigTab";
import { fixtureRun } from "./redesign/evals/results/fixtures";
import { FunctionEditorPage } from "./redesign/functions/FunctionEditorPage";
import { FunctionsDirectoryPage } from "./redesign/functions/FunctionsDirectoryPage";
import { RunCatalogSnapshotDialog } from "./redesign/runs/RunCatalogSnapshotDialog";
import { useSavePlan } from "./redesign/workshop/save/useSavePlan";
import { ArtifactsPageView } from "./redesign/artifacts/ArtifactsPage";
import { DEFAULT_ARTIFACT_LIST_FILTERS, type ArtifactListRow } from "./redesign/artifacts/artifactsPageModel";
import { NewStageDialog } from "./redesign/catalog/NewStageDialog";
import { PipelinesInspector } from "./redesign/pipelines/PipelinesInspector";
import { buildPipelineListView } from "./redesign/pipelines/pipelineViews";
import { StartRunDialog } from "./redesign/startRun/StartRunDialog";
import { TaskFormDialog } from "./redesign/tasks/TaskFormDialog";
import { SaveToCatalogDialogV2 } from "./redesign/workshop/save/SaveToCatalogDialogV2";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT = "/srv/acme-project";
const PATH = "flows/nightly.pipeline.yaml";
const TASK_PATH = "tasks/nightly.task.yaml";
const pipeline = { path: PATH, id: "nightly", stages: [{ id: "work" }], project_root: PROJECT };

let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  setHostInfoForTests(null);
  setOneProjectForTests(null);
  vi.unstubAllGlobals();
});

const SNAPSHOT = {
  ok: true,
  run_id: "r1",
  kind: "inline",
  catalog_revision: null,
  entry: "pipelines/nightly.pipeline.yaml",
  files: [{ path: "pipelines/nightly.pipeline.yaml", content: "id: nightly", sha256: "x", disk_status: "missing" }],
  save_available: true,
  default_save_paths: { pipeline_path: "pipelines/nightly.pipeline.yaml", task_path: "tasks/nightly.task.yaml" },
};
const USAGES = [{ kind: "stage", path: "workshop/flow/work.yaml" }];

function host(options: { oneProject: boolean; fileChoice: boolean }): void {
  setOneProjectForTests(options.oneProject);
  setHostInfoForTests({
    hosted: false,
    managed: false,
    publicUrl: null,
    publicChatUrl: null,
    capabilities: [
      { id: "provider_setup", available: false, reason: "disabled_by_host" },
      { id: "file_choice", available: options.fileChoice },
    ],
  });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/catalog-snapshot")) return Response.json(SNAPSHOT);
    if (url.startsWith("/api/functions/score") && init?.method === "DELETE") {
      return Response.json({ code: "function.in_use", error: "In use", usages: USAGES }, { status: 409 });
    }
    if (url.startsWith("/api/tasks")) return Response.json({ tasks: [{ path: TASK_PATH, id: "nightly", goal: "Do it", project_root: PROJECT }] });
    if (url.startsWith("/api/pipelines")) return Response.json({ pipelines: [pipeline] });
    if (url.startsWith("/api/catalog/roots")) {
      return Response.json({ roots: [{ project_root: PROJECT, kind: "registered", label: "acme-project", read_only: false, available: true }] });
    }
    if (url.startsWith("/api/catalog/validate")) return Response.json({ ok: true, findings: [], summary: { errors: 0, warnings: 0 } });
    return Response.json({}, { status: 404 });
  }));
}

const noop = () => undefined;

const saveDialog = () =>
  createElement(SaveToCatalogDialogV2, {
    open: true,
    draft: { pipeline: { id: "nightly", stages: [] } },
    catalogRoots: [{ value: PROJECT, label: "acme-project" }],
    initialCatalogRoot: PROJECT,
    folderOptions: [{ value: "flows", label: "flows" }],
    initialFolder: "flows",
    initialPipelineId: "nightly",
    mode: "create",
    plan: { pipelinePath: PATH, directory: "flows", pipelineIdTaken: false, files: [{ path: PATH, kind: "pipeline", action: "new", added: 3, removed: 0 }] },
    planLoading: false,
    validation: null,
    saving: false,
    onChangeDestination: noop,
    onSave: noop,
    onCancel: noop,
    onFixInWorkshop: noop,
  });

const artifactRow: ArtifactListRow = {
  key: "k",
  title: "Report",
  kind: "static.markdown",
  kindLabel: "Markdown",
  ownerLabel: "run",
  ownerPath: null,
  runId: null,
  runLabel: "",
  updatedLabel: "now",
  expired: false,
  expiredReason: null,
  statusPill: { label: "available", variant: "ok" } as ArtifactListRow["statusPill"],
  expiryNote: null,
  unregistered: false,
  projectId: PROJECT,
  projectLabel: "acme-project",
  showProject: true,
  detailPath: "#/artifacts",
};

const artifacts = () =>
  createElement(ArtifactsPageView, {
    rows: [artifactRow],
    error: null,
    loading: false,
    scopeOptions: [{ id: PROJECT, label: "acme-project" }],
    scopeId: PROJECT,
    filters: DEFAULT_ARTIFACT_LIST_FILTERS,
    onFiltersChange: noop,
    showLoadMore: false,
    tabCounts: { all: 1, live: 0, static: 1, session: 0 },
  });

const inspector = () => {
  // Two roots in the listing keep the basename on the row, as a stale item from another project would.
  const view = buildPipelineListView({ pipelines: [pipeline] });
  return createElement(PipelinesInspector, {
    row: view.rows[0]!,
    catalogFailed: false,
    onOpenEditor: noop,
    onRun: noop,
  } as never);
};

const fn: FunctionDetail = {
  id: "score",
  name: "Score",
  description: null,
  kind: "verification",
  revision: 2,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  issues: [],
  definition: { id: "score", name: "Score", kind: "verification", source: "export default 1;", timeout_ms: 1000, capabilities: [], bindings: [] },
  yaml: null,
  sourceHash: "abc",
  contractVersion: 1,
  path: "functions/score.function.js",
  format: "js",
};

/** Every place in the console that can show a project or a file, each as a Host with one project renders it. */
const PLACES: Record<string, () => ReactElement> = {
  "Save dialog": saveDialog,
  "Artifacts page": artifacts,
  "Pipeline inspector": inspector,
  "New task dialog": () => createElement(TaskFormDialog, { open: true, mode: "create", onClose: noop, onSaved: noop }),
  "New stage dialog": () => createElement(NewStageDialog, { open: true, onClose: noop }),
  "Start a run dialog": () => createElement(StartRunDialog, { open: true, onClose: noop, onStarted: noop }),
  "Function editor": () => createElement(FunctionEditorPage, { functionId: "score", loaded: fn }),
  "New function": () => createElement(FunctionEditorPage, { creating: true }),
  "Run snapshot dialog": () => createElement(RunCatalogSnapshotDialog, { run: { run_id: "r1" } as never, onClose: noop }),
  "Eval config tab": () =>
    createElement(ConfigTab, { run: fixtureRun(), previousRun: null, onCompare: noop, onRerun: noop, rerunBusy: false, rerunError: null }),
};

async function click(label: string): Promise<void> {
  const button = [...document.body.querySelectorAll("button")].find(
    (node) => node.textContent?.trim() === label || node.getAttribute("aria-label") === label,
  );
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
  for (let i = 0; i < 5; i += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

const bodyText = () => document.body.textContent + [...document.body.querySelectorAll("[title]")].map((n) => n.getAttribute("title")).join(" ");

async function render(element: ReactElement): Promise<string> {
  const catalog = createRunCatalog({ source: createMemorySource({ listings: [[]] }), scheduler: { every: () => () => undefined } });
  await catalog.start();
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root!.render(createElement(RunCatalogContext.Provider, { value: catalog }, element)));
  for (let i = 0; i < 5; i += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  const titles = [...document.body.querySelectorAll("[title], [aria-label]")].map((node) => `${node.getAttribute("title")} ${node.getAttribute("aria-label")}`);
  return `${document.body.textContent} ${titles.join(" ")}`;
}

const PROJECT_WORDS = /acme-project|Save to\b(?! catalog)|Catalog root|Project:/;
const FILE_WORDS = /\.ya?ml|\.jsonl|\.function\.js|flows\/|tasks\/|functions\/|datasets\/|workshop\/|Copy path|Folder|Directory|Filename|Files to write/;

describe("a Host with one project", () => {
  it.each(Object.keys(PLACES))("%s names no project", async (name) => {
    host({ oneProject: true, fileChoice: true });
    expect(await render(PLACES[name]!())).not.toMatch(PROJECT_WORDS);
  });

  it.each(Object.keys(PLACES))("%s shows no folder or file path when the Host picks them", async (name) => {
    host({ oneProject: true, fileChoice: false });
    const text = await render(PLACES[name]!());
    expect(text).not.toMatch(PROJECT_WORDS);
    expect(text.match(new RegExp(`.{0,60}(${FILE_WORDS.source}).{0,30}`))?.[0]).toBeUndefined();
  });

  it("names no file when deleting a function, or what still uses it", async () => {
    host({ oneProject: true, fileChoice: false });
    await render(PLACES["Function editor"]!());
    await click("Delete function");
    expect(bodyText()).not.toMatch(FILE_WORDS);
    await click("Delete");
    expect(bodyText()).toContain("Still used by 1 place");
    expect(bodyText()).toContain("work");
    expect(bodyText()).not.toMatch(FILE_WORDS);
  });

  it("names no file in the function list's in-use dialog", async () => {
    host({ oneProject: true, fileChoice: false });
    const row = { id: "score", name: "Score", description: null, kind: "verification" as const, revision: 2, issues: [], updatedAt: fn.updatedAt };
    await render(createElement(FunctionsDirectoryPage, { loaded: [row], pendingDeleteId: "score" }));
    await click("Delete");
    expect(bodyText()).toContain("Still in use");
    expect(bodyText()).not.toMatch(FILE_WORDS);
  });

  it("saves a run without asking for file paths", async () => {
    host({ oneProject: true, fileChoice: false });
    await render(PLACES["Run snapshot dialog"]!());
    expect(document.body.querySelectorAll("input")).toHaveLength(0);
    await click("Save as pipeline & task");
    const sent = vi.mocked(fetch).mock.calls.find(([url]) => String(url).endsWith("/save-catalog"));
    expect(JSON.parse(String(sent![1]!.body))).toEqual({});
  });

  it("saves a copy of a read-only pipeline with no folder, and names no project when the name is taken", async () => {
    const create = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 409, error: "taken" })
      .mockResolvedValueOnce({ ok: true });
    const prompt = vi.fn(() => "nightly-2");
    const draft = { pipeline: { id: "nightly", stages: [] } };
    const made = await createReadOnlyCopy({ draft, fileChoice: false, oneProject: false, pipelineFilename: PATH, create, prompt });
    expect(made.draft.pipeline.id).toBe("nightly-2");
    expect(create.mock.calls.map(([input]) => [input.directory, input.pipelineFilename])).toEqual([["", undefined], ["", undefined]]);
    expect(prompt.mock.calls[0]![0 as never]).not.toContain("Workspace");
    expect(editorSaveLabel(true, true, true)).toBe("Save a copy");
    expect(editorReadOnlyNotice(true, true)).not.toContain("Workspace");
  });

  it("offers no read-only root for a new stage", () => {
    const options = mergePipelineDirectoryOptionsWithCatalogRoots(
      [{ ...pipeline, project_root: "/srv/shared" }],
      [
        { project_root: "/srv/shared", kind: "registered", read_only: true },
        { project_root: PROJECT, kind: "registered", read_only: false },
      ],
    );
    expect(options.map((o) => o.project_root)).toEqual([PROJECT]);
  });

  it("drops the name-in-use message once a free name plans", async () => {
    const taken = { ok: false as const, status: 409, error: 'Pipeline name "a" is already in use' };
    const free = { ok: true as const, pipelinePath: PATH, directory: "flows", files: [], pipelineIdTaken: false };
    let plan!: ReturnType<typeof useSavePlan>;
    function Probe() {
      plan = useSavePlan();
      return createElement("p", null, plan.planError ?? "");
    }
    await render(createElement(Probe));
    await act(async () => plan.runPlan(async () => taken));
    expect(document.body.textContent).toContain("already in use");
    await act(async () => plan.runPlan(async () => free));
    expect(document.body.textContent).not.toContain("already in use");
    expect(plan.savePlan?.directory).toBe("flows");
  });

  it("learns from the Host's catalog roots that it has one project", async () => {
    host({ oneProject: false, fileChoice: true });
    setOneProjectForTests(null);
    expect(await render(saveDialog())).not.toMatch(PROJECT_WORDS);
  });

  it("keeps the folder and file list on a Host that offers the choice", async () => {
    host({ oneProject: true, fileChoice: true });
    const text = await render(saveDialog());
    expect(text).toContain("Folder");
    expect(text).toContain("Files to write");
    expect(text).toContain(PATH);
  });

  it("keeps the project choice when there are several", async () => {
    host({ oneProject: false, fileChoice: false });
    const several = createElement(SaveToCatalogDialogV2, {
      ...saveDialog().props,
      catalogRoots: [{ value: PROJECT, label: "acme-project" }, { value: "workspace", label: "Workspace" }],
    });
    expect(await render(several)).toContain("Save to" + "acme-project");
  });

  it("lists every console file that names a project", () => {
    const src = `${process.cwd()}/src/`;
    const naming = /catalogRootBasename|projectLabel\}|rootLabel=|\{rootLabel|projectName\}|showRoot=|projectNames|aria-label="Project"|>Project<|Catalog root<|Project: |\$\{row\.project_root\}|· \$\{o\.project_root\}|"all projects"/;
    const found = readdirSync(`${src}redesign`, { recursive: true, encoding: "utf8" })
      .filter((file) => file.endsWith(".tsx") && !file.includes(".test."))
      .filter((file) => naming.test(readFileSync(`${src}redesign/${file}`, "utf8")))
      .sort();
    // A file added here must hide the project on a Host with one, and be covered above where it can be rendered.
    expect(found).toEqual([
      "artifacts/ArtifactsPage.tsx",
      "catalog/CatalogStagesTab.tsx",
      "catalog/NewStageDialog.tsx",
      "overview/OverviewRedesign.tsx",
      "pipelines/PipelinesInspector.tsx",
      "pipelines/PipelinesList.tsx",
      "pipelines/PipelinesTableRow.tsx",
      "startRun/PipelineRunCard.tsx",
      "startRun/StartRunDialog.tsx",
      "tasks/TaskFormDialog.tsx",
      "tasks/TasksRedesign.tsx",
      "tasks/TasksTableRow.tsx",
    ]);
  });
});

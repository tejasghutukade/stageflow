// @vitest-environment happy-dom
import { act, createElement, createRef, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setHostInfoForTests, type HostAccess } from "./hostInfo";
import { AgentsDirectoryPage } from "./redesign/agents/AgentsDirectoryPage";
import { CatalogHeaderBar } from "./redesign/catalog/CatalogHeaderBar";
import { EvalsEmptyState } from "./redesign/evals/EvalsEmptyState";
import { FunctionsDirectoryPage } from "./redesign/functions/FunctionsDirectoryPage";
import { InboxZero } from "./redesign/inbox/InboxZero";
import { CardsSection, CoverPanel } from "./redesign/memories/MemoryDetailParts";
import { NeedsYouCard } from "./redesign/overview/OverviewCards";
import { PipelineEditorHeader } from "./redesign/editor/PipelineEditorHeader";
import { TriggerListRow } from "./redesign/triggers/TriggerListRow";

let root: Root | null = null;

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 503 })));
});

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  setHostInfoForTests(null);
  vi.unstubAllGlobals();
});

/** The labels of the buttons and links a person with `scope` can press. */
async function actions(scope: HostAccess["scope"], element: ReactElement): Promise<string> {
  setHostInfoForTests({ hosted: false, managed: false, publicUrl: null, publicChatUrl: null, capabilities: [], access: { scope } });
  const container = document.createElement("div");
  document.body.append(container);
  await act(async () => root?.unmount());
  root = createRoot(container);
  await act(async () => root?.render(element));
  return [...container.querySelectorAll<HTMLButtonElement | HTMLAnchorElement>("button, a")]
    .filter((control) => !(control as HTMLButtonElement).disabled)
    .map((control) => `${control.getAttribute("aria-label") ?? ""} ${control.textContent}`)
    .join("\n");
}

const noop = () => undefined;
const props = (value: unknown) => value as never;

const screens: Array<[string, ReactElement, string[]]> = [
  ["catalog stages", createElement(CatalogHeaderBar, props({ active: "stages", stageCount: 0, skillCount: 0, query: "", onQueryChange: noop, searchRef: createRef(), onNewStage: noop, onInstallSkill: noop })), ["New stage"]],
  ["catalog skills", createElement(CatalogHeaderBar, props({ active: "skills", stageCount: 0, skillCount: 0, query: "", onQueryChange: noop, searchRef: createRef(), onNewStage: noop, onInstallSkill: noop })), ["Install skill"]],
  ["evals", createElement(EvalsEmptyState, props({ busy: false, onTrySample: noop, onCreate: noop })), ["Try the sample eval", "Create your own"]],
  ["agents", createElement(AgentsDirectoryPage, { onNewAgent: noop }), ["New agent"]],
  ["functions", createElement(FunctionsDirectoryPage, props({})), ["New function"]],
  ["inbox", createElement(InboxZero, props({ tab: "needs", onTabChange: noop, waitingCount: 0, brokenCount: 0, doneCount: 0, inFlight: [], onStartRun: noop, onOpenRuns: noop, onOpenRun: noop, onGoToDoneToday: noop })), ["Start a run"]],
  [
    "overview",
    createElement(NeedsYouCard, props({
      rows: [{ kind: "agent", key: "a", agentId: "a", sessionId: "s", label: "a", meta: "m" }],
      failed: [{ key: "f", runId: "r", stageId: "s", label: "f" }],
      busyKey: null,
      error: null,
      onDecide: noop,
      onRetry: noop,
    })),
    ["Accept", "Reject", "Retry"],
  ],
  [
    "pipeline editor",
    createElement(PipelineEditorHeader, props({ pipelineId: "p", path: "p.pipeline.yaml", crumbs: [], tab: "editor", onTabChange: noop, dirty: true, saving: false, saveDisabled: false, onStartRun: noop, onSave: noop, onBack: noop, onOpenWorkshop: noop })),
    ["Save", "Start a run"],
  ],
  [
    "triggers",
    createElement(TriggerListRow, props({ trigger: { id: "t", kind: "schedule", enabled: true, pipeline: "p.pipeline.yaml" }, selected: false, now: 0, toggling: false, firing: false, onSelect: noop, onToggle: noop, onFire: noop })),
    ["Disable t"],
  ],
  [
    "memory cover",
    createElement(CoverPanel, props({ body: "b", draft: "b", previous: null, editing: false, showPrevious: false, saving: false, onDraft: noop, onEdit: noop, onCancel: noop, onShowPrevious: noop, onSubmit: noop })),
    ["Edit cover"],
  ],
  [
    "memory card",
    createElement(CardsSection, props({ keys: ["k"], filter: "", selectedKey: "k", body: "b", previous: null, draft: "b", editing: false, showPrevious: false, saving: false, loading: false, onFilter: noop, onOpen: noop, onDraft: noop, onEdit: noop, onCancel: noop, onShowPrevious: noop, onSubmit: noop, onRestore: noop, onDelete: noop })),
    ["Edit", "Delete"],
  ],
];

describe("actions below the caller's scope", () => {
  it.each(screens)("%s offers its actions with drive and not with read", async (_name, element, labels) => {
    const drive = await actions("drive", element);
    for (const label of labels) expect(drive).toContain(label);
    const read = await actions("read", element);
    for (const label of labels) expect(read).not.toContain(label);
  });
});

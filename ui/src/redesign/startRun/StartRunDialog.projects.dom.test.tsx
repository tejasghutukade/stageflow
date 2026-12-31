// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemorySource } from "../../catalog/memorySource";
import { createRunCatalog } from "../../catalog/runCatalog";
import { RunCatalogContext } from "../../catalog/useRunCatalog";
import { setHostInfoForTests } from "../../hostInfo";
import { StartRunDialog } from "./StartRunDialog";

let root: Root | null = null;
const runPosts: unknown[] = [];

afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.innerHTML = "";
  root = null;
  runPosts.length = 0;
  setHostInfoForTests(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
}

/** Both projects have a task at the same path; pipelines come listed in the other order. */
async function renderDialog(): Promise<void> {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/api/tasks")) {
        return Response.json({
          tasks: [
            { path: "tasks/e2e.yaml", id: "alpha-task", goal: "Alpha", project_root: "/w/alpha" },
            { path: "tasks/e2e.yaml", id: "beta-task", goal: "Beta", project_root: "/w/beta" },
          ],
        });
      }
      if (url.startsWith("/api/pipelines")) {
        return Response.json({
          pipelines: [
            { path: "pipelines/b.yaml", id: "beta-pipe", stages: [{ id: "s" }], project_root: "/w/beta" },
            { path: "pipelines/a.yaml", id: "alpha-pipe", stages: [{ id: "s" }], project_root: "/w/alpha" },
          ],
        });
      }
      if (url.startsWith("/api/catalog/validate")) {
        return Response.json({ ok: true, findings: [], summary: { errors: 0, warnings: 0 } });
      }
      if (url === "/api/runs" && init?.method === "POST") {
        runPosts.push(JSON.parse(String(init.body)));
        return Response.json({ runId: "run-1" }, { status: 202 });
      }
      return Response.json({}, { status: 404 });
    }),
  );
  // The Host sets the provider up, so the dialog is ready without one.
  setHostInfoForTests({
    hosted: true,
    managed: true,
    publicUrl: null,
    publicChatUrl: null,
    capabilities: [{ id: "provider_setup", available: false, reason: "disabled_by_host" }],
  });
  const catalog = createRunCatalog({ source: createMemorySource({ listings: [[]] }), scheduler: { every: () => () => undefined } });
  await catalog.start();
  const container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root?.render(
      createElement(
        RunCatalogContext.Provider,
        { value: catalog },
        createElement(StartRunDialog, { open: true, onClose: () => undefined, onStarted: () => undefined }),
      ),
    ),
  );
  await settle();
}

function button(text: string): HTMLButtonElement {
  const found = [...document.body.querySelectorAll("button")].find((b) => b.textContent?.includes(text));
  if (!found) throw new Error(`no ${text} button`);
  return found;
}

async function click(text: string): Promise<void> {
  await act(async () => button(text).click());
  await settle();
}

const command = () => document.body.querySelector("code")?.textContent;

describe("Start a run with two projects", () => {
  it("shows each row's project and opens with a pair from one of them", async () => {
    await renderDialog();
    expect(button("beta-task").textContent).toContain("beta");
    expect(button("alpha-pipe").textContent).toContain("alpha");
    expect(command()).toBe("sf run --task tasks/e2e.yaml --pipeline pipelines/a.yaml --project-root /w/alpha");
  });

  it("scrolls the selected task and pipeline into view", async () => {
    const scrolled: string[] = [];
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement, arg) {
      expect(arg).toEqual({ block: "nearest", inline: "nearest" });
      scrolled.push(this.textContent ?? "");
    });
    await renderDialog();
    expect(scrolled).toEqual([expect.stringContaining("alpha-task"), expect.stringContaining("alpha-pipe")]);

    scrolled.length = 0;
    await click("beta-task");
    await click("beta-pipe");
    expect(scrolled).toEqual([expect.stringContaining("beta-task"), expect.stringContaining("beta-pipe")]);
  });

  it("cannot submit a mismatched pair, says why, and runs the selected task", async () => {
    await renderDialog();
    await click("beta-task");
    expect(button("Start run").disabled).toBe(true);
    expect(document.body.textContent).toContain("Pick a pipeline from beta.");

    await click("beta-pipe");
    expect(button("Start run").disabled).toBe(false);
    expect(command()).toBe("sf run --task tasks/e2e.yaml --pipeline pipelines/b.yaml --project-root /w/beta");
    await click("Start run");
    expect(runPosts).toEqual([{ task: "tasks/e2e.yaml", pipeline: "pipelines/b.yaml", project_root: "/w/beta" }]);
  });
});

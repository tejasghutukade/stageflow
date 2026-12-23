// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createMemorySource } from "../../catalog/memorySource";
import { createRunCatalog } from "../../catalog/runCatalog";
import { RunCatalogContext } from "../../catalog/useRunCatalog";
import { setHostInfoForTests, type HostCapability } from "../../hostInfo";
import { PROVIDER_SET_UP_BY_HOST_DETAIL, StartRunDialog } from "./StartRunDialog";

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const providerCalls: string[] = [];
const runPosts: unknown[] = [];

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  providerCalls.length = 0;
  runPosts.length = 0;
  setHostInfoForTests(null);
  vi.unstubAllGlobals();
});

function stubHost(detectStatus: number): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith("/api/providers")) {
        providerCalls.push(url);
        if (url === "/api/providers") return Response.json({ authShell: "pi", via: "pi", providers: [] });
        return detectStatus === 403
          ? Response.json({ code: "capability_disabled", capability: "provider_setup" }, { status: 403 })
          : Response.json({ error: "provider check failed" }, { status: detectStatus });
      }
      if (url.startsWith("/api/tasks")) {
        return Response.json({ tasks: [{ path: "tasks/hello.task.yaml", id: "embedded-task", goal: "Say hello", project_root: "/work" }] });
      }
      if (url.startsWith("/api/pipelines")) {
        return Response.json({
          pipelines: [{ path: "pipelines/one.pipeline.yaml", id: "embedded-pipe", stages: [{ id: "write" }], project_root: "/work" }],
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
}

async function renderDialog(
  capabilities: HostCapability[],
  onStarted = vi.fn(),
  detectStatus = 403,
): Promise<HTMLElement> {
  stubHost(detectStatus);
  setHostInfoForTests({ hosted: true, managed: true, publicUrl: null, publicChatUrl: null, capabilities });
  const catalog = createRunCatalog({ source: createMemorySource({ listings: [[]] }), scheduler: { every: () => () => undefined } });
  await catalog.start();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () =>
    root?.render(
      createElement(
        RunCatalogContext.Provider,
        { value: catalog },
        createElement(StartRunDialog, { open: true, onClose: () => undefined, onStarted }),
      ),
    ),
  );
  for (let i = 0; i < 5; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
  return document.body;
}

function startButton(body: HTMLElement): HTMLButtonElement {
  const button = [...body.querySelectorAll("button")].find((b) => b.textContent?.includes("Start run"));
  if (!button) throw new Error("no Start run button");
  return button;
}

describe("Start a run on a Host that does not offer provider setup", () => {
  it("lists tasks and pipelines, counts the provider as set up by the Host and never asks the provider-setup routes", async () => {
    const onStarted = vi.fn();
    const body = await renderDialog([{ id: "provider_setup", available: false, reason: "disabled_by_host" }], onStarted);
    expect(body.textContent).toContain("embedded-task");
    expect(body.textContent).toContain("embedded-pipe");
    expect(body.textContent).toContain(PROVIDER_SET_UP_BY_HOST_DETAIL);
    expect(body.textContent).not.toMatch(/Connect providers/);
    const start = startButton(body);
    expect(start.disabled).toBe(false);
    await act(async () => start.click());
    for (let i = 0; i < 5; i += 1) await act(async () => new Promise((r) => setTimeout(r, 0)));
    expect(runPosts).toHaveLength(1);
    expect(onStarted).toHaveBeenCalledWith("run-1");
    expect(providerCalls.filter((u) => u !== "/api/providers")).toEqual([]);
  });

  it("still lists the catalog when the provider check fails on a Host that offers provider setup", async () => {
    const body = await renderDialog([{ id: "provider_setup", available: true }], vi.fn(), 500);
    expect(body.textContent).toContain("embedded-task");
    expect(body.textContent).toContain("embedded-pipe");
    expect(body.textContent).toContain("not ready");
    expect(body.textContent).toContain("provider check failed");
    expect(startButton(body).disabled).toBe(true);
  });
});

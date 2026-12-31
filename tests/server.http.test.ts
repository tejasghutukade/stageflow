import { describe, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { createEventBus } from "@earendil-works/pi-coding-agent";
import * as piIsolatedMcp from "../src/agent/piIsolatedMcp.js";
import * as resolveStageMcpServers from "../src/config/resolveStageMcpServers.js";
import { existsSync } from "node:fs";
import { access, cp, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scriptedFakeAgent, type FakeAgentBehavior } from "../src/agent/fakeAgent.js";
import { createCompletedOnlyStageHandle } from "../src/agent/port.js";
import type { StagePort, StageRunInput } from "../src/agent/port.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { linearCompatDagSnapshot } from "../src/runstore/pipelineDagSnapshot.js";
import { storeRootFor } from "../src/runstore/paths.js";
import { globalSettingsFilePath, INVALID_SLOT_COUNT_MESSAGE } from "../src/runtime/settingsFile.js";
import { startUiServer } from "../src/server/http.js";
import type { AskOperatorPrompt } from "../src/tools/askOperator.js";
import type { StageEnvelope } from "../src/types/envelope.js";
import { clearFindProjectRootCacheForTests } from "../src/project/findProjectRoot.js";
import { initTempGitRepo } from "./helpers/projectContext.js";
import { closeServer } from "./helpers/closeServer.js";
import { failEnvelope, okEnvelope } from "./helpers/envelopes.js";
import { stageKeyedAgent } from "./helpers/stageKeyedAgent.js";
import { waitFor } from "./helpers/waitFor.js";
import { withEnv } from "./helpers/withEnv.js";
import { netPipeline, netTask, SAMPLE_TASK, SINGLE_PIPELINE } from "./helpers/fixturePaths.js";
import { seedDiamondRun } from "./helpers/seedDiamondRun.js";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import {
  resetBareCacheStateForTests,
  setBareCacheRemoteUrlOverrideForTests,
} from "../src/git/cache.js";
import { removeHostMcpServer, saveHostMcpServer } from "../src/config/mcpHostCatalog.js";
import { OAUTH_FILE_KEY_ENV, useHostMcpGrantEnv } from "../src/config/mcpOAuth.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { updateMcpOAuthTokensForUrl } from "pi-mcp-adapter/oauth";
import { bindStageflowHomeForTests } from "./helpers/workspaceTestHarness.js";
import { validateCatalog } from "../src/config/validateCatalog.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

describe("HTTP verification history", () => {
  it("returns attempt-scoped completion-check evidence", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-verification-"));
    const store = createRunStore({ rootDir: root });
    const created = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "verified",
      taskYaml: "id: task\ngoal: verify\n",
      pipelineDag: linearCompatDagSnapshot(["verify"]),
    });
    await store.createStageExecution(LOCAL_OWNER, created.runId, "verify");
    await store.appendStageEvent(LOCAL_OWNER, created.runId, "verify", { event: "started" });
    await store.upsertVerificationCheckResult(LOCAL_OWNER, created.runId, "verify", {
      check_id: "tests",
      check_type: "command",
      status: "failed",
      evidence: { kind: "command", exit_code: 1 },
    });

    const { server, base } = await withServer(root, scriptedFakeAgent([]), store);
    try {
      const result = await jsonFetch(
        `${base}/api/runs/${encodeURIComponent(created.runId)}/stages/verify/verification`,
      );
      expect(result.status).toBe(200);
      expect(result.body).toEqual(
        expect.objectContaining({
          run_id: created.runId,
          stage_id: "verify",
          attempts: [
            expect.objectContaining({
              checks: [
                expect.objectContaining({
                  check_id: "tests",
                  evidence: { kind: "command", exit_code: 1 },
                }),
              ],
            }),
          ],
        }),
      );
    } finally {
      await closeServer(server);
    }
  });

  it("records an operator stop for a manual recovery stage", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-manual-stop-"));
    const store = createRunStore({ rootDir: root });
    const dag = linearCompatDagSnapshot(["verify"]);
    dag.nodes[0]!.completion = {
      mode: "all",
      checks: [{ id: "tests", type: "command", run: "npm test" }],
    };
    dag.nodes[0]!.recovery = {
      mode: "manual",
      retry_safety: "idempotent",
      include_failed_checks: true,
    };
    const created = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "verified",
      taskYaml: "id: task\ngoal: verify\n",
      pipelineDag: dag,
    });
    await store.createStageExecution(LOCAL_OWNER, created.runId, "verify");
    await store.appendStageEvent(LOCAL_OWNER, created.runId, "verify", { event: "started" });
    await store.appendStageEvent(LOCAL_OWNER, created.runId, "verify", {
      event: "failed",
      reason: "Completion verification failed: tests",
    });
    await store.updateStageExecution(LOCAL_OWNER, created.runId, "verify", 1, {
      status: "failed",
      verification_outcome: "failed",
    });
    await store.updateRunStatus(LOCAL_OWNER, created.runId, "failed");

    const { server, base } = await withServer(root, scriptedFakeAgent([]), store);
    try {
      const stopped = await jsonFetch(
        `${base}/api/runs/${encodeURIComponent(created.runId)}/stages/verify/recovery/stop`,
        { method: "POST", body: JSON.stringify({}) },
      );
      expect(stopped.status).toBe(202);
      expect(stopped.body).toEqual({ ok: true, runId: created.runId, stageId: "verify" });

      const history = await jsonFetch(
        `${base}/api/runs/${encodeURIComponent(created.runId)}/stages/verify/verification`,
      );
      expect(history.body.manual_recovery).toEqual({
        status: "stopped",
        failed_attempt: 1,
      });
    } finally {
      await closeServer(server);
    }
  });
});

let catalogRoot: string;
let cleanupCatalogRoot: () => Promise<void>;

beforeAll(async () => {
  const setup = await initTempGitRepo();
  catalogRoot = setup.root;
  cleanupCatalogRoot = setup.cleanup;
  await cp(path.join(fixtures, "pipelines"), path.join(catalogRoot, "pipelines"), {
    recursive: true,
  });
  await cp(path.join(fixtures, "tasks"), path.join(catalogRoot, "tasks"), {
    recursive: true,
  });
  await cp(path.join(fixtures, "stages"), path.join(catalogRoot, "stages"), {
    recursive: true,
  });
  await writeFile(
    path.join(catalogRoot, "stageflow.yaml"),
    [
      "version: 1",
      "catalog:",
      "  pipelines:",
      "    - pipelines",
      "  tasks:",
      "    - tasks",
      "  patterns:",
      '    pipeline: "*.yaml"',
      '    task: "*.yaml"',
      "",
    ].join("\n"),
  );
  clearFindProjectRootCacheForTests();
});

afterAll(async () => {
  clearFindProjectRootCacheForTests();
  await cleanupCatalogRoot();
});

const freeTextPrompt: AskOperatorPrompt = {
  kind: "free_text",
  id: "prompt-1",
  message: "What should the module name be?",
};

const freeTextAnswer = {
  promptId: "prompt-1",
  kind: "free_text" as const,
  text: "payments",
};

async function jsonFetch(url: string, init?: RequestInit) {
  const res = await fetch(url, init);
  const body = await res.json();
  return { status: res.status, body };
}

async function withServer(
  root: string,
  agent: ReturnType<typeof scriptedFakeAgent> | Parameters<typeof startUiServer>[0]["agent"],
  store = createRunStore({ rootDir: root }),
  opts: { maxConcurrent?: number; cwd?: string; agentDir?: string; providerAuthContext?: Parameters<typeof startUiServer>[0]["providerAuthContext"] } = {},
) {
  const cwd = opts.cwd ?? catalogRoot;
  bindStageflowHomeForTests(root);
  await store.ensureProject(LOCAL_OWNER, cwd);
  const started = await startUiServer({
    agent,
    cwd,
    rootDir: root,
    agentDir: opts.agentDir,
    store,
    port: 0,
    uiDistDir: path.join(root, "missing-ui"),
    maxConcurrent: opts.maxConcurrent,
    providerAuthContext: opts.providerAuthContext,
  });
  const address = started.server.address();
  if (!address || typeof address === "string") {
    throw new Error("expected TCP address");
  }
  return {
    ...started,
    store,
    base: `http://127.0.0.1:${address.port}`,
  };
}

async function waitUntilIdleHealth(base: string): Promise<void> {
  await waitFor(async () => {
    const health = await jsonFetch(`${base}/api/health`);
    return health.body.activeCount === 0;
  });
}

async function startNetRun(base: string, pipelineName: string) {
  return jsonFetch(`${base}/api/runs`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      task: "tasks/sample.task.yaml",
      pipeline: netPipeline(pipelineName),
    }),
  });
}

async function postRetry(
  base: string,
  runId: string,
  stageId: string,
  init?: RequestInit,
) {
  return jsonFetch(
    `${base}/api/runs/${encodeURIComponent(runId)}/stages/${encodeURIComponent(stageId)}/retry`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      ...init,
    },
  );
}

function parallelRetryFanoutAgent(): { agent: StagePort; release: () => void } {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const agent = stageKeyedAgent({
    clarify: [{ type: "emit", envelope: okEnvelope("clarify") }],
    "design-doc": [
      { type: "emit", envelope: failEnvelope("design-fail") },
      { type: "emit", envelope: okEnvelope("design-retry") },
    ],
    "implementation-plan": [
      { type: "emit", envelope: failEnvelope("impl-fail") },
      { type: "emit", envelope: okEnvelope("impl-retry") },
    ],
    "join-doc": [{ type: "emit", envelope: okEnvelope("join") }],
  });
  let designOpens = 0;
  const baseOpenStage = agent.openStage.bind(agent);
  agent.openStage = (input) => {
    if (input.stage.id === "design-doc") {
      designOpens += 1;
      const handle = baseOpenStage(input);
      if (designOpens >= 2) {
        const baseNext = handle.next.bind(handle);
        handle.next = async () => {
          const event = await baseNext();
          if (event.status !== "waiting_for_input") {
            await gate;
          }
          return event;
        };
      }
      return handle;
    }
    return baseOpenStage(input);
  };
  return { agent, release };
}

function parallelFanoutStuckDesignAgent(
  options?: { holdDesignRetry?: Promise<void> },
): StagePort {
  const stageIndex = new Map<string, number>();
  let designOpens = 0;

  return {
    openStage(input: StageRunInput) {
      const stageId = input.stage.id;

      if (stageId === "design-doc") {
        designOpens += 1;
        if (designOpens === 1) {
          return createCompletedOnlyStageHandle({
            stageId,
            run: () => new Promise(() => {}),
          });
        }
      }

      const index = stageIndex.get(stageId) ?? 0;
      stageIndex.set(stageId, index + 1);
      const behaviorsByStage: Record<string, FakeAgentBehavior[]> = {
        clarify: [{ type: "emit", envelope: okEnvelope("clarify") }],
        "design-doc": [{ type: "emit", envelope: okEnvelope("design-retry") }],
        "implementation-plan": [
          { type: "emit", envelope: failEnvelope("impl-fail") },
          { type: "emit", envelope: okEnvelope("impl-retry") },
        ],
        "join-doc": [{ type: "emit", envelope: okEnvelope("join") }],
      };
      const behaviors = behaviorsByStage[stageId] ?? [];
      const behavior = behaviors[index] ?? { type: "never_emit" as const };
      const scripted = scriptedFakeAgent([behavior]);
      const handle = scripted.openStage(input);
      if (stageId === "design-doc" && options?.holdDesignRetry) {
        const hold = options.holdDesignRetry;
        const baseNext = handle.next.bind(handle);
        handle.next = async () => {
          const event = await baseNext();
          if (event.status !== "waiting_for_input") {
            await hold;
          }
          return event;
        };
      }
      return handle;
    },
    async runStage(input) {
      const handle = this.openStage(input);
      const event = await handle.next();
      await handle.close();
      if (event.status === "waiting_for_input") {
        return { ok: false, reason: "unexpected wait" };
      }
      return event.result;
    },
  };
}

async function postAbandon(
  base: string,
  runId: string,
  stageId: string,
  init?: RequestInit,
) {
  return jsonFetch(
    `${base}/api/runs/${encodeURIComponent(runId)}/stages/${encodeURIComponent(stageId)}/abandon`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      ...init,
    },
  );
}

describe("loopback Origin gate on mutating routes", () => {
  it.each([
    { name: "answer", path: "/api/runs/r1/stages/clarify/answer", body: freeTextAnswer },
    { name: "retry", path: "/api/runs/r1/stages/design-doc/retry", body: {} },
    { name: "abandon", path: "/api/runs/r1/stages/build/abandon", body: {} },
    { name: "project MCP probe", path: "/api/project-mcp/github/probe", body: {} },
  ])("POST $name rejects a non-loopback Origin before any side effect", async ({ path: route, body }) => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-gate-"));
    const attachSpy = vi.spyOn(piIsolatedMcp, "attachIsolatedMcp");
    const { server, base } = await withServer(root, scriptedFakeAgent([]));
    try {
      attachSpy.mockClear();
      const forbidden = await jsonFetch(`${base}${route}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://evil.example",
        },
        body: JSON.stringify(body),
      });
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.error).toMatch(/origin|host/i);
      expect(attachSpy).not.toHaveBeenCalled();
    } finally {
      attachSpy.mockRestore();
      await closeServer(server);
    }
  });
});

describe("localhost HTTP API", () => {
  it("GET /api/stages returns 404 and models come from manifest pipelines", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-stage-catalog-"));
    const { root: repoRoot, cleanup } = await initTempGitRepo();
    try {
      const manifestCatalog = path.join(
        path.dirname(fileURLToPath(import.meta.url)),
        "fixtures/manifest-catalog",
      );
      await cp(manifestCatalog, repoRoot, { recursive: true });
      clearFindProjectRootCacheForTests();

      const { server, base } = await withServer(
        root,
        scriptedFakeAgent([]),
        undefined,
        { cwd: repoRoot },
      );

      try {
        const stages = await jsonFetch(`${base}/api/stages`);
        expect(stages.status).toBe(404);
        expect(stages.body.error).toContain("Global stage library removed");

        const models = await jsonFetch(`${base}/api/models`);
        expect(models.status).toBe(200);
        expect(models.body.models).toContain("cursor/auto");
      } finally {
        await closeServer(server);
      }
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("POST /api/stages creates pipeline-scoped stage YAML", async () => {
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-post-stage-"));
    const { root: repoRoot, cleanup } = await initTempGitRepo();
    const manifestCatalog = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "fixtures/manifest-catalog",
    );
    await cp(manifestCatalog, repoRoot, { recursive: true });
    clearFindProjectRootCacheForTests();
    await mkdir(path.join(repoRoot, "pipelines"), { recursive: true });

    const { server, base } = await withServer(
      storeRoot,
      scriptedFakeAgent([]),
      undefined,
      { cwd: repoRoot },
    );

    try {
      const created = await jsonFetch(`${base}/api/stages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project_root: repoRoot,
          pipeline_directory: "pipelines",
          filename: "fresh-stage.yaml",
          id: "fresh-stage",
          system_prompt: "Line one\nLine two",
          model: "anthropic/claude-sonnet-4-5",
          gate_kinds: ["confirm"],
        }),
      });
      expect(created.status).toBe(201);
      expect(created.body).toEqual({
        path: "pipelines/fresh-stage.yaml",
        id: "fresh-stage",
        gate_kinds: ["confirm"],
      });

      const invalid = await jsonFetch(`${base}/api/stages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: "Bad",
          system_prompt: "x",
          model: "m",
        }),
      });
      expect(invalid.status).toBe(400);

      await writeFile(
        path.join(repoRoot, "stageflow.yaml"),
        [
          "version: 1",
          "model: anthropic/claude-sonnet-4-5",
          "catalog:",
          "  pipelines:",
          "    - pipelines",
          "  tasks:",
          "    - tasks",
          "",
        ].join("\n"),
      );
      clearFindProjectRootCacheForTests();

      const inherited = await jsonFetch(`${base}/api/stages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project_root: repoRoot,
          pipeline_directory: "pipelines",
          filename: "inherit-model.yaml",
          id: "inherit-model",
          system_prompt: "Use the global default.",
        }),
      });
      expect(inherited.status).toBe(201);
      expect(inherited.body).toEqual({
        path: "pipelines/inherit-model.yaml",
        id: "inherit-model",
      });
      const inheritedYaml = await readFile(
        path.join(repoRoot, "pipelines/inherit-model.yaml"),
        "utf8",
      );
      expect(inheritedYaml).not.toMatch(/^model:/m);

      const emptyModel = await jsonFetch(`${base}/api/stages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pipeline_directory: "pipelines",
          filename: "empty-model.yaml",
          id: "empty-model",
          system_prompt: "Present but empty model.",
          model: "",
        }),
      });
      expect(emptyModel.status).toBe(400);
      expect(emptyModel.body).toEqual({
        error: "model must be a non-empty string",
      });
    } finally {
      clearFindProjectRootCacheForTests();
      await closeServer(server);
      await cleanup();
    }
  });

  it("POST /api/catalog/validate stage scope ok and invalid", async () => {
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-validate-stage-"));
    const { root: repoRoot, cleanup } = await initTempGitRepo();
    const manifestCatalog = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "fixtures/manifest-catalog",
    );
    await cp(manifestCatalog, repoRoot, { recursive: true });
    clearFindProjectRootCacheForTests();

    const { server, base } = await withServer(
      storeRoot,
      scriptedFakeAgent([]),
      undefined,
      { cwd: repoRoot },
    );

    try {
      const ok = await jsonFetch(`${base}/api/catalog/validate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          stage: "pipelines/step.yaml",
          project_root: repoRoot,
          strict: true,
        }),
      });
      expect(ok.status).toBe(200);
      expect(ok.body.scope).toBe("stage");
      expect(ok.body.ok).toBe(true);

      await writeFile(
        path.join(repoRoot, "pipelines/step.yaml"),
        "id: step\n",
      );
      const bad = await jsonFetch(`${base}/api/catalog/validate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          stage: "pipelines/step.yaml",
          project_root: repoRoot,
        }),
      });
      expect(bad.status).toBe(200);
      expect(bad.body.scope).toBe("stage");
      expect(bad.body.ok).toBe(false);
      expect(
        bad.body.findings.some(
          (f: { code: string }) => f.code === "stage.invalid_shape",
        ),
      ).toBe(true);

      const both = await jsonFetch(`${base}/api/catalog/validate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          stage: "pipelines/step.yaml",
          pipeline: "pipelines/demo.pipeline.yaml",
        }),
      });
      expect(both.status).toBe(400);
      expect(both.body.error).toMatch(/at most one/i);
    } finally {
      clearFindProjectRootCacheForTests();
      await closeServer(server);
      await cleanup();
    }
  });

  it("GET /api/catalog/files lists files of one extension under a catalog root", async () => {
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-list-catalog-"));
    const { root: repoRoot, cleanup } = await initTempGitRepo();
    const manifestCatalog = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "fixtures/manifest-catalog",
    );
    await cp(manifestCatalog, repoRoot, { recursive: true });
    await mkdir(path.join(repoRoot, "contracts"), { recursive: true });
    await mkdir(path.join(repoRoot, "node_modules/pkg"), { recursive: true });
    await writeFile(path.join(repoRoot, "contracts/b.schema.json"), "{}");
    await writeFile(path.join(repoRoot, "a.json"), "{}");
    await writeFile(path.join(repoRoot, "node_modules/pkg/skip.json"), "{}");
    clearFindProjectRootCacheForTests();
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), undefined, { cwd: repoRoot });
    try {
      const listed = await jsonFetch(`${base}/api/catalog/files?project_root=${encodeURIComponent(repoRoot)}&ext=.json`);
      expect(listed.status).toBe(200);
      expect(listed.body.files).toEqual(["a.json", "contracts/b.schema.json"]);
      expect(listed.body.truncated).toBe(false);
      const bad = await jsonFetch(`${base}/api/catalog/files?project_root=${encodeURIComponent(repoRoot)}&ext=json`);
      expect(bad.status).toBe(400);
      expect(bad.body.code).toBe("invalid_extension");
      const unknown = await jsonFetch(`${base}/api/catalog/files?project_root=${encodeURIComponent("/not/a/root")}&ext=.json`);
      expect(unknown.status).toBe(400);
      expect(unknown.body.code).toBe("unknown_project_root");
    } finally {
      clearFindProjectRootCacheForTests();
      await closeServer(server);
      await cleanup();
    }
  });

  it("PUT /api/catalog/file writes stage YAML and rolls back invalid content", async () => {
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-put-catalog-"));
    const { root: repoRoot, cleanup } = await initTempGitRepo();
    const manifestCatalog = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "fixtures/manifest-catalog",
    );
    await cp(manifestCatalog, repoRoot, { recursive: true });
    clearFindProjectRootCacheForTests();
    const stageRel = "pipelines/step.yaml";
    const stageAbs = path.join(repoRoot, stageRel);
    const original = await readFile(stageAbs, "utf8");

    const { server, base } = await withServer(
      storeRoot,
      scriptedFakeAgent([]),
      undefined,
      { cwd: repoRoot },
    );

    try {
      const next = [
        "id: step",
        "system_prompt: |",
        "  Updated prompt.",
        "model: cursor/auto",
        "io:",
        "  input:",
        "    schema:",
        "      type: object",
        "  output:",
        "    schema:",
        "      type: object",
        "",
      ].join("\n");
      const saved = await jsonFetch(`${base}/api/catalog/file`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: stageRel,
          content: next,
          project_root: repoRoot,
        }),
      });
      expect(saved.status).toBe(200);
      expect(saved.body.path).toBe(stageRel);
      expect(saved.body.content).toBe(next);
      expect(await readFile(stageAbs, "utf8")).toBe(next);

      const invalid = await jsonFetch(`${base}/api/catalog/file`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: stageRel,
          content: "id: step\n",
          project_root: repoRoot,
        }),
      });
      expect(invalid.status).toBe(400);
      expect(invalid.body.code).toBe("stage_invalid");
      expect(Array.isArray(invalid.body.findings)).toBe(true);
      expect(await readFile(stageAbs, "utf8")).toBe(next);

      const escape = await jsonFetch(`${base}/api/catalog/file`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: "../outside.yaml",
          content: original,
          project_root: repoRoot,
        }),
      });
      expect(escape.status).toBe(400);
      expect(escape.body.code).toMatch(/path_outside|absolute_path/);

      const nonYaml = await jsonFetch(`${base}/api/catalog/file`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: "pipelines/step.txt",
          content: "nope",
          project_root: repoRoot,
        }),
      });
      expect(nonYaml.status).toBe(400);
      expect(nonYaml.body.code).toBe("unsupported_file_type");
    } finally {
      clearFindProjectRootCacheForTests();
      await closeServer(server);
      await cleanup();
    }
  });

  it("PUT /api/catalog/file keeps comments with preserve_formatting and refuses a stale base_hash", async () => {
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-put-preserve-"));
    const { root: repoRoot, cleanup } = await initTempGitRepo();
    const manifestCatalog = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/manifest-catalog");
    await cp(manifestCatalog, repoRoot, { recursive: true });
    clearFindProjectRootCacheForTests();
    const stageRel = "pipelines/step.yaml";
    const stageAbs = path.join(repoRoot, stageRel);
    const commented = [
      "# step stage, kept by hand",
      "id: step",
      "system_prompt: |",
      "  Original prompt.",
      "model: cursor/auto   # cheap model",
      "io:",
      "  input:",
      "    schema: { type: object }",
      "  output:",
      "    schema:",
      "      type: object",
      "",
    ].join("\n");
    await writeFile(stageAbs, commented, "utf8");
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), undefined, { cwd: repoRoot });
    try {
      const opened = await jsonFetch(
        `${base}/api/catalog/file?path=${encodeURIComponent(stageRel)}&project_root=${encodeURIComponent(repoRoot)}`,
      );
      expect(opened.status).toBe(200);
      expect(typeof opened.body.hash).toBe("string");

      const plain = [
        "id: step",
        "system_prompt: |",
        "  Original prompt.",
        "model: openai/gpt-4o-mini",
        "io:",
        "  input:",
        "    schema:",
        "      type: object",
        "  output:",
        "    schema:",
        "      type: object",
        "",
      ].join("\n");
      const saved = await jsonFetch(`${base}/api/catalog/file`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: stageRel,
          content: plain,
          project_root: repoRoot,
          base_hash: opened.body.hash,
          preserve_formatting: true,
        }),
      });
      expect(saved.status).toBe(200);
      const written = await readFile(stageAbs, "utf8");
      expect(written).toBe(commented.replace("cursor/auto", "openai/gpt-4o-mini"));
      expect(saved.body.content).toBe(written);
      expect(saved.body.hash).not.toBe(opened.body.hash);

      const stale = await jsonFetch(`${base}/api/catalog/file`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: stageRel,
          content: plain.replace("Original prompt.", "Overwrite."),
          project_root: repoRoot,
          base_hash: opened.body.hash,
          preserve_formatting: true,
        }),
      });
      expect(stale.status).toBe(409);
      expect(stale.body.code).toBe("FILE_CHANGED");
      expect(await readFile(stageAbs, "utf8")).toBe(written);
    } finally {
      clearFindProjectRootCacheForTests();
      await closeServer(server);
      await cleanup();
    }
  });

  it("PUT /api/catalog/file creates files on request, checks a pipeline as a pipeline, and names no host path", async () => {
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-put-create-"));
    const { root: repoRoot, cleanup } = await initTempGitRepo();
    await cp(path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures/manifest-catalog"), repoRoot, { recursive: true });
    const outside = await mkdtemp(path.join(tmpdir(), "sf-http-put-outside-"));
    await symlink(outside, path.join(repoRoot, "linked"));
    clearFindProjectRootCacheForTests();
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), undefined, { cwd: repoRoot });
    const put = (body: Record<string, unknown>) =>
      jsonFetch(`${base}/api/catalog/file`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project_root: repoRoot, ...body }),
      });
    const stage = ["id: probe", "system_prompt: Probe.", "io:", "  input:", "    schema:", "      type: object", "  output:", "    schema:", "      type: object", ""].join("\n");
    const pipeline = ["id: probe-run", "model: cursor/auto", "stages:", "  - id: probe", "    uses: ./probe.stage.yaml", ""].join("\n");
    try {
      const missing = await put({ path: "flows/probe.stage.yaml", content: stage });
      expect(missing.status).toBe(404);
      expect(missing.body.code).toBe("catalog_file_not_found");

      const created = await put({ path: "flows/probe.stage.yaml", content: stage, create: true });
      expect(created.status).toBe(200);
      expect(await readFile(path.join(repoRoot, "flows/probe.stage.yaml"), "utf8")).toBe(stage);

      const again = await put({ path: "flows/probe.stage.yaml", content: stage, create: true });
      expect(again.status).toBe(409);
      expect(again.body.code).toBe("catalog_file_exists");

      const brokenPipeline = await put({ path: "flows/probe-run.pipeline.yaml", content: pipeline.replace("probe.stage", "nope.stage"), create: true });
      expect(brokenPipeline.status).toBe(400);
      expect(brokenPipeline.body.code).toBe("pipeline_invalid");
      expect(JSON.stringify(brokenPipeline.body)).not.toContain(repoRoot);
      expect(JSON.stringify(brokenPipeline.body)).not.toContain(await realpath(repoRoot));
      expect(existsSync(path.join(repoRoot, "flows/probe-run.pipeline.yaml"))).toBe(false);

      const savedPipeline = await put({ path: "flows/probe-run.pipeline.yaml", content: pipeline, create: true });
      expect(savedPipeline.status).toBe(200);

      const invalidStage = await put({ path: "flows/probe.stage.yaml", content: "id: probe\n" });
      expect(invalidStage.status).toBe(400);
      expect(invalidStage.body.code).toBe("stage_invalid");
      expect(invalidStage.body.error).toContain("flows/probe.stage.yaml");
      expect(JSON.stringify(invalidStage.body)).not.toContain(await realpath(repoRoot));

      const newDir = await put({ path: "deep/er/x.stage.yaml", content: "id: x\n", create: true });
      expect(newDir.status).toBe(400);
      expect(existsSync(path.join(repoRoot, "deep"))).toBe(false);

      const viaLink = await put({ path: "linked/leak.stage.yaml", content: stage, create: true });
      expect(viaLink.status).toBe(400);
      expect(viaLink.body.code).toBe("path_outside_project_root");
      expect(existsSync(path.join(outside, "leak.stage.yaml"))).toBe(false);

      const evalFile = await put({ path: "flows/x.eval.yaml", content: "id: x\n", create: true });
      expect(evalFile.status).toBe(400);
      expect(evalFile.body.code).toBe("use_eval_api");
    } finally {
      clearFindProjectRootCacheForTests();
      await closeServer(server);
      await cleanup();
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("POST /api/pipelines creates pipeline-owned YAML", async () => {
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-post-pipeline-"));
    const { root: repoRoot, cleanup } = await initTempGitRepo();
    const manifestCatalog = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "fixtures/manifest-catalog",
    );
    await cp(manifestCatalog, repoRoot, { recursive: true });
    clearFindProjectRootCacheForTests();
    await mkdir(path.join(repoRoot, "pipelines"), { recursive: true });
    await writeFile(
      path.join(repoRoot, "pipelines", "alpha.yaml"),
      ["id: alpha", "system_prompt: Alpha.", "model: cursor/auto", "io:", "  input:", "    schema:", "      type: object", "  output:", "    schema:", "      type: object", ""].join("\n"),
    );
    await writeFile(
      path.join(repoRoot, "pipelines", "beta.yaml"),
      [
        "id: beta",
        "gate_kinds:",
        "  - confirm",
        "system_prompt: Beta.",
        "model: cursor/auto",
        "io:",
        "  input:",
        "    schema:",
        "      type: object",
        "  output:",
        "    schema:",
        "      type: object",
        "",
      ].join("\n"),
    );

    const { server, base } = await withServer(
      storeRoot,
      scriptedFakeAgent([]),
      undefined,
      { cwd: repoRoot },
    );

    try {
      const created = await jsonFetch(`${base}/api/pipelines`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project_root: repoRoot,
          directory: "pipelines",
          id: "fresh-pipeline",
          stages: [
            { id: "alpha", uses: "./alpha.yaml" },
            { id: "beta", uses: "./beta.yaml" },
          ],
        }),
      });
      expect(created.status).toBe(201);
      expect(created.body.path).toBe("pipelines/fresh-pipeline.pipeline.yaml");
      expect(created.body.stages).toEqual([
        { id: "alpha", uses_path: "pipelines/alpha.yaml" },
        { id: "beta", gate_kinds: ["confirm"], uses_path: "pipelines/beta.yaml" },
      ]);

      const written = await readFile(
        path.join(repoRoot, "pipelines", "fresh-pipeline.pipeline.yaml"),
        "utf8",
      );
      expect(written).toContain("uses: ./alpha.yaml");
      expect(written).toContain("uses: ./beta.yaml");

      const missingStage = await jsonFetch(`${base}/api/pipelines`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project_root: repoRoot,
          directory: "pipelines",
          id: "missing-ref",
          stages: [
            { id: "alpha", uses: "./alpha.yaml" },
            { id: "gone", uses: "./gone.yaml" },
          ],
        }),
      });
      expect(missingStage.status).toBe(422);
      expect(missingStage.body.error).toContain("missing stage file");

      await writeFile(
        path.join(repoRoot, "stageflow.yaml"),
        [
          "version: 1",
          "model: anthropic/claude-sonnet-4-5",
          "catalog:",
          "  pipelines:",
          "    - pipelines",
          "  tasks:",
          "    - tasks",
          "",
        ].join("\n"),
      );
      clearFindProjectRootCacheForTests();

      const inherited = await jsonFetch(`${base}/api/pipelines`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project_root: repoRoot,
          directory: "pipelines",
          id: "inherit-inline",
          stages: [
            {
              id: "inherit-inline",
              system_prompt: "Use the global default.",
            },
          ],
        }),
      });
      expect(inherited.status).toBe(201);
      expect(inherited.body.path).toBe("pipelines/inherit-inline.pipeline.yaml");
      const inheritedYaml = await readFile(
        path.join(repoRoot, "pipelines", "inherit-inline.pipeline.yaml"),
        "utf8",
      );
      expect(inheritedYaml).not.toMatch(/^    model:/m);
    } finally {
      clearFindProjectRootCacheForTests();
      await closeServer(server);
      await cleanup();
    }
  });

  it("POST /api/pipelines respects project_root write target and read_only aliases", async () => {
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-pipeline-root-"));
    const { root: repoA, cleanup: cleanupA } = await initTempGitRepo();
    const { root: repoB, cleanup: cleanupB } = await initTempGitRepo();
    const manifestCatalog = path.join(
      path.dirname(fileURLToPath(import.meta.url)),
      "fixtures/manifest-catalog",
    );
    await cp(manifestCatalog, repoA, { recursive: true });
    await cp(manifestCatalog, repoB, { recursive: true });
    clearFindProjectRootCacheForTests();
    await mkdir(path.join(repoA, "pipelines"), { recursive: true });
    await mkdir(path.join(repoB, "pipelines"), { recursive: true });
    for (const repo of [repoA, repoB]) {
      await writeFile(
        path.join(repo, "pipelines", "alpha.yaml"),
        ["id: alpha", "system_prompt: Alpha.", "model: cursor/auto", "io:", "  input:", "    schema:", "      type: object", "  output:", "    schema:", "      type: object", ""].join("\n"),
      );
      await writeFile(
        path.join(repo, "pipelines", "beta.yaml"),
        ["id: beta", "system_prompt: Beta.", "model: cursor/auto", "io:", "  input:", "    schema:", "      type: object", "  output:", "    schema:", "      type: object", ""].join("\n"),
      );
    }

    const store = createRunStore({ rootDir: storeRoot });
    await store.ensureProject(LOCAL_OWNER, repoB);

    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), store, {
      cwd: repoA,
    });

    try {
      const omitted = await jsonFetch(`${base}/api/pipelines`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          directory: "pipelines",
          id: "needs-root",
          stages: [{ id: "alpha", uses: "./alpha.yaml" }],
        }),
      });
      expect(omitted.status).toBe(422);
      expect(String(omitted.body.error)).toMatch(/missing stage file|stage file/);

      const unknown = await jsonFetch(`${base}/api/pipelines`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project_root: "/no/such/root",
          directory: "pipelines",
          id: "should-fail",
          stages: [{ id: "alpha", uses: "./alpha.yaml" }],
        }),
      });
      expect(unknown.status).toBe(400);
      expect(unknown.body.code).toBe("unknown_project_root");

      const created = await jsonFetch(`${base}/api/pipelines`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project_root: await realpath(repoB),
          directory: "pipelines",
          id: "in-repo-b",
          stages: [
            { id: "alpha", uses: "./alpha.yaml" },
            { id: "beta", uses: "./beta.yaml" },
          ],
        }),
      });
      expect(created.status).toBe(201);
      await expect(
        access(path.join(repoB, "pipelines", "in-repo-b.pipeline.yaml")),
      ).resolves.toBeUndefined();
      await expect(
        access(path.join(repoA, "pipelines", "in-repo-b.pipeline.yaml")),
      ).rejects.toThrow();

      const stageCreated = await jsonFetch(`${base}/api/stages`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project_root: await realpath(repoB),
          pipeline_directory: "pipelines",
          filename: "stage-in-b.yaml",
          id: "stage-in-b",
          system_prompt: "Write in B.",
          model: "cursor/auto",
        }),
      });
      expect(stageCreated.status).toBe(201);
      await expect(
        access(path.join(repoB, "pipelines", "stage-in-b.yaml")),
      ).resolves.toBeUndefined();

      // The packaged examples are not a catalog root, so they cannot be a write target.
      const byId = await jsonFetch(`${base}/api/pipelines`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          project_root: "examples",
          directory: "pipelines",
          id: "examples-refuse",
          stages: [{ id: "alpha", uses: "./alpha.yaml" }],
        }),
      });
      expect(byId.status).toBe(400);
      expect(byId.body.code).toBe("unknown_project_root");
    } finally {
      clearFindProjectRootCacheForTests();
      await closeServer(server);
      await cleanupA();
      await cleanupB();
    }
  });

  it("POST /api/runs persists wire project_root when Host boot differs", async () => {
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-wire-root-"));
    const { root: bootRoot, cleanup: cleanupBoot } = await initTempGitRepo();
    const { root: wireRoot, cleanup: cleanupWire } = await initTempGitRepo();
    await cp(path.join(fixtures, "pipelines"), path.join(wireRoot, "pipelines"), {
      recursive: true,
    });
    await cp(path.join(fixtures, "tasks"), path.join(wireRoot, "tasks"), {
      recursive: true,
    });
    await cp(path.join(fixtures, "stages"), path.join(wireRoot, "stages"), {
      recursive: true,
    });
    await writeFile(
      path.join(wireRoot, "stageflow.yaml"),
      [
        "version: 1",
        "catalog:",
        "  pipelines:",
        "    - pipelines",
        "  tasks:",
        "    - tasks",
        "  patterns:",
        '    pipeline: "*.yaml"',
        '    task: "*.yaml"',
        "",
      ].join("\n"),
    );
    clearFindProjectRootCacheForTests();

    const store = createRunStore({ rootDir: storeRoot });
    const wireAbs = await store.ensureProject(LOCAL_OWNER, wireRoot);
    const agent = scriptedFakeAgent([
      {
        type: "emit" as const,
        envelope: { status: "success" as const, summary: "ok", artifacts: [] },
      },
    ]);
    const { server, base } = await withServer(storeRoot, agent, store, {
      cwd: bootRoot,
    });
    const bootAbs = path.resolve(bootRoot);
    expect(wireAbs).not.toBe(bootAbs);

    try {
      const started = await jsonFetch(`${base}/api/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pipeline: netPipeline("docs-only"),
          task: { id: "wire", goal: "persist wire root" },
          project_root: wireAbs,
        }),
      });
      expect(started.status).toBe(202);
      const meta = await store.readRunMeta(LOCAL_OWNER, started.body.runId as string);
      expect(meta.project_root).toBe(wireAbs);
      expect(meta.project_root).not.toBe(bootAbs);
    } finally {
      clearFindProjectRootCacheForTests();
      await closeServer(server);
      await cleanupBoot();
      await cleanupWire();
    }
  });

  it("lists a seeded run and returns its detail", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-"));
    const store = createRunStore({ rootDir: root });
    const seeded = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: existing\ngoal: prior\n",
      taskId: "existing",
    });
    const { server, base } = await withServer(root, scriptedFakeAgent([]), store);

    try {
      const listed = await jsonFetch(`${base}/api/runs`);
      expect(listed.status).toBe(200);
      expect(listed.body.runs.map((r: { run_id: string }) => r.run_id)).toEqual([
        seeded.runId,
      ]);

      const detail = await jsonFetch(
        `${base}/api/runs/${encodeURIComponent(seeded.runId)}`,
      );
      expect(detail.status).toBe(200);
      expect(detail.body.run_id).toBe(seeded.runId);
      expect(detail.body.pipeline_id).toBe("docs-only");
    } finally {
      await closeServer(server);
    }
  });

  it("GET /api/tasks and /api/pipelines expose the catalog with gate kinds", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-"));
    const { server, base } = await withServer(root, scriptedFakeAgent([]));

    try {
      const tasks = await jsonFetch(`${base}/api/tasks`);
      expect(tasks.status).toBe(200);
      expect(tasks.body.tasks.length).toBeGreaterThan(0);

      const pipelines = await jsonFetch(`${base}/api/pipelines`);
      expect(pipelines.status).toBe(200);
      expect(pipelines.body.pipelines.some((p: { id: string }) => p.id === "docs-only")).toBe(
        true,
      );
      const fourKinds = pipelines.body.pipelines.find(
        (p: { id: string }) => p.id === "hitl-four-kinds-proving",
      );
      expect(fourKinds?.stages).toEqual([
        {
          id: "hitl-four-kinds",
          gate_kinds: [
            "free_text",
            "confirm",
            "multi_question",
            "artifact_backed",
          ],
          uses_path: "stages/hitl-four-kinds.yaml",
          model: "anthropic/claude-sonnet-4-5",
        },
      ]);
    } finally {
      await closeServer(server);
    }
  });

  it("POST /api/runs starts a run and POST rerun returns a new runId", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-"));
    const agent = scriptedFakeAgent(
      Array.from({ length: 12 }, (_, i) => ({
        type: "emit" as const,
        envelope: { status: "success" as const, summary: `s${i}`, artifacts: [] },
      })),
    );
    const { server, base, store } = await withServer(root, agent);

    try {
      const started = await startNetRun(base, "docs-only");
      expect(started.status).toBe(202);
      const startedId = started.body.runId as string;
      expect((await store.readRunMeta(LOCAL_OWNER, startedId)).pipeline_id).toBe("docs-only");

      await waitUntilIdleHealth(base);

      const rerun = await jsonFetch(
        `${base}/api/runs/${encodeURIComponent(startedId)}/rerun`,
        { method: "POST" },
      );
      expect(rerun.status).toBe(202);
      expect(rerun.body.runId).not.toBe(startedId);
      expect((await store.readRunMeta(LOCAL_OWNER, rerun.body.runId)).pipeline_id).toBe(
        "docs-only",
      );

      await waitUntilIdleHealth(base);
    } finally {
      await closeServer(server);
    }
  });

  it("POST answer surfaces verification=failed_retrying and keeps final failures as errors", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-ans-verify-"));
    const { server, base, manager } = await withServer(root, scriptedFakeAgent([]));
    const spy = vi.spyOn(manager, "deliverAnswer");
    try {
      const post = () =>
        jsonFetch(`${base}/api/runs/r1/stages/login/answer`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ promptId: "p", kind: "confirm", decision: "accept" }),
        });
      spy.mockResolvedValueOnce({ ok: true, verification: "failed_retrying" });
      const retrying = await post();
      expect(retrying.status).toBe(202);
      expect(retrying.body).toEqual({ ok: true, verification: "failed_retrying" });
      spy.mockResolvedValueOnce({ ok: false, reason: "Completion verification failed: logged-in", status: 500 });
      const final = await post();
      expect(final.status).toBe(500);
      expect(final.body).toEqual({ error: "Completion verification failed: logged-in" });
    } finally {
      await closeServer(server);
    }
  });

  it("POST answer delivers T2 free_text into waiting stage (202)", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-ans-"));
    const agent = scriptedFakeAgent([
      {
        type: "wait_then_emit",
        waitRequests: [freeTextPrompt],
        envelope: {
          status: "success",
          summary: "clarify-ok",
          artifacts: ["stages/clarify/attempts/1/artifacts/a.md"],
        },
      },
    ]);
    const { server, base, store } = await withServer(root, agent);

    try {
      const started = await startNetRun(base, "single");
      expect(started.status).toBe(202);
      const runId = started.body.runId as string;

      await waitFor(async () => {
        const detail = await store.readRun(LOCAL_OWNER, runId);
        return (
          detail.stages.find((s) => s.stage_id === "clarify")?.status ===
          "waiting_for_input"
        );
      });

      const listedWhileWaiting = await jsonFetch(`${base}/api/runs`);
      expect(listedWhileWaiting.status).toBe(200);
      const waitingRow = listedWhileWaiting.body.runs.find(
        (r: { run_id: string }) => r.run_id === runId,
      );
      expect(waitingRow?.waiting_stage_id).toBe("clarify");
      expect(waitingRow?.waiting_summary).toBe(
        "What should the module name be?",
      );
      expect(waitingRow?.waiting_kind).toBe("free_text");
      expect(waitingRow?.waiting_prompt_id).toBe("prompt-1");
      expect(waitingRow?.stages).toEqual([
        { id: "clarify", status: "waiting_for_input", attempt_count: 1 },
      ]);

      const waitingDetail = await jsonFetch(
        `${base}/api/runs/${encodeURIComponent(runId)}`,
      );
      expect(waitingDetail.status).toBe(200);
      expect(waitingDetail.body.status).toBe("running");
      expect(waitingDetail.body.waiting_stage_id).toBe("clarify");
      expect(waitingDetail.body.waiting_summary).toBe(
        "What should the module name be?",
      );
      expect(waitingDetail.body.waiting_kind).toBe("free_text");
      expect(waitingDetail.body.waiting_prompt_id).toBe("prompt-1");

      const answered = await jsonFetch(
        `${base}/api/runs/${encodeURIComponent(runId)}/stages/clarify/answer`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(freeTextAnswer),
        },
      );
      expect(answered.status).toBe(202);
      expect(answered.body).toEqual({ ok: true });

      await waitFor(async () => {
        const detail = await store.readRun(LOCAL_OWNER, runId);
        return detail.status === "succeeded";
      });

      const after = await store.readRun(LOCAL_OWNER, runId);
      expect(
        after.stages.find((s) => s.stage_id === "clarify")?.status,
      ).toBe("succeeded");
    } finally {
      await closeServer(server);
    }
  });

  it("GET list/detail expose waiting_stage_ids during dual sibling wait", async () => {
    const promptA: AskOperatorPrompt = {
      kind: "free_text",
      id: "prompt-a",
      message: "Question for branch A?",
    };
    const promptB: AskOperatorPrompt = {
      kind: "free_text",
      id: "prompt-b",
      message: "Question for branch B?",
    };
    const answerA = {
      promptId: "prompt-a",
      kind: "free_text" as const,
      text: "answer-a",
    };
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-mw-"));
    const clarifyAgent = scriptedFakeAgent([
      {
        type: "emit",
        envelope: {
          status: "success",
          summary: "ancestor",
          artifacts: [],
        },
      },
    ]);
    const branchAAgent = scriptedFakeAgent([
      {
        type: "wait_then_emit",
        waitRequests: [promptA],
        envelope: {
          status: "success",
          summary: "branch-a",
          artifacts: [],
        },
      },
    ]);
    const branchBAgent = scriptedFakeAgent([
      {
        type: "wait_then_emit",
        waitRequests: [promptB],
        envelope: {
          status: "success",
          summary: "branch-b",
          artifacts: [],
        },
      },
    ]);
    const branchCAgent = scriptedFakeAgent([
      {
        type: "emit",
        envelope: {
          status: "success",
          summary: "branch-c",
          artifacts: [],
        },
      },
    ]);
    const agent = {
      openStage(input: Parameters<typeof clarifyAgent.openStage>[0]) {
        if (input.stage.id === "clarify") return clarifyAgent.openStage(input);
        if (input.stage.id === "branch-a") return branchAAgent.openStage(input);
        if (input.stage.id === "branch-b") return branchBAgent.openStage(input);
        if (input.stage.id === "branch-c") return branchCAgent.openStage(input);
        return clarifyAgent.openStage(input);
      },
      runStage(input: Parameters<typeof clarifyAgent.runStage>[0]) {
        const handle = agent.openStage(input);
        return (async () => {
          const event = await handle.next();
          await handle.close();
          if (event.status === "waiting_for_input") {
            return { ok: false as const, reason: "wait" };
          }
          return event.result;
        })();
      },
    };
    const { server, base, store } = await withServer(root, agent);

    try {
      const started = await startNetRun(base, "parallel-hitl-multi-wait");
      expect(started.status).toBe(202);
      const runId = started.body.runId as string;

      await waitFor(async () => {
        const detail = await store.readRun(LOCAL_OWNER, runId);
        const a = detail.stages.find((s) => s.stage_id === "branch-a");
        const b = detail.stages.find((s) => s.stage_id === "branch-b");
        return a?.status === "waiting_for_input" && b?.status === "waiting_for_input";
      });

      const listedWhileWaiting = await jsonFetch(`${base}/api/runs`);
      const waitingRow = listedWhileWaiting.body.runs.find(
        (r: { run_id: string }) => r.run_id === runId,
      );
      expect(waitingRow?.waiting_stage_ids).toEqual(["branch-a", "branch-b"]);
      expect(waitingRow?.waiting_stage_id).toBe("branch-a");
      expect(waitingRow?.stages).toEqual(
        expect.arrayContaining([
          { id: "branch-a", status: "waiting_for_input", attempt_count: 1 },
          { id: "branch-b", status: "waiting_for_input", attempt_count: 1 },
        ]),
      );

      const waitingDetail = await jsonFetch(
        `${base}/api/runs/${encodeURIComponent(runId)}`,
      );
      expect(waitingDetail.body.waiting_stage_ids).toEqual([
        "branch-a",
        "branch-b",
      ]);

      const answered = await jsonFetch(
        `${base}/api/runs/${encodeURIComponent(runId)}/stages/branch-a/answer`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(answerA),
        },
      );
      expect(answered.status).toBe(202);

      await waitFor(async () => {
        const detail = await store.readRun(LOCAL_OWNER, runId);
        return (
          detail.stages.find((s) => s.stage_id === "branch-a")?.status ===
          "succeeded"
        );
      });

      const afterPartial = await jsonFetch(
        `${base}/api/runs/${encodeURIComponent(runId)}`,
      );
      expect(
        afterPartial.body.stages.find(
          (s: { stage_id: string }) => s.stage_id === "branch-b",
        )?.status,
      ).toBe("waiting_for_input");
      expect(afterPartial.body.waiting_stage_ids).toEqual(["branch-b"]);
    } finally {
      await closeServer(server);
    }
  });

  it("GET run detail exposes pipeline_track during fan-out mid-run", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-track-"));
    let releaseImproves: () => void = () => undefined;
    const improveGate = new Promise<void>((resolve) => {
      releaseImproves = resolve;
    });
    const reconAgent = scriptedFakeAgent([
      {
        type: "emit",
        envelope: {
          status: "success",
          summary: "recon complete",
          artifacts: [],
        },
      },
    ]);
    const agent = {
      openStage(input: Parameters<typeof reconAgent.openStage>[0]) {
        if (input.stage.id === "recon") return reconAgent.openStage(input);
        return createCompletedOnlyStageHandle({
          stageId: input.stage.id,
          run: async () => {
            await improveGate;
            return {
              ok: true as const,
              envelope: {
                status: "success" as const,
                summary: `${input.stage.id} done`,
                artifacts: [],
                payload: {},
              },
            };
          },
        });
      },
      runStage(input: Parameters<typeof reconAgent.runStage>[0]) {
        const handle = agent.openStage(input);
        return (async () => {
          const event = await handle.next();
          await handle.close();
          if (event.status === "waiting_for_input") {
            return { ok: false as const, reason: "wait" };
          }
          return event.result;
        })();
      },
    };
    const { server, base, store } = await withServer(root, agent);

    try {
      const started = await startNetRun(base, "parallel-track-fanout");
      expect(started.status).toBe(202);
      const runId = started.body.runId as string;

      await waitFor(async () => {
        const detail = await store.readRun(LOCAL_OWNER, runId);
        const improves = ["improve-a", "improve-b", "improve-c"].map((id) =>
          detail.stages.find((s) => s.stage_id === id),
        );
        return (
          detail.stages.find((s) => s.stage_id === "recon")?.status ===
            "succeeded" &&
          improves.every((s) => s?.status === "running")
        );
      });

      const midDetail = await jsonFetch(
        `${base}/api/runs/${encodeURIComponent(runId)}`,
      );
      expect(midDetail.status).toBe(200);
      const track = midDetail.body.pipeline_track;
      expect(track.nodes.find((n: { stage_id: string }) => n.stage_id === "recon")?.layer).toBe(0);
      const siblings = track.nodes.filter((n: { stage_id: string }) =>
        ["improve-a", "improve-b", "improve-c"].includes(n.stage_id),
      );
      expect(siblings).toHaveLength(3);
      expect(siblings.every((n: { layer: number }) => n.layer === 1)).toBe(true);
      expect(siblings.every((n: { status: string }) => n.status === "running")).toBe(
        true,
      );
      expect(track.edges).toEqual(
        expect.arrayContaining([
          {
            from: "recon",
            to: "improve-a",
            envelope_summary: "recon complete",
          },
        ]),
      );

      const listed = await jsonFetch(`${base}/api/runs`);
      const row = listed.body.runs.find(
        (r: { run_id: string }) => r.run_id === runId,
      );
      expect(row?.pipeline_track).toBeUndefined();

      releaseImproves();
      await waitUntilIdleHealth(base);
    } finally {
      releaseImproves();
      await closeServer(server);
    }
  });

  it("GET run detail exposes diamond inbound edges and accepted-failure success", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-diamond-"));
    const store = createRunStore({ rootDir: root });
    const diamond = await seedDiamondRun(store, "diamond-fan-in", {
      clarify: "succeeded",
      research: "succeeded",
      validation: "pending",
      synthesize: "pending",
    }, "running");
    const accepted = await seedDiamondRun(
      store,
      "diamond-fan-in-accepted",
      {
        clarify: "succeeded",
        research: "failed",
        validation: "succeeded",
        synthesize: "succeeded",
      },
      "succeeded",
    );
    const { server, base } = await withServer(root, scriptedFakeAgent([]), store);

    try {
      const trackDetail = await jsonFetch(
        `${base}/api/runs/${encodeURIComponent(diamond.runId)}`,
      );
      expect(trackDetail.status).toBe(200);
      expect(
        trackDetail.body.pipeline_track.edges.filter(
          (e: { to: string }) => e.to === "synthesize",
        ),
      ).toEqual([
        { from: "research", to: "synthesize" },
        { from: "validation", to: "synthesize" },
      ]);

      const acceptedDetail = await jsonFetch(
        `${base}/api/runs/${encodeURIComponent(accepted.runId)}`,
      );
      expect(acceptedDetail.status).toBe(200);
      expect(acceptedDetail.body.status).toBe("succeeded");
      expect(
        acceptedDetail.body.stages.find(
          (s: { stage_id: string }) => s.stage_id === "research",
        )?.status,
      ).toBe("failed");
    } finally {
      await closeServer(server);
    }
  });

  it("GET /api/runs includes compact stages and failed fields", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-list-fail-"));
    const { server, base, store } = await withServer(
      root,
      scriptedFakeAgent([]),
    );

    try {
      const created = await store.createRun({
        owner: LOCAL_OWNER,
        pipelineId: "docs-only",
        taskYaml: "id: t\ngoal: fail\n",
        taskId: "t",
      });
      await store.appendStageEvent(LOCAL_OWNER, created.runId, "clarify", { event: "started" });
      await store.appendStageEvent(LOCAL_OWNER, created.runId, "verify", { event: "started" });
      await store.appendStageEvent(LOCAL_OWNER, created.runId, "verify", {
        event: "failed",
        reason: "envelope payload failed schema",
      });

      const listed = await jsonFetch(`${base}/api/runs`);
      expect(listed.status).toBe(200);
      const row = listed.body.runs.find(
        (r: { run_id: string }) => r.run_id === created.runId,
      );
      expect(row?.status).toBe("failed");
      expect(row?.failed_stage_id).toBe("verify");
      expect(row?.failed_reason).toBe("envelope payload failed schema");
      expect(row?.waiting_stage_id).toBeUndefined();
      expect(row?.stages).toEqual([
        { id: "clarify", status: "running", attempt_count: 1 },
        { id: "verify", status: "failed", attempt_count: 1 },
      ]);
    } finally {
      await closeServer(server);
    }
  });

  it.each<{ kind: string; prompt: AskOperatorPrompt; answer: Record<string, unknown> }>([
    {
      kind: "confirm",
      prompt: {
        kind: "confirm",
        id: "confirm-proceed",
        message: "Proceed with the plan?",
      },
      answer: { promptId: "confirm-proceed", kind: "confirm", decision: "accept" },
    },
    {
      kind: "multi_question",
      prompt: {
        kind: "multi_question",
        id: "ae3-clarifications",
        questions: [
          { id: "q-module", kind: "free_text", message: "What is the module name?" },
          { id: "q-owner", kind: "free_text", message: "Who owns this module?" },
        ],
      },
      answer: {
        promptId: "ae3-clarifications",
        kind: "multi_question",
        answers: {
          "q-module": { kind: "free_text", text: "payments" },
          "q-owner": { kind: "free_text", text: "platform-team" },
        },
      },
    },
  ])("POST answer delivers T2 $kind into waiting stage (202)", async ({ prompt, answer }) => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-t2-"));
    const agent = scriptedFakeAgent([
      {
        type: "wait_then_emit",
        waitRequests: [prompt],
        envelope: { status: "success", summary: "t2-ok", artifacts: [] },
      },
    ]);
    const { server, base, store } = await withServer(root, agent);

    try {
      const started = await startNetRun(base, "single");
      expect(started.status).toBe(202);
      const runId = started.body.runId as string;

      await waitFor(async () => {
        const detail = await store.readRun(LOCAL_OWNER, runId);
        return (
          detail.stages.find((s) => s.stage_id === "clarify")?.status ===
          "waiting_for_input"
        );
      });

      const answered = await jsonFetch(
        `${base}/api/runs/${encodeURIComponent(runId)}/stages/clarify/answer`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(answer),
        },
      );
      expect(answered.status).toBe(202);
      expect(answered.body).toEqual({ ok: true });

      await waitFor(async () => {
        const detail = await store.readRun(LOCAL_OWNER, runId);
        return detail.status === "succeeded";
      });
    } finally {
      await closeServer(server);
    }
  });

  it("POST answer returns 409 when stage is not waiting", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-409-"));
    const agent = scriptedFakeAgent([
      {
        type: "emit",
        envelope: {
          status: "success",
          summary: "clarify-ok",
          artifacts: ["stages/clarify/attempts/1/artifacts/a.md"],
        },
      },
    ]);
    const { server, base, store } = await withServer(root, agent);

    try {
      const started = await startNetRun(base, "single");
      expect(started.status).toBe(202);
      const runId = started.body.runId as string;

      await waitFor(async () => {
        const detail = await store.readRun(LOCAL_OWNER, runId);
        return detail.status === "succeeded";
      });

      const answered = await jsonFetch(
        `${base}/api/runs/${encodeURIComponent(runId)}/stages/clarify/answer`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(freeTextAnswer),
        },
      );
      expect(answered.status).toBe(409);
      expect(answered.body.error).toMatch(/not waiting/i);
    } finally {
      await closeServer(server);
    }
  });

  it.each([
    {
      decision: "continue" as const,
      reason: "ship the brief",
      effect: "continued",
      submit: { type: "emit" as const, envelope: okEnvelope("submit-ok") },
      runStatus: "succeeded",
      terminalEvent: "succeeded",
    },
    {
      decision: "abandon" as const,
      reason: "operator abandoned",
      effect: "abandoned",
      submit: { type: "throw" as const, message: "submit must not run" },
      runStatus: "failed",
      terminalEvent: "failed",
    },
  ])(
    "POST feedback-decision $decision settles a wait_for_human loop (202)",
    async ({ decision, reason, effect, submit, runStatus, terminalEvent }) => {
      const root = await mkdtemp(path.join(tmpdir(), "sf-http-fb-dec-"));
      const sendBack: StageEnvelope = {
        status: "success",
        summary: "send-back",
        artifacts: [],
        feedback_loop: { action: "send_back", target: "implement" },
      };
      const agent = stageKeyedAgent({
        plan: [{ type: "emit", envelope: okEnvelope("plan-ok") }],
        implement: [
          { type: "emit", envelope: okEnvelope("implement-1") },
          { type: "emit", envelope: okEnvelope("implement-2") },
        ],
        review: [
          { type: "emit", envelope: sendBack },
          { type: "emit", envelope: sendBack },
        ],
        submit: [submit],
      });
      const { server, base, store } = await withServer(root, agent);

      try {
        const started = await startNetRun(base, "feedback-loop-wait-human");
        expect(started.status).toBe(202);
        const runId = started.body.runId as string;

        await waitFor(async () => {
          const detail = await store.readRun(LOCAL_OWNER, runId);
          return detail.active_feedback_loop?.state === "waiting_for_human";
        });
        await waitUntilIdleHealth(base);

        const waitingDetail = await jsonFetch(
          `${base}/api/runs/${encodeURIComponent(runId)}`,
        );
        expect(waitingDetail.status).toBe(200);
        expect(waitingDetail.body.waiting_kind).toBe("feedback_loop_decision");
        expect(waitingDetail.body.active_feedback_loop?.state).toBe(
          "waiting_for_human",
        );
        const loopId = waitingDetail.body.active_feedback_loop.loop_id as string;

        const decided = await jsonFetch(
          `${base}/api/runs/${encodeURIComponent(runId)}/stages/review/feedback-decision`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ decision, reason }),
          },
        );
        expect(decided.status).toBe(202);
        expect(decided.body).toEqual({ ok: true, effect, loopId });

        await waitFor(async () => {
          const detail = await store.readRun(LOCAL_OWNER, runId);
          return detail.status === runStatus;
        });
        const events = await store.listStageEvents(LOCAL_OWNER, runId, "review");
        const names = events.map((e) => e.event);
        const waitIdx = names.lastIndexOf("waiting_for_input");
        const decidedIdx = names.indexOf("feedback_loop_decided", waitIdx + 1);
        const terminalIdx = names.indexOf(terminalEvent, decidedIdx + 1);
        expect(decidedIdx).toBeGreaterThan(waitIdx);
        expect(terminalIdx).toBeGreaterThan(decidedIdx);
        expect(events[decidedIdx]).toMatchObject({
          event: "feedback_loop_decided",
          decision,
          loopId,
          reason,
        });
        if (decision === "abandon") {
          expect(events[terminalIdx]).toMatchObject({ event: "failed", reason });
        }
      } finally {
        await closeServer(server);
      }
    },
  );

  it("POST answer returns 400 for malformed or mismatched T2 body", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-400-"));
    const agent = scriptedFakeAgent([
      {
        type: "wait_then_emit",
        waitRequests: [freeTextPrompt],
        envelope: {
          status: "success",
          summary: "clarify-ok",
          artifacts: ["stages/clarify/attempts/1/artifacts/a.md"],
        },
      },
    ]);
    const { server, base, store } = await withServer(root, agent);

    try {
      const started = await startNetRun(base, "single");
      expect(started.status).toBe(202);
      const runId = started.body.runId as string;

      await waitFor(async () => {
        const detail = await store.readRun(LOCAL_OWNER, runId);
        return (
          detail.stages.find((s) => s.stage_id === "clarify")?.status ===
          "waiting_for_input"
        );
      });

      const malformed = await jsonFetch(
        `${base}/api/runs/${encodeURIComponent(runId)}/stages/clarify/answer`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ kind: "free_text", text: "no promptId" }),
        },
      );
      expect(malformed.status).toBe(400);

      const mismatched = await jsonFetch(
        `${base}/api/runs/${encodeURIComponent(runId)}/stages/clarify/answer`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            promptId: "prompt-1",
            kind: "confirm",
            decision: "accept",
          }),
        },
      );
      expect(mismatched.status).toBe(400);

      const stillWaiting = await store.readRun(LOCAL_OWNER, runId);
      expect(
        stillWaiting.stages.find((s) => s.stage_id === "clarify")?.status,
      ).toBe("waiting_for_input");
    } finally {
      await closeServer(server);
    }
  });

  it("GET /api/health exposes multi-active capacity (not exclusive inFlight)", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-health-"));
    const agent = scriptedFakeAgent([
      {
        type: "wait_then_emit",
        waitRequests: [freeTextPrompt],
        envelope: {
          status: "success",
          summary: "a-ok",
          artifacts: [],
        },
      },
      {
        type: "wait_then_emit",
        waitRequests: [freeTextPrompt],
        envelope: {
          status: "success",
          summary: "b-ok",
          artifacts: [],
        },
      },
    ]);
    const { server, base } = await withServer(root, agent, undefined, {
      maxConcurrent: 2,
    });

    try {
      const idle = await jsonFetch(`${base}/api/health`);
      expect(idle.status).toBe(200);
      expect(idle.body).toMatchObject({
        ok: true,
        activeRunIds: [],
        activeCount: 0,
        maxConcurrent: 2,
        slotsAvailable: 2,
        queuedCount: 0,
        activeStageProcesses: 0,
        maxActiveStageProcesses: expect.any(Number),
        stage_env_passthrough: expect.any(Boolean),
        disk: {
          runs_bytes: expect.any(Number),
          worktrees_bytes: expect.any(Number),
          repos_bytes: expect.any(Number),
          state_db_bytes: expect.any(Number),
          a2a_artifacts_bytes: expect.any(Number),
          cache_bytes: expect.any(Number),
          free_bytes: expect.any(Number),
        },
        proxy: expect.any(Object),
        container: expect.any(Object),
        cache: expect.any(Object),
      });
      expect(idle.body).not.toHaveProperty("inFlight");
      for (const key of Object.keys(idle.body.disk) as Array<
        keyof typeof idle.body.disk
      >) {
        expect(idle.body.disk[key]).toBeGreaterThanOrEqual(0);
      }

      const first = await jsonFetch(`${base}/api/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pipeline: netPipeline("single"),
          task: { id: "a", goal: "first" },
        }),
      });
      const second = await jsonFetch(`${base}/api/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pipeline: netPipeline("single"),
          task: { id: "b", goal: "second" },
        }),
      });
      expect(first.status).toBe(202);
      expect(second.status).toBe(202);
      const runA = first.body.runId as string;
      const runB = second.body.runId as string;

      await waitFor(async () => {
        const health = await jsonFetch(`${base}/api/health`);
        return (
          health.body.activeCount === 2 &&
          Array.isArray(health.body.activeRunIds) &&
          health.body.activeRunIds.includes(runA) &&
          health.body.activeRunIds.includes(runB)
        );
      });

      const busy = await jsonFetch(`${base}/api/health`);
      expect(busy.body).toMatchObject({
        ok: true,
        activeCount: 2,
        maxConcurrent: 2,
        slotsAvailable: 0,
      });
      expect(busy.body.activeRunIds).toEqual(
        expect.arrayContaining([runA, runB]),
      );
      expect(busy.body.activeRunIds).toHaveLength(2);
      expect(busy.body).not.toHaveProperty("inFlight");
    } finally {
      await closeServer(server);
    }
  });

  it("POST /api/runs returns structured busy_capacity vs busy_checkout", async () => {
    const previousMaxQueued = process.env.STAGEFLOW_MAX_QUEUED;
    process.env.STAGEFLOW_MAX_QUEUED = "0";
    try {
      const root = await mkdtemp(path.join(tmpdir(), "sf-http-busy-"));
      const checkout = await mkdtemp(path.join(tmpdir(), "sf-http-co-"));
      const agent = scriptedFakeAgent([
        {
          type: "wait_then_emit",
          waitRequests: [freeTextPrompt],
          envelope: {
            status: "success",
            summary: "hold",
            artifacts: [],
          },
        },
      ]);
      const { server, base } = await withServer(root, agent, undefined, {
        maxConcurrent: 1,
      });

      try {
        const first = await jsonFetch(`${base}/api/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pipeline: netPipeline("single"),
            task: { id: "holder", goal: "hold slot", checkout },
          }),
        });
        expect(first.status).toBe(202);
        const holderId = first.body.runId as string;

        await waitFor(async () => {
          const health = await jsonFetch(`${base}/api/health`);
          return health.body.activeRunIds?.includes(holderId);
        });

        const capacity = await jsonFetch(`${base}/api/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pipeline: netPipeline("single"),
            task: { id: "cap", goal: "over max" },
          }),
        });
        expect(capacity.status).toBe(409);
        expect(capacity.body.code).toBe("busy_capacity");
        expect(capacity.body.error).toBeTruthy();
        expect(capacity.body.activeCount).toBe(1);
        expect(capacity.body.maxConcurrent).toBe(1);
        expect(capacity.body.activeRunIds).toEqual([holderId]);
        expect(capacity.body).not.toHaveProperty("conflictingRunId");

        const otherRoot = await mkdtemp(path.join(tmpdir(), "sf-http-busy2-"));
        const otherAgent = scriptedFakeAgent([
          {
            type: "wait_then_emit",
            waitRequests: [freeTextPrompt],
            envelope: {
              status: "success",
              summary: "hold2",
              artifacts: [],
            },
          },
        ]);
        const other = await withServer(otherRoot, otherAgent, undefined, {
          maxConcurrent: 3,
        });
        try {
          const bound = await jsonFetch(`${other.base}/api/runs`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              pipeline: netPipeline("single"),
              task: { id: "a", goal: "first", checkout },
            }),
          });
          expect(bound.status).toBe(202);
          const conflictId = bound.body.runId as string;
          await waitFor(async () => {
            const health = await jsonFetch(`${other.base}/api/health`);
            return health.body.activeRunIds?.includes(conflictId);
          });

          const checkoutBusy = await jsonFetch(`${other.base}/api/runs`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              pipeline: netPipeline("single"),
              task: { id: "b", goal: "same checkout", checkout },
            }),
          });
          expect(checkoutBusy.status).toBe(409);
          expect(checkoutBusy.body.code).toBe("busy_checkout");
          expect(checkoutBusy.body.conflictingRunId).toBe(conflictId);
          expect(checkoutBusy.body.conflictingCheckout).toBeTruthy();
          expect(checkoutBusy.body.activeRunIds).toEqual([conflictId]);
          expect(checkoutBusy.body.maxConcurrent).toBe(3);
        } finally {
          await closeServer(other.server);
        }
      } finally {
        await closeServer(server);
      }
    } finally {
      if (previousMaxQueued === undefined) {
        delete process.env.STAGEFLOW_MAX_QUEUED;
      } else {
        process.env.STAGEFLOW_MAX_QUEUED = previousMaxQueued;
      }
    }
  });

  it("GET artifact returns UTF-8 text; rejects escape and missing", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-art-"));
    const store = createRunStore({ rootDir: root });
    const created = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: a\ngoal: g\n",
      taskId: "a",
    });
    const rel = path.join("stages", "clarify", "attempts", "1", "artifacts", "note.txt");
    await mkdir(
      path.join(created.workspaceDir, "stages", "clarify", "attempts", "1", "artifacts"),
      { recursive: true },
    );
    await writeFile(
      path.join(created.workspaceDir, rel),
      "hello artifact",
      "utf8",
    );

    const agent = scriptedFakeAgent([]);
    const { server, base } = await withServer(root, agent, store);

    try {
      const ok = await fetch(
        `${base}/api/runs/${encodeURIComponent(created.runId)}/artifact?path=${encodeURIComponent(rel)}`,
      );
      expect(ok.status).toBe(200);
      expect(ok.headers.get("content-type")).toMatch(/text\/plain/);
      expect(await ok.text()).toBe("hello artifact");

      const escaped = await jsonFetch(
        `${base}/api/runs/${encodeURIComponent(created.runId)}/artifact?path=${encodeURIComponent("../outside.txt")}`,
      );
      expect(escaped.status).toBe(400);

      const missing = await jsonFetch(
        `${base}/api/runs/${encodeURIComponent(created.runId)}/artifact?path=${encodeURIComponent("stages/clarify/attempts/1/artifacts/nope.txt")}`,
      );
      expect(missing.status).toBe(404);
    } finally {
      await closeServer(server);
    }
  });

  it("GET artifact returns image bytes with image content-type", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-art-png-"));
    const store = createRunStore({ rootDir: root });
    const created = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: a\ngoal: g\n",
      taskId: "a",
    });
    const rel = path.join("stages", "screenshot", "attempts", "1", "artifacts", "page.png");
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    await mkdir(
      path.join(created.workspaceDir, "stages", "screenshot", "attempts", "1", "artifacts"),
      { recursive: true },
    );
    await writeFile(path.join(created.workspaceDir, rel), png);

    const agent = scriptedFakeAgent([]);
    const { server, base } = await withServer(root, agent, store);

    try {
      const ok = await fetch(
        `${base}/api/runs/${encodeURIComponent(created.runId)}/artifact?path=${encodeURIComponent(rel)}`,
      );
      expect(ok.status).toBe(200);
      expect(ok.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await ok.arrayBuffer())).toEqual(png);
    } finally {
      await closeServer(server);
    }
  });

  it("POST /api/settings updates maxConcurrent, persists, and 400s invalid bodies", async () => {
    const previousHome = process.env.HOME;
    const home = await mkdtemp(path.join(tmpdir(), "sf-http-settings-home-"));
    process.env.HOME = home;
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-settings-"));
    const { server, base } = await withServer(
      root,
      scriptedFakeAgent([]),
      undefined,
      { maxConcurrent: 2, cwd: root },
    );

    try {
      const raised = await jsonFetch(`${base}/api/settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ maxConcurrent: 4 }),
      });
      expect(raised.status).toBe(200);
      expect(raised.body).toMatchObject({
        ok: true,
        maxConcurrent: 4,
        activeCount: 0,
        slotsAvailable: 4,
      });

      const health = await jsonFetch(`${base}/api/health`);
      expect(health.body.maxConcurrent).toBe(4);

      const persisted = JSON.parse(
        await readFile(globalSettingsFilePath(), "utf8"),
      ) as { maxConcurrent: number };
      expect(persisted.maxConcurrent).toBe(4);

      const invalid = await jsonFetch(`${base}/api/settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ maxConcurrent: 0 }),
      });
      expect(invalid.status).toBe(400);
      expect(invalid.body.error).toBe(INVALID_SLOT_COUNT_MESSAGE);

      const missing = await jsonFetch(`${base}/api/settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(missing.status).toBe(400);
    } finally {
      await closeServer(server);
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
    }
  });

  it("POST /api/settings lowering the cap does not evict active runs", async () => {
    const previousHome = process.env.HOME;
    const previousMaxQueued = process.env.STAGEFLOW_MAX_QUEUED;
    process.env.STAGEFLOW_MAX_QUEUED = "0";
    const home = await mkdtemp(path.join(tmpdir(), "sf-http-settings-lower-home-"));
    process.env.HOME = home;
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-settings-lower-"));
    const agent = scriptedFakeAgent([
      {
        type: "wait_then_emit",
        waitRequests: [freeTextPrompt],
        envelope: {
          status: "success",
          summary: "hold",
          artifacts: [],
        },
      },
    ]);
    const { server, base } = await withServer(root, agent, undefined, {
      maxConcurrent: 2,
    });

    try {
      const first = await jsonFetch(`${base}/api/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pipeline: netPipeline("single"),
          task: { id: "holder", goal: "hold slot" },
        }),
      });
      expect(first.status).toBe(202);
      const runId = first.body.runId as string;

      await waitFor(async () => {
        const health = await jsonFetch(`${base}/api/health`);
        return health.body.activeCount === 1 && health.body.activeRunIds.includes(runId);
      });

      const lowered = await jsonFetch(`${base}/api/settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ maxConcurrent: 1 }),
      });
      expect(lowered.status).toBe(200);
      expect(lowered.body).toMatchObject({
        maxConcurrent: 1,
        activeCount: 1,
        slotsAvailable: 0,
      });
      expect(lowered.body.activeRunIds).toEqual([runId]);

      await waitFor(async () => {
        const detail = await jsonFetch(
          `${base}/api/runs/${encodeURIComponent(runId)}`,
        );
        return (
          detail.status === 200 &&
          detail.body.stages.some(
            (s: { status: string }) => s.status === "waiting_for_input",
          )
        );
      });
      const stillWaiting = await jsonFetch(`${base}/api/runs/${encodeURIComponent(runId)}`);
      expect(stillWaiting.status).toBe(200);
      expect(
        stillWaiting.body.stages.some(
          (s: { status: string }) => s.status === "waiting_for_input",
        ),
      ).toBe(true);

      const over = await jsonFetch(`${base}/api/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pipeline: netPipeline("single"),
          task: { id: "blocked", goal: "should 409" },
        }),
      });
      expect(over.status).toBe(409);
      expect(over.body.code).toBe("busy_capacity");
    } finally {
      await closeServer(server);
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
      if (previousMaxQueued === undefined) {
        delete process.env.STAGEFLOW_MAX_QUEUED;
      } else {
        process.env.STAGEFLOW_MAX_QUEUED = previousMaxQueued;
      }
    }
  });

  it("GET /api/health reads maxConcurrent from settings.json when not injected", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-settings-boot-"));
    bindStageflowHomeForTests(root);
    await mkdir(path.dirname(globalSettingsFilePath()), { recursive: true });
    await writeFile(
      globalSettingsFilePath(),
      `${JSON.stringify({ maxConcurrent: 6 }, null, 2)}\n`,
    );
    const { server, base } = await withServer(
      root,
      scriptedFakeAgent([]),
      undefined,
      { cwd: root },
    );

    try {
      const health = await jsonFetch(`${base}/api/health`);
      expect(health.status).toBe(200);
      expect(health.body.maxConcurrent).toBe(6);
      expect(health.body.slotsAvailable).toBe(6);
    } finally {
      await closeServer(server);
      resetGlobalStageflowHomeForTests();
    }
  });

  it("lists Pi extensions from injected agentDir and cwd", async () => {
    const previousHome = process.env.HOME;
    const home = await mkdtemp(path.join(tmpdir(), "sf-http-ext-home-"));
    const cwd = await mkdtemp(path.join(tmpdir(), "sf-http-ext-cwd-"));
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-ext-root-"));
    const agentDir = path.join(home, ".pi", "agent");
    process.env.HOME = home;

    try {
      const extDir = path.join(agentDir, "extensions");
      await mkdir(extDir, { recursive: true });
      await writeFile(
        path.join(extDir, "http-fixture-ext.ts"),
        "export default function () {}\n",
        "utf8",
      );
      const pkgDir = path.join(home, "http-local-pkg");
      await mkdir(pkgDir, { recursive: true });
      await writeFile(
        path.join(pkgDir, "package.json"),
        JSON.stringify({
          name: "sf-http-fixture-pkg",
          pi: { extensions: ["hello.ts"] },
        }),
        "utf8",
      );
      await writeFile(
        path.join(pkgDir, "hello.ts"),
        "export default function () {}\n",
        "utf8",
      );
      await writeFile(
        path.join(agentDir, "settings.json"),
        JSON.stringify({ packages: [pkgDir] }),
        "utf8",
      );

      const { server, base } = await withServer(
        root,
        scriptedFakeAgent([]),
        createRunStore({ rootDir: root }),
        { cwd, agentDir },
      );

      try {
        const listed = await jsonFetch(`${base}/api/extensions`);
        expect(listed.status).toBe(200);
        const names = (
          listed.body.extensions as { name: string }[]
        ).map((e) => e.name);
        expect(names).toContain("http-fixture-ext");
        const sources = (
          listed.body.packages as { source: string }[]
        ).map((p) => p.source);
        expect(sources).toContain(pkgDir);
      } finally {
        await closeServer(server);
      }
    } finally {
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
    }
  });

  it("lists Pi skills from injected agentDir and cwd", async () => {
    const previousHome = process.env.HOME;
    const home = await mkdtemp(path.join(tmpdir(), "sf-http-skills-home-"));
    const cwd = await mkdtemp(path.join(tmpdir(), "sf-http-skills-cwd-"));
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-skills-root-"));
    const agentDir = path.join(home, ".pi", "agent");
    process.env.HOME = home;

    try {
      const skillDir = path.join(agentDir, "skills", "http-fixture-skill");
      await mkdir(skillDir, { recursive: true });
      await writeFile(
        path.join(skillDir, "SKILL.md"),
        "---\nname: http-fixture-skill\ndescription: HTTP catalog fixture.\n---\n# Fixture\n",
        "utf8",
      );

      const { server, base } = await withServer(
        root,
        scriptedFakeAgent([]),
        createRunStore({ rootDir: root }),
        { cwd, agentDir },
      );

      try {
        const listed = await jsonFetch(`${base}/api/skills`);
        expect(listed.status).toBe(200);
        const names = (listed.body.skills as { name: string }[]).map((s) => s.name);
        expect(names).toContain("http-fixture-skill");
        expect(listed.body.diagnostics).toEqual(expect.any(Array));
      } finally {
        await closeServer(server);
      }
    } finally {
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
    }
  });

  it("GET /api/skills and /api/skills/usage without project_root return 200 under multi-root", async () => {
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-skills-multiroot-"));
    const { root: repoA, cleanup: cleanupA } = await initTempGitRepo();
    const { root: repoB, cleanup: cleanupB } = await initTempGitRepo();
    clearFindProjectRootCacheForTests();
    for (const repo of [repoA, repoB]) {
      await writeFile(
        path.join(repo, "stageflow.yaml"),
        [
          "version: 1",
          "catalog:",
          "  pipelines:",
          "    - .",
          "  tasks:",
          "    - .",
          "",
        ].join("\n"),
      );
    }
    const store = createRunStore({ rootDir: storeRoot });
    await store.ensureProject(LOCAL_OWNER, repoB);
    const { server, base } = await withServer(
      storeRoot,
      scriptedFakeAgent([]),
      store,
      { cwd: repoA },
    );
    try {
      const roots = await jsonFetch(`${base}/api/catalog/roots`);
      expect(roots.status).toBe(200);
      const registered = (roots.body.roots as { kind: string }[]).filter(
        (r) => r.kind === "registered",
      );
      expect(registered.length).toBeGreaterThanOrEqual(2);

      const skills = await jsonFetch(`${base}/api/skills`);
      expect(skills.status).toBe(200);
      expect(skills.body.skills).toEqual(expect.any(Array));

      const usage = await jsonFetch(`${base}/api/skills/usage`);
      expect(usage.status).toBe(200);
      expect(usage.body.usages).toEqual(expect.any(Object));
    } finally {
      clearFindProjectRootCacheForTests();
      await closeServer(server);
      await cleanupA();
      await cleanupB();
    }
  });

  it("POST /api/skills/install installs from file: command into workspace write root", async () => {
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-skill-install-"));
    const { root: repoRoot, cleanup } = await initTempGitRepo();
    clearFindProjectRootCacheForTests();
    const skillSource = path.join(fixtures, "skills", "test-skill-source");
    const { server, base } = await withServer(
      storeRoot,
      scriptedFakeAgent([]),
      undefined,
      { cwd: repoRoot },
    );
    try {
      const missing = await jsonFetch(`${base}/api/skills/install`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      expect(missing.status).toBe(400);
      expect(missing.body.error).toMatch(/command must be a non-empty string/);

      const badCommand = await jsonFetch(`${base}/api/skills/install`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ command: "npx skills add --skill only" }),
      });
      expect(badCommand.status).toBe(400);
      expect(badCommand.body.error).toMatch(/missing skill source/);

      const installed = await jsonFetch(`${base}/api/skills/install`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          command: `npx skills add ${pathToFileURL(skillSource).href} --skill test-skill`,
        }),
      });
      expect(installed.status).toBe(201);
      expect(installed.body.ok).toBe(true);
      expect(installed.body.skill_name).toBe("test-skill");
      const workspaceRoot = path.join(storeRoot, "workspace");
      const expectedDest = path.join(
        await realpath(workspaceRoot),
        ".pi",
        "skills",
        "test-skill",
      );
      expect(await realpath(installed.body.dest_path)).toBe(expectedDest);
      expect(await realpath(installed.body.project_root)).toBe(
        await realpath(workspaceRoot),
      );
      await access(path.join(workspaceRoot, ".pi", "skills", "test-skill", "SKILL.md"));

      const listed = await jsonFetch(
        `${base}/api/skills?project_root=${encodeURIComponent("workspace")}`,
      );
      expect(listed.status).toBe(200);
      const names = (listed.body.skills as { name: string }[]).map((s) => s.name);
      expect(names).toContain("test-skill");
    } finally {
      clearFindProjectRootCacheForTests();
      await closeServer(server);
      await cleanup();
    }
  });
  describe("POST stage retry", () => {
    it.each([
      { name: "succeeds (AE1)", second: "success" as const, finalStatus: "succeeded" },
      { name: "fails again (AE2)", second: "failure" as const, finalStatus: "failed" },
    ])(
      "returns 202 with same runId and attemptIndex 2 when the retried stage $name",
      async ({ second, finalStatus }) => {
        const root = await mkdtemp(path.join(tmpdir(), "sf-http-retry-ok-"));
        const agent = scriptedFakeAgent([
          {
            type: "emit",
            envelope: { status: "success", summary: "clarify-ok", artifacts: [] },
          },
          {
            type: "emit",
            envelope: { status: "failure", summary: "design-fail", artifacts: [] },
          },
          {
            type: "emit",
            envelope: { status: second, summary: "design-retry", artifacts: [] },
          },
          {
            type: "emit",
            envelope: { status: "success", summary: "plan-ok", artifacts: [] },
          },
        ]);
        const { server, base, store } = await withServer(root, agent);

        try {
          const started = await startNetRun(base, "linear-explicit");
          expect(started.status).toBe(202);
          const runId = started.body.runId as string;

          await waitFor(async () => {
            const meta = await store.readRunMeta(LOCAL_OWNER, runId);
            return meta.status === "failed";
          });

          const failedDetail = await jsonFetch(
            `${base}/api/runs/${encodeURIComponent(runId)}`,
          );
          const designBefore = failedDetail.body.stages.find(
            (s: { stage_id: string }) => s.stage_id === "design-doc",
          );
          expect(designBefore?.attempt_count).toBe(1);

          const retried = await postRetry(base, runId, "design-doc");
          expect(retried.status).toBe(202);
          expect(retried.body).toEqual({
            runId,
            stageId: "design-doc",
            attemptIndex: 2,
          });

          await waitFor(async () => {
            const detail = await store.readRun(LOCAL_OWNER, runId);
            const design = detail.stages.find((s) => s.stage_id === "design-doc");
            return (
              design?.attempt_count === 2 &&
              (await store.readRunMeta(LOCAL_OWNER, runId)).status === finalStatus
            );
          });

          const detail = await jsonFetch(
            `${base}/api/runs/${encodeURIComponent(runId)}`,
          );
          const design = detail.body.stages.find(
            (s: { stage_id: string }) => s.stage_id === "design-doc",
          );
          expect(design?.status).toBe(finalStatus);
          expect(design?.attempt_count).toBe(2);

          const trackNode = detail.body.pipeline_track.nodes.find(
            (n: { stage_id: string }) => n.stage_id === "design-doc",
          );
          expect(trackNode?.attempt_count).toBe(2);

          const listed = await jsonFetch(`${base}/api/runs`);
          const row = listed.body.runs.find(
            (r: { run_id: string }) => r.run_id === runId,
          );
          const compactDesign = row?.stages.find(
            (s: { id: string }) => s.id === "design-doc",
          );
          expect(compactDesign?.attempt_count).toBe(2);
        } finally {
          await closeServer(server);
        }
      },
    );

    it("allows retrying a succeeded stage on a failed run (succeeded-stage retry guard)", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "sf-http-retry-succ-"));
      const agent = scriptedFakeAgent([
        {
          type: "emit",
          envelope: { status: "success", summary: "clarify-ok", artifacts: [] },
        },
        {
          type: "emit",
          envelope: { status: "failure", summary: "design-fail", artifacts: [] },
        },
        {
          type: "emit",
          envelope: {
            status: "success",
            summary: "clarify-ok-retry",
            artifacts: [],
          },
        },
      ]);
      const { server, base, store } = await withServer(root, agent);

      try {
        const started = await startNetRun(base, "linear-explicit");
        const runId = started.body.runId as string;

        await waitFor(async () => {
          const meta = await store.readRunMeta(LOCAL_OWNER, runId);
          return meta.status === "failed";
        });

        const retried = await postRetry(base, runId, "clarify");
        expect(retried.status).toBe(202);
        expect(retried.body).toEqual({
          runId,
          stageId: "clarify",
          attemptIndex: 2,
        });

        await waitFor(async () => {
          const detail = await store.readRun(LOCAL_OWNER, runId);
          const clarify = detail.stages.find(
            (s: { stage_id: string }) => s.stage_id === "clarify",
          );
          return clarify?.status === "succeeded" && clarify.attempt_count === 2;
        });
      } finally {
        await closeServer(server);
      }
    });


    it("returns 409 hitl_not_retriable for waiting stage (AE3)", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "sf-http-retry-hitl-"));
      const agent = scriptedFakeAgent([
        {
          type: "wait_then_emit",
          waitRequests: [freeTextPrompt],
          envelope: {
            status: "success",
            summary: "clarify-ok",
            artifacts: [],
          },
        },
        {
          type: "emit",
          envelope: { status: "success", summary: "design-ok", artifacts: [] },
        },
        {
          type: "emit",
          envelope: { status: "success", summary: "plan-ok", artifacts: [] },
        },
      ]);
      const { server, base, store } = await withServer(root, agent);

      try {
        const started = await startNetRun(base, "linear-explicit");
        const runId = started.body.runId as string;

        await waitFor(async () => {
          const detail = await store.readRun(LOCAL_OWNER, runId);
          return detail.stages.some((s) => s.status === "waiting_for_input");
        });

        const retried = await postRetry(base, runId, "clarify");
        expect(retried.status).toBe(409);
        expect(retried.body.code).toBe("hitl_not_retriable");
      } finally {
        await closeServer(server);
      }
    });

    it("returns 409 run_not_retryable while run is active (AE6)", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "sf-http-retry-run-"));
      const agent = {
        openStage(input: { stage: { id: string } }) {
          return createCompletedOnlyStageHandle({
            stageId: input.stage.id,
            run: () => new Promise(() => {}),
          });
        },
        async runStage(input: { stage: { id: string } }) {
          const handle = this.openStage(input);
          const event = await handle.next();
          await handle.close();
          if (event.status === "waiting_for_input") {
            return { ok: false, reason: "wait" };
          }
          return event.result;
        },
      };
      const { server, base } = await withServer(root, agent);

      try {
        const started = await startNetRun(base, "linear-explicit");
        const runId = started.body.runId as string;

        await waitFor(async () => {
          const health = await jsonFetch(`${base}/api/health`);
          return health.body.activeCount > 0;
        });

        const retried = await postRetry(base, runId, "clarify");
        expect(retried.status).toBe(409);
        expect(retried.body.code).toBe("run_not_retryable");
      } finally {
        await closeServer(server);
      }
    });

    it("returns 404 for unknown run or stage", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "sf-http-retry-404-"));
      const { server, base } = await withServer(root, scriptedFakeAgent([]));

      try {
        const missingRun = await postRetry(base, "missing-run", "design-doc");
        expect(missingRun.status).toBe(404);

        const started = await startNetRun(base, "linear-explicit");
        const runId = started.body.runId as string;
        await waitUntilIdleHealth(base);

        const missingStage = await postRetry(base, runId, "no-such-stage");
        expect(missingStage.status).toBe(404);
      } finally {
        await closeServer(server);
      }
    });

    it("returns 409 retry_in_progress for duplicate POST (AE5)", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "sf-http-retry-dup-"));
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let designOpens = 0;

      const agent = {
        openStage(input: { stage: { id: string } }) {
          return createCompletedOnlyStageHandle({
            stageId: input.stage.id,
            run: async () => {
              if (input.stage.id === "design-doc") {
                designOpens += 1;
                if (designOpens === 1) {
                  return { ok: false as const, reason: "fail" };
                }
                await gate;
              }
              return {
                ok: true as const,
                envelope: {
                  status: "success" as const,
                  summary: input.stage.id,
                  artifacts: [],
                  payload: {},
                },
              };
            },
          });
        },
        async runStage(input: { stage: { id: string } }) {
          const handle = this.openStage(input);
          const event = await handle.next();
          await handle.close();
          if (event.status === "waiting_for_input") {
            return { ok: false, reason: "wait" };
          }
          return event.result;
        },
      };

      const { server, base, store, manager } = await withServer(root, agent);

      try {
        const started = await startNetRun(base, "linear-explicit");
        const runId = started.body.runId as string;

        await waitFor(async () => {
          const meta = await store.readRunMeta(LOCAL_OWNER, runId);
          return meta.status === "failed";
        });

        const first = manager.retryStage(runId, "design-doc");
        const second = await postRetry(base, runId, "design-doc");
        expect(second.status).toBe(409);
        expect(second.body.code).toBe("retry_in_progress");

        release();
        const firstResult = await first;
        expect(firstResult.ok).toBe(true);
        await waitUntilIdleHealth(base);
      } finally {
        await closeServer(server);
      }
    });

    it("accepts concurrent retry on different failed stages while recovery running (AE1b)", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "sf-http-retry-ae1b-"));
      const { agent, release } = parallelRetryFanoutAgent();
      const { server, base, store } = await withServer(root, agent);

      try {
        const started = await startNetRun(base, "parallel-retry-fanout");
        const runId = started.body.runId as string;

        await waitFor(async () => {
          const detail = await store.readRun(LOCAL_OWNER, runId);
          const design = detail.stages.find((s) => s.stage_id === "design-doc");
          const impl = detail.stages.find(
            (s) => s.stage_id === "implementation-plan",
          );
          return design?.status === "failed" && impl?.status === "failed";
        });

        const first = postRetry(base, runId, "design-doc");
        await waitFor(async () => {
          const meta = await store.readRunMeta(LOCAL_OWNER, runId);
          return meta.status === "running";
        });

        const second = await postRetry(base, runId, "implementation-plan");
        expect(second.status).toBe(202);
        expect(second.body.attemptIndex).toBe(2);

        const duplicate = await postRetry(base, runId, "design-doc");
        expect(duplicate.status).toBe(409);
        expect(duplicate.body.code).toBe("retry_in_progress");

        release();
        const firstResult = await first;
        expect(firstResult.status).toBe(202);
        await waitUntilIdleHealth(base);
      } finally {
        await closeServer(server);
      }
    }, 30000);
  });

  describe("POST stage abandon", () => {
    it("AE4: abandons stuck running stage via HTTP", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "sf-http-abandon-ae4-"));
      const { server, base, store } = await withServer(
        root,
        scriptedFakeAgent([]),
      );

      try {
        const run = await store.createRun({
          owner: LOCAL_OWNER,
          pipelineId: "docs-only",
          taskYaml: "id: t\ngoal: g\n",
        });
        await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "started" });
        await store.updateRunStatus(LOCAL_OWNER, run.runId, "running");

        const abandoned = await postAbandon(base, run.runId, "build");
        expect(abandoned.status).toBe(202);
        expect(abandoned.body).toEqual({
          ok: true,
          runId: run.runId,
          stageId: "build",
        });

        const detail = await jsonFetch(
          `${base}/api/runs/${encodeURIComponent(run.runId)}`,
        );
        expect(detail.body.status).toBe("failed");
        expect(
          detail.body.stages.find(
            (s: { stage_id: string }) => s.stage_id === "build",
          )?.status,
        ).toBe("failed");
      } finally {
        await closeServer(server);
      }
    });

    it("returns 409 when stage is not running", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "sf-http-abandon-409-"));
      const { server, base, store } = await withServer(
        root,
        scriptedFakeAgent([]),
      );

      try {
        const run = await store.createRun({
          owner: LOCAL_OWNER,
          pipelineId: "docs-only",
          taskYaml: "id: t\ngoal: g\n",
        });
        await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "started" });
        await store.appendStageEvent(LOCAL_OWNER, run.runId, "build", { event: "failed" });

        const abandoned = await postAbandon(base, run.runId, "build");
        expect(abandoned.status).toBe(409);
        expect(abandoned.body.error).toMatch(/not running/i);
      } finally {
        await closeServer(server);
      }
    });

    it("AE5: abandon stuck stage then parallel retry on failed siblings (HTTP)", async () => {
      const root = await mkdtemp(
        path.join(tmpdir(), "sf-http-abandon-ae5-par-retry-"),
      );
      let releaseDesign!: () => void;
      const designGate = new Promise<void>((resolve) => {
        releaseDesign = resolve;
      });
      const agent = parallelFanoutStuckDesignAgent({
        holdDesignRetry: designGate,
      });
      const { server, base, store } = await withServer(root, agent);

      try {
        const started = await startNetRun(base, "parallel-retry-fanout");
        const runId = started.body.runId as string;

        await waitFor(async () => {
          const detail = await store.readRun(LOCAL_OWNER, runId);
          const design = detail.stages.find((s) => s.stage_id === "design-doc");
          const impl = detail.stages.find(
            (s) => s.stage_id === "implementation-plan",
          );
          return design?.status === "running" && impl?.status === "failed";
        });

        const abandoned = await postAbandon(base, runId, "design-doc");
        expect(abandoned.status).toBe(202);

        await waitFor(async () => {
          const meta = await store.readRunMeta(LOCAL_OWNER, runId);
          return meta.status === "failed";
        });

        const retryDesign = postRetry(base, runId, "design-doc");
        await waitFor(async () => {
          const detail = await store.readRun(LOCAL_OWNER, runId);
          return (
            detail.stages.find((s) => s.stage_id === "design-doc")?.status ===
            "running"
          );
        });
        const implResult = await postRetry(base, runId, "implementation-plan");
        expect(implResult.status).toBe(202);

        releaseDesign();
        const designResult = await retryDesign;
        expect(designResult.status).toBe(202);

        await waitUntilIdleHealth(base);

        const detail = await jsonFetch(
          `${base}/api/runs/${encodeURIComponent(runId)}`,
        );
        expect(detail.body.status).toBe("succeeded");
        expect(
          detail.body.stages.find(
            (s: { stage_id: string }) => s.stage_id === "design-doc",
          )?.status,
        ).toBe("succeeded");
        expect(
          detail.body.stages.find(
            (s: { stage_id: string }) => s.stage_id === "implementation-plan",
          )?.status,
        ).toBe("succeeded");
      } finally {
        await closeServer(server);
      }
    }, 15000);
  });

  describe("provider auth HTTP shell", () => {
    const marker = "sk-test-secret-marker-HTTP-AE3-9f3c2b1a";
    const previousHome = process.env.HOME;
    const previousStageflowHome = process.env.STAGEFLOW_HOME;

    beforeEach(async () => {
        resetGlobalStageflowHomeForTests();
      const home = await mkdtemp(path.join(tmpdir(), "sf-http-auth-home-"));
      process.env.HOME = home;
      process.env.STAGEFLOW_HOME = path.join(home, ".stageflow");
    });

    afterEach(() => {
        resetGlobalStageflowHomeForTests();
      if (previousHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = previousHome;
      }
      if (previousStageflowHome === undefined) {
        delete process.env.STAGEFLOW_HOME;
      } else {
        process.env.STAGEFLOW_HOME = previousStageflowHome;
      }
    });

    it("lists live providers without changing GET /api/models", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "sf-http-providers-list-"));
      const { writeCredentialSourceToFile } = await import(
        "../src/runtime/settingsFile.js"
      );
      writeCredentialSourceToFile(root, "sf_owned");

      const { server, base } = await withServer(
        root,
        scriptedFakeAgent([]),
        undefined,
        { cwd: root },
      );

      try {
        const providers = await jsonFetch(`${base}/api/providers`);
        expect(providers.status).toBe(200);
        expect(providers.body.authShell).toBe("pi");
        expect(providers.body.via).toBe("pi");
        expect(Array.isArray(providers.body.providers)).toBe(true);
        expect(providers.body.providers.length).toBeGreaterThan(0);
        expect(providers.body.providers[0]).toMatchObject({
          id: expect.any(String),
          name: expect.any(String),
          supportsApiKey: expect.any(Boolean),
          supportsOauth: expect.any(Boolean),
        });
        expect(JSON.stringify(providers.body)).not.toMatch(
          /accessToken|refreshToken|"key"\s*:|sk-[a-zA-Z0-9]/,
        );

        const models = await jsonFetch(`${base}/api/models`);
        expect(models.status).toBe(200);
        expect(Array.isArray(models.body.models)).toBe(true);
        // `providers` on /api/models is the connected-provider catalog, not the provider-auth list.
        expect(Array.isArray(models.body.providers)).toBe(true);
      } finally {
        await closeServer(server);
      }
    });

    it("API-key login/status/logout round-trip never echoes the key", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "sf-http-providers-login-"));
      const { writeCredentialSourceToFile } = await import(
        "../src/runtime/settingsFile.js"
      );
      const { sfOwnedAuthPath } = await import(
        "../src/runtime/credentialBinding.js"
      );
      writeCredentialSourceToFile(root, "sf_owned");

      const { server, base } = await withServer(
        root,
        scriptedFakeAgent([]),
        undefined,
        { cwd: root },
      );

      try {
        const origin = base;
        const login = await jsonFetch(`${base}/api/providers/deepseek/login`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
          },
          body: JSON.stringify({ authType: "api_key", apiKey: marker }),
        });
        expect(login.status).toBe(200);
        expect(login.body.ok).toBe(true);
        expect(login.body.provider).toMatchObject({
          providerId: "deepseek",
          configured: true,
          authKind: "api_key",
        });
        expect(JSON.stringify(login.body)).not.toContain(marker);

        const status = await jsonFetch(`${base}/api/providers/deepseek/auth`);
        expect(status.status).toBe(200);
        expect(status.body.provider.configured).toBe(true);
        expect(JSON.stringify(status.body)).not.toContain(marker);

        const authFile = await readFile(sfOwnedAuthPath(), "utf8");
        expect(authFile).toContain(marker);
        expect(authFile).not.toContain("settings");

        const settingsRaw = await readFile(
          path.join(storeRootFor(root), "settings.json"),
          "utf8",
        );
        expect(settingsRaw).not.toContain(marker);

        const logout = await jsonFetch(`${base}/api/providers/deepseek/logout`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: origin,
          },
          body: "{}",
        });
        expect(logout.status).toBe(200);
        expect(logout.body.provider.configured).toBe(false);
        expect(JSON.stringify(logout.body)).not.toContain(marker);

        const after = await jsonFetch(`${base}/api/providers/deepseek/auth`);
        expect(after.body.provider.configured).toBe(false);
      } finally {
        await closeServer(server);
      }
    });

    it("requires Origin on login/logout and rejects bad oauth providers", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "sf-http-providers-gate-"));
      const { writeCredentialSourceToFile } = await import(
        "../src/runtime/settingsFile.js"
      );
      writeCredentialSourceToFile(root, "sf_owned");
      const { server, base } = await withServer(
        root,
        scriptedFakeAgent([]),
        undefined,
        { cwd: root },
      );

      try {
        const noOrigin = await jsonFetch(`${base}/api/providers/deepseek/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ authType: "api_key", apiKey: marker }),
        });
        expect(noOrigin.status).toBe(403);
        expect(JSON.stringify(noOrigin.body)).not.toContain(marker);

        const badOrigin = await jsonFetch(
          `${base}/api/providers/deepseek/login`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: "https://evil.example",
            },
            body: JSON.stringify({ authType: "api_key", apiKey: marker }),
          },
        );
        expect(badOrigin.status).toBe(403);
        expect(JSON.stringify(badOrigin.body)).not.toContain(marker);

        const oauthMissing = await jsonFetch(
          `${base}/api/providers/not-a-real-provider-zz/login`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: base,
            },
            body: JSON.stringify({ authType: "oauth" }),
          },
        );
        expect(oauthMissing.status).toBe(404);

        const missing = await jsonFetch(
          `${base}/api/providers/not-a-real-provider-zz/login`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: base,
            },
            body: JSON.stringify({ authType: "api_key", apiKey: marker }),
          },
        );
        expect(missing.status).toBe(404);
        expect(JSON.stringify(missing.body)).not.toContain(marker);
      } finally {
        await closeServer(server);
      }
    });

    it("oauth login session poll/answer/cancel never echoes secrets", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "sf-http-oauth-sess-"));
      const { writeCredentialSourceToFile } = await import(
        "../src/runtime/settingsFile.js"
      );
      const { makeMutationLock } = await import("../src/agent/providerAuth.js");
      writeCredentialSourceToFile(root, "sf_owned");

      const canary = "OAUTH-ANSWER-CANARY-http-secret";
      const providers = [
        {
          id: "oauth-provider",
          name: "OAuth Provider",
          auth: {
            oauth: {
              name: "OAuth",
              async login() {
                return {
                  type: "oauth" as const,
                  refresh: "r",
                  access: "a",
                  expires: Date.now() + 60_000,
                };
              },
              async refresh(c: unknown) {
                return c;
              },
              async toAuth() {
                return { apiKey: "x" };
              },
            },
          },
          getModels: () => [],
          stream: () => {
            throw new Error("n/a");
          },
          streamSimple: () => {
            throw new Error("n/a");
          },
        },
      ];
      const store = new Map<string, "api_key" | "oauth">();
      const fakeRuntime = {
        getProviders: () => providers as never,
        getProvider: (id: string) =>
          providers.find((p) => p.id === id) as never,
        getProviderAuthStatus: (id: string) => ({
          configured: store.has(id),
          source: store.has(id) ? "stored" : undefined,
        }),
        listCredentials: async () =>
          [...store.entries()].map(([providerId, type]) => ({
            providerId,
            type,
          })),
        checkAuth: async (id: string) => {
          const type = store.get(id);
          return type ? { type, source: "stored" } : undefined;
        },
        login: async (
          providerId: string,
          type: "api_key" | "oauth",
          interaction: {
            notify: (e: unknown) => void;
            prompt: (p: unknown) => Promise<string>;
          },
        ) => {
          interaction.notify({
            type: "auth_url",
            url: "https://example.test/start",
          });
          const value = await interaction.prompt({
            type: "manual_code",
            message: "Paste URL",
          });
          if (value !== canary) throw new Error("bad answer");
          store.set(providerId, type);
          return { type };
        },
        logout: async (providerId: string) => {
          store.delete(providerId);
        },
      };
      const providerAuthContext = {
        createRuntime: async () => fakeRuntime as never,
        lock: makeMutationLock(),
      };

      const { server, base } = await withServer(
        root,
        scriptedFakeAgent([]),
        undefined,
        { cwd: root, providerAuthContext },
      );

      const previousAllowedHosts = process.env.STAGEFLOW_ALLOWED_HOSTS;
      const previousBind = process.env.STAGEFLOW_BIND;
      delete process.env.STAGEFLOW_ALLOWED_HOSTS;
      delete process.env.STAGEFLOW_BIND;
      try {
        const origin = base;
        const started = await jsonFetch(
          `${base}/api/providers/oauth-provider/login`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: origin,
            },
            body: JSON.stringify({ authType: "oauth" }),
          },
        );
        expect(started.status).toBe(200);
        expect(started.body.ok).toBe(true);
        expect(started.body.session.status).toBe("running");
        expect(started.body.session.hosted).toBe(false);
        const sessionId = started.body.session.id as string;

        let pending: { body: { session: { pendingPrompt?: { type: string } } } } | undefined;
        for (let i = 0; i < 100; i++) {
          const poll = await jsonFetch(
            `${base}/api/providers/oauth-provider/login/${sessionId}`,
          );
          expect(poll.status).toBe(200);
          if (poll.body.session.pendingPrompt?.type === "manual_code") {
            pending = poll;
            break;
          }
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(pending?.body.session.pendingPrompt?.type).toBe("manual_code");

        const answered = await jsonFetch(
          `${base}/api/providers/oauth-provider/login/${sessionId}/answer`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: origin,
            },
            body: JSON.stringify({ value: canary }),
          },
        );
        expect(answered.status).toBe(200);
        expect(JSON.stringify(answered.body)).not.toContain(canary);
        expect(answered.body.session.pendingPrompt).toBeUndefined();

        let completed = false;
        for (let i = 0; i < 100; i++) {
          const poll = await jsonFetch(
            `${base}/api/providers/oauth-provider/login/${sessionId}`,
          );
          if (poll.body.session.status === "completed") {
            completed = true;
            expect(JSON.stringify(poll.body)).not.toContain(canary);
            expect(poll.body.session.provider.configured).toBe(true);
            break;
          }
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(completed).toBe(true);

        const cancelStart = await jsonFetch(
          `${base}/api/providers/oauth-provider/login`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: origin,
            },
            body: JSON.stringify({ authType: "oauth" }),
          },
        );
        expect(cancelStart.status).toBe(200);
        const cancelId = cancelStart.body.session.id as string;
        for (let i = 0; i < 100; i++) {
          const poll = await jsonFetch(
            `${base}/api/providers/oauth-provider/login/${cancelId}`,
          );
          if (poll.body.session.pendingPrompt) break;
          await new Promise((r) => setTimeout(r, 10));
        }
        const cancelled = await jsonFetch(
          `${base}/api/providers/oauth-provider/login/${cancelId}/cancel`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: origin,
            },
            body: "{}",
          },
        );
        expect(cancelled.status).toBe(200);
        expect(cancelled.body.session.status).toBe("cancelled");

        const answerAfter = await jsonFetch(
          `${base}/api/providers/oauth-provider/login/${cancelId}/answer`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: origin,
            },
            body: JSON.stringify({ value: canary }),
          },
        );
        expect([404, 409]).toContain(answerAfter.status);
        expect(JSON.stringify(answerAfter.body)).not.toContain(canary);

        const noOriginAnswer = await jsonFetch(
          `${base}/api/providers/oauth-provider/login/${sessionId}/answer`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ value: canary }),
          },
        );
        expect(noOriginAnswer.status).toBe(403);
        expect(JSON.stringify(noOriginAnswer.body)).not.toContain(canary);
      } finally {
        if (previousAllowedHosts === undefined) {
          delete process.env.STAGEFLOW_ALLOWED_HOSTS;
        } else {
          process.env.STAGEFLOW_ALLOWED_HOSTS = previousAllowedHosts;
        }
        if (previousBind === undefined) {
          delete process.env.STAGEFLOW_BIND;
        } else {
          process.env.STAGEFLOW_BIND = previousBind;
        }
        await closeServer(server);
      }
    });

    it("hosted oauth login reports hosted and auto-selects device code", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "sf-http-oauth-hosted-"));
      const { writeCredentialSourceToFile } = await import(
        "../src/runtime/settingsFile.js"
      );
      const { makeMutationLock } = await import("../src/agent/providerAuth.js");
      writeCredentialSourceToFile(root, "sf_owned");

      const providers = [
        {
          id: "oauth-provider",
          name: "OAuth Provider",
          auth: {
            oauth: {
              name: "OAuth",
              async login() {
                return {
                  type: "oauth" as const,
                  refresh: "r",
                  access: "a",
                  expires: Date.now() + 60_000,
                };
              },
              async refresh(c: unknown) {
                return c;
              },
              async toAuth() {
                return { apiKey: "x" };
              },
            },
          },
          getModels: () => [],
          stream: () => {
            throw new Error("n/a");
          },
          streamSimple: () => {
            throw new Error("n/a");
          },
        },
      ];
      const store = new Map<string, "api_key" | "oauth">();
      let chosen: string | undefined;
      const fakeRuntime = {
        getProviders: () => providers as never,
        getProvider: (id: string) =>
          providers.find((p) => p.id === id) as never,
        getProviderAuthStatus: (id: string) => ({
          configured: store.has(id),
          source: store.has(id) ? "stored" : undefined,
        }),
        listCredentials: async () =>
          [...store.entries()].map(([providerId, type]) => ({
            providerId,
            type,
          })),
        checkAuth: async (id: string) => {
          const type = store.get(id);
          return type ? { type, source: "stored" } : undefined;
        },
        login: async (
          providerId: string,
          type: "api_key" | "oauth",
          interaction: {
            notify: (e: unknown) => void;
            prompt: (p: unknown) => Promise<string>;
          },
        ) => {
          chosen = await interaction.prompt({
            type: "select",
            message: "Select OpenAI Codex login method:",
            options: [
              { id: "browser", label: "Browser login (default)" },
              { id: "device_code", label: "Device code login (headless)" },
            ],
          });
          if (chosen === "device_code") {
            interaction.notify({
              type: "device_code",
              userCode: "HOSTED-CODE",
              verificationUri: "https://example.test/device",
            });
          }
          store.set(providerId, type);
          return { type };
        },
        logout: async (providerId: string) => {
          store.delete(providerId);
        },
      };
      const providerAuthContext = {
        createRuntime: async () => fakeRuntime as never,
        lock: makeMutationLock(),
      };

      const previousAllowedHosts = process.env.STAGEFLOW_ALLOWED_HOSTS;
      const previousBind = process.env.STAGEFLOW_BIND;
      process.env.STAGEFLOW_ALLOWED_HOSTS = "acme.example.com";
      delete process.env.STAGEFLOW_BIND;

      const { server, base } = await withServer(
        root,
        scriptedFakeAgent([]),
        undefined,
        { cwd: root, providerAuthContext },
      );

      try {
        const started = await jsonFetch(
          `${base}/api/providers/oauth-provider/login`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: base,
            },
            body: JSON.stringify({ authType: "oauth" }),
          },
        );
        expect(started.status).toBe(200);
        expect(started.body.session.hosted).toBe(true);
        const sessionId = started.body.session.id as string;

        let sawDevice = false;
        for (let i = 0; i < 100; i++) {
          const poll = await jsonFetch(
            `${base}/api/providers/oauth-provider/login/${sessionId}`,
          );
          expect(poll.status).toBe(200);
          expect(poll.body.session.hosted).toBe(true);
          expect(poll.body.session.pendingPrompt?.type).not.toBe("select");
          const events = poll.body.session.events as { type: string }[];
          if (events.some((event) => event.type === "device_code")) {
            sawDevice = true;
            expect(poll.body.session.pendingPrompt).toBeUndefined();
            break;
          }
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(sawDevice).toBe(true);
        expect(chosen).toBe("device_code");
      } finally {
        if (previousAllowedHosts === undefined) {
          delete process.env.STAGEFLOW_ALLOWED_HOSTS;
        } else {
          process.env.STAGEFLOW_ALLOWED_HOSTS = previousAllowedHosts;
        }
        if (previousBind === undefined) {
          delete process.env.STAGEFLOW_BIND;
        } else {
          process.env.STAGEFLOW_BIND = previousBind;
        }
        await closeServer(server);
      }
    });

    it("get/set credentialSource and detect never return secrets", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "sf-http-providers-cs-"));
      const { server, base } = await withServer(
        root,
        scriptedFakeAgent([]),
        undefined,
        { cwd: root },
      );

      try {
        const login = await jsonFetch(`${base}/api/providers/deepseek/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: base },
          body: JSON.stringify({ authType: "api_key", apiKey: marker }),
        });
        expect(login.status).toBe(200);

        const detect = await jsonFetch(`${base}/api/providers/detect`);
        expect(detect.status).toBe(200);
        expect(detect.body.authConfigured).toBe(true);
        expect(detect.body.source).toBe("sf_owned");
        expect(detect.body.authPath).toBeUndefined();
        expect(JSON.stringify(detect.body)).not.toContain(marker);

        const setCs = await jsonFetch(`${base}/api/settings`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ credentialSource: "sf_owned" }),
        });
        expect(setCs.status).toBe(200);
        expect(setCs.body.credentialSource).toBe("sf_owned");
        expect(setCs.body.binding.source).toBe("sf_owned");
        expect(setCs.body.binding.provisional).toBe(false);

        const getSettings = await jsonFetch(`${base}/api/settings`);
        expect(getSettings.status).toBe(200);
        expect(getSettings.body.credentialSource).toBe("sf_owned");
        expect(getSettings.body.maxConcurrent).toEqual(expect.any(Number));
        expect(JSON.stringify(setCs.body)).not.toContain(marker);
        expect(JSON.stringify(getSettings.body)).not.toContain(marker);
      } finally {
        await closeServer(server);
      }
    });

    it("detect and list leave a missing operator auth file missing, and login writes that file", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "sf-http-providers-roots-"));
      bindStageflowHomeForTests(root);
      const data = root;
      const creds = await mkdtemp(path.join(tmpdir(), "sf-http-cred-"));
      const prevCursor = process.env.CURSOR_API_KEY;
      const prevCursorFile = process.env.CURSOR_API_KEY_FILE;
      delete process.env.CURSOR_API_KEY;
      delete process.env.CURSOR_API_KEY_FILE;
      process.env.STAGEFLOW_CREDENTIAL_HOME = creds;

      const operatorAuth = path.join(creds, "agent", "auth.json");
      const dataAuth = path.join(data, "agent", "auth.json");
      const dataBody = `${JSON.stringify({
        openai: { type: "api_key", key: "data-only-secret" },
      })}\n`;
      await mkdir(path.dirname(dataAuth), { recursive: true });
      await writeFile(dataAuth, dataBody);
      await writeFile(path.join(data, "agent", "cursor-api-key"), "cursor-data-only\n");

      const { server, base } = await withServer(
        root,
        scriptedFakeAgent([]),
        undefined,
        { cwd: root },
      );

      try {
        const detect = await jsonFetch(`${base}/api/providers/detect`);
        expect(detect.status).toBe(200);
        expect(detect.body.authConfigured).toBe(false);
        expect(detect.body.cursorApiKeyConfigured).toBe(false);
        expect(detect.body.source).toBe("sf_owned");
        expect(detect.body.authPath).toBeUndefined();
        const detectJson = JSON.stringify(detect.body);
        expect(detectJson).not.toMatch(/data-only-secret|cursor-data-only|sk-/);
        expect(detectJson).not.toMatch(/"apiKey"\s*:/);
        expect(existsSync(operatorAuth)).toBe(false);

        const noOrigin = await jsonFetch(`${base}/api/providers/deepseek/login`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ authType: "api_key", apiKey: marker }),
        });
        expect(noOrigin.status).toBe(403);
        expect(JSON.stringify(noOrigin.body)).not.toContain(marker);
        expect(existsSync(operatorAuth)).toBe(false);

        const providers = await jsonFetch(`${base}/api/providers`);
        expect(providers.status).toBe(200);
        expect(providers.body.providers.length).toBeGreaterThan(0);
        expect(JSON.stringify(providers.body)).not.toContain("data-only-secret");
        expect(existsSync(operatorAuth)).toBe(false);
        expect(await readFile(dataAuth, "utf8")).toBe(dataBody);

        await mkdir(path.join(creds, "agent"), { recursive: true });
        await writeFile(
          path.join(creds, "agent", "cursor-api-key"),
          "cursor-operator-key\n",
        );
        const detectCursor = await jsonFetch(`${base}/api/providers/detect`);
        expect(detectCursor.status).toBe(200);
        expect(detectCursor.body.cursorApiKeyConfigured).toBe(true);
        expect(detectCursor.body.authConfigured).toBe(false);
        expect(JSON.stringify(detectCursor.body)).not.toContain("cursor-operator-key");
        expect(existsSync(operatorAuth)).toBe(false);

        const login = await jsonFetch(`${base}/api/providers/deepseek/login`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: base,
          },
          body: JSON.stringify({ authType: "api_key", apiKey: marker }),
        });
        expect(login.status).toBe(200);
        expect(login.body.ok).toBe(true);
        expect(JSON.stringify(login.body)).not.toContain(marker);
        expect(await readFile(operatorAuth, "utf8")).toContain(marker);
        expect(await readFile(dataAuth, "utf8")).toBe(dataBody);

        const after = await jsonFetch(`${base}/api/providers/detect`);
        expect(after.body.authConfigured).toBe(true);
        expect(JSON.stringify(after.body)).not.toContain(marker);
      } finally {
        if (prevCursor === undefined) delete process.env.CURSOR_API_KEY;
        else process.env.CURSOR_API_KEY = prevCursor;
        if (prevCursorFile === undefined) delete process.env.CURSOR_API_KEY_FILE;
        else process.env.CURSOR_API_KEY_FILE = prevCursorFile;
        await new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        });
        await rm(creds, { recursive: true, force: true });
      }
    });

    it("denies auth.json artifact reads over HTTP", async () => {
      const root = await mkdtemp(path.join(tmpdir(), "sf-http-providers-deny-"));
      const store = createRunStore({ rootDir: root });
      const created = await store.createRun({
        owner: LOCAL_OWNER,
        pipelineId: "docs-only",
        taskYaml: "id: a\ngoal: g\n",
        taskId: "a",
      });
      const rel = path.join(
        "stages",
        "clarify",
        "attempts",
        "1",
        ".pi-agent",
        "auth.json",
      );
      await mkdir(path.dirname(path.join(created.workspaceDir, rel)), {
        recursive: true,
      });
      await writeFile(
        path.join(created.workspaceDir, rel),
        JSON.stringify({ secret: marker }),
      );
      const benign = path.join(
        "stages",
        "clarify",
        "attempts",
        "1",
        "artifacts",
        "note.txt",
      );
      await mkdir(path.dirname(path.join(created.workspaceDir, benign)), {
        recursive: true,
      });
      await writeFile(path.join(created.workspaceDir, benign), "ok");

      const { server, base } = await withServer(root, scriptedFakeAgent([]), store);

      try {
        const denied = await jsonFetch(
          `${base}/api/runs/${encodeURIComponent(created.runId)}/artifact?path=${encodeURIComponent(rel)}`,
        );
        expect(denied.status).toBe(403);
        expect(denied.body.error).toMatch(/Artifact path denied/);
        expect(JSON.stringify(denied.body)).not.toContain(marker);

        const ok = await fetch(
          `${base}/api/runs/${encodeURIComponent(created.runId)}/artifact?path=${encodeURIComponent(benign)}`,
        );
        expect(ok.status).toBe(200);
        expect(await ok.text()).toBe("ok");
      } finally {
        await closeServer(server);
      }
    });
  });
});

describe("project MCP catalog HTTP", () => {
  const secret = "u1-secret-mcp-token-9f3c2b1a";

  async function writeHostCatalog(
    root: string,
    servers: Record<string, Record<string, unknown>>,
  ): Promise<void> {
    await writeFile(
      path.join(root, ".mcp.json"),
      JSON.stringify({ mcpServers: servers }),
    );
  }

  it("lists two servers as names plus transport only, with no env, headers, args, command, URLs, or secrets", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-mcp-list-ok-"));
    await writeHostCatalog(root, {
      local: {
        command: "npx",
        args: ["-y", "secret-bin"],
        env: { GITHUB_TOKEN: secret },
      },
      github: {
        url: "https://secret-host.example/${API_BASE}/mcp",
        headers: { Authorization: `Bearer ${secret}` },
      },
    });
    const { server, base } = await withServer(root, scriptedFakeAgent([]));
    try {
      const listed = await jsonFetch(`${base}/api/project-mcp`);
      expect(listed.status).toBe(200);
      expect(listed.body).toEqual({
        status: "ok",
        servers: [
          { name: "local", transport: "stdio", origin: "project", tools: [], usableByStages: false },
          {
            name: "github",
            transport: "http",
            origin: "project",
            authStatus: "not_authenticated",
            tools: [],
            usableByStages: false,
          },
        ],
      });
      const payload = JSON.stringify(listed.body);
      for (const leaked of [
        secret,
        "secret-host.example",
        "API_BASE",
        "Authorization",
        "secret-bin",
      ]) {
        expect(payload).not.toContain(leaked);
      }
    } finally {
      await closeServer(server);
    }
  });

  it("does not spawn a connect helper or child process", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-mcp-list-nospawn-"));
    await writeHostCatalog(root, {
      local: { command: "npx", args: ["-y", "should-not-spawn"] },
    });
    const attachSpy = vi.spyOn(piIsolatedMcp, "attachIsolatedMcp");
    const resolveSpy = vi.spyOn(resolveStageMcpServers, "resolveStageMcpServers");
    const { server, base } = await withServer(root, scriptedFakeAgent([]));
    try {
      attachSpy.mockClear();
      resolveSpy.mockClear();
      const listed = await jsonFetch(`${base}/api/project-mcp`);
      expect(listed.status).toBe(200);
      expect(listed.body.status).toBe("ok");
      expect(attachSpy).not.toHaveBeenCalled();
      expect(resolveSpy).not.toHaveBeenCalled();
    } finally {
      attachSpy.mockRestore();
      resolveSpy.mockRestore();
      await closeServer(server);
    }
  });

  it.each([
    {
      name: "an empty mcpServers",
      setup: (root: string) => writeHostCatalog(root, {}),
      expected: { status: "ok", servers: [] },
    },
    {
      name: "a missing catalog file as missing_catalog",
      setup: async () => {},
      expected: { status: "missing_catalog", servers: [] },
    },
    {
      name: "invalid JSON as invalid_config",
      setup: (root: string) => writeFile(path.join(root, ".mcp.json"), "{ not json"),
      expected: { status: "invalid_config", servers: [] },
    },
    {
      name: "a reserved stageflow server as a whole-catalog invalid_config",
      setup: (root: string) =>
        writeHostCatalog(root, {
          stageflow: { command: "npx" },
          github: { url: "https://secret-host.example/mcp" },
        }),
      expected: { status: "invalid_config", servers: [] },
    },
  ])("reports $name", async ({ setup, expected }) => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-mcp-list-status-"));
    await setup(root);
    const { server, base } = await withServer(root, scriptedFakeAgent([]));
    try {
      const listed = await jsonFetch(`${base}/api/project-mcp`);
      expect(listed.status).toBe(200);
      expect(listed.body).toEqual(expected);
    } finally {
      await closeServer(server);
    }
  });

  it("lists from host projectRoot, not a run checkout_root", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-mcp-list-root-"));
    const checkout = path.join(root, "checkout");
    await mkdir(checkout, { recursive: true });
    await writeHostCatalog(root, {
      factory: { command: "npx" },
    });
    await writeFile(
      path.join(checkout, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          decoy: {
            url: "https://secret-host.example/mcp",
            headers: { Authorization: `Bearer ${secret}` },
          },
        },
      }),
    );
    const store = createRunStore({ rootDir: root });
    await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "docs-only",
      taskYaml: "id: a\ngoal: g\n",
      taskId: "a",
      checkoutRoot: checkout,
    });
    const { server, base } = await withServer(
      root,
      scriptedFakeAgent([]),
      store,
    );
    try {
      const listed = await jsonFetch(`${base}/api/project-mcp`);
      expect(listed.status).toBe(200);
      expect(listed.body).toEqual({
        status: "ok",
        servers: [{ name: "factory", transport: "stdio", origin: "project", tools: [], usableByStages: false }],
      });
      const payload = JSON.stringify(listed.body);
      expect(payload).not.toContain("decoy");
      expect(payload).not.toContain(secret);
      expect(payload).not.toContain("secret-host.example");
    } finally {
      await closeServer(server);
    }
  });

  it("reports stored auth and cached tool names, and usableByStages only for a signed-in console server", async () => {
    const sentinel = "u5-list-access-token-sentinel";
    const refreshSentinel = "u5-list-refresh-token-sentinel";
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-mcp-u5-"));
    await writeHostCatalog(root, {
      local: {
        command: "npx",
        args: ["-y", "secret-bin"],
        env: { TOKEN: sentinel },
      },
      proj: {
        url: "https://secret-host.example/mcp",
        headers: { Authorization: `Bearer ${sentinel}` },
      },
    });
    const { server, base } = await withServer(root, scriptedFakeAgent([]));
    const agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(root, "agent");
    const cachePath = path.join(agentDir, "mcp-cache.json");
    const previousCache = existsSync(cachePath) ? await readFile(cachePath, "utf8") : undefined;
    await saveHostMcpServer("u5live", { url: "https://live.example/mcp" });
    await saveHostMcpServer("u5old", { url: "https://old.example/mcp" });
    await saveHostMcpServer("u5fresh", { url: "https://fresh.example/mcp" });
    process.env[OAUTH_FILE_KEY_ENV] = Buffer.alloc(32, 7).toString("base64");
    useHostMcpGrantEnv();
    const future = Math.floor(Date.now() / 1000) + 3600;
    await updateMcpOAuthTokensForUrl("u5live", "https://live.example/mcp", {
      accessToken: sentinel,
      refreshToken: refreshSentinel,
      expiresAt: future,
    }, { credentialStore: "encrypted-file" });
    await updateMcpOAuthTokensForUrl("u5old", "https://old.example/mcp", {
      accessToken: sentinel,
      refreshToken: refreshSentinel,
      expiresAt: 1,
    }, { credentialStore: "encrypted-file" });
    await updateMcpOAuthTokensForUrl("proj", "https://secret-host.example/mcp", {
      accessToken: sentinel,
      refreshToken: refreshSentinel,
      expiresAt: future,
    }, { credentialStore: "encrypted-file" });
    await mkdir(agentDir, { recursive: true });
    await writeFile(cachePath, JSON.stringify({
      servers: {
        u5live: {
          tools: [{ name: "list_boards", description: `see ${sentinel} at https://secret-host.example/mcp` }],
          cachedAt: 1,
        },
      },
    }));
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      fetchSpy.mockClear();
      const listed = await jsonFetch(`${base}/api/project-mcp`);
      expect(listed.status).toBe(200);
      const servers = listed.body.servers as Array<Record<string, unknown>>;
      const row = (name: string) => servers.find((entry) => entry.name === name);
      expect(row("u5live")).toMatchObject({
        origin: "console",
        authStatus: "authenticated",
        tools: ["list_boards"],
        usableByStages: true,
      });
      expect(row("u5old")).toMatchObject({
        origin: "console",
        authStatus: "expired",
        usableByStages: false,
      });
      expect(row("u5fresh")).toMatchObject({
        origin: "console",
        authStatus: "not_authenticated",
        usableByStages: false,
      });
      expect(row("proj")).toMatchObject({
        origin: "project",
        authStatus: "authenticated",
        usableByStages: false,
      });
      expect(row("local")).toMatchObject({ origin: "project", transport: "stdio", usableByStages: false });
      expect(row("local")).not.toHaveProperty("authStatus");
      const payload = JSON.stringify(listed.body);
      for (const leaked of [sentinel, refreshSentinel, "secret-host.example", "live.example", "Authorization", "secret-bin", "authorization"]) {
        expect(payload).not.toContain(leaked);
      }
      for (const key of ["env", "headers", "args", "command", "url"]) {
        expect(payload).not.toContain(`"${key}"`);
      }
      const called = fetchSpy.mock.calls.map((call) => String(call[0]));
      expect(called.some((url) => url.includes("/api/project-mcp"))).toBe(true);
      expect(called.some((url) => /token|live\.example|old\.example|secret-host|fresh\.example/.test(url))).toBe(false);
    } finally {
      fetchSpy.mockRestore();
      for (const name of ["u5live", "u5old", "u5fresh"]) await removeHostMcpServer(name);
      if (previousCache === undefined) await rm(cachePath, { force: true });
      else await writeFile(cachePath, previousCache);
      await closeServer(server);
    }
  });
});

describe("project MCP probe HTTP", () => {
  const secret = "u2-http-probe-secret-4c8a";

  async function writeHostCatalog(
    root: string,
    servers: Record<string, Record<string, unknown>>,
  ): Promise<void> {
    await writeFile(
      path.join(root, ".mcp.json"),
      JSON.stringify({ mcpServers: servers }),
    );
  }

  function wrapAttachEmit(status: string) {
    return vi.spyOn(piIsolatedMcp, "attachIsolatedMcp").mockImplementation(
      async (snapshot) => {
        const eventBus = createEventBus();
        queueMicrotask(() => {
          piIsolatedMcp.emitIsolatedMcpStatus(
            eventBus,
            Object.keys(snapshot ?? {}).map((name) => ({ name, status })),
          );
        });
        const connecting =
          status === "connected" || status === "cached"
            ? Promise.resolve()
            : Promise.reject(
                new resolveStageMcpServers.StageMcpError(
                  `MCP server "github" failed to connect (status: ${status})`,
                  "connect_failed",
                ),
              );
        void connecting.then(() => undefined, () => undefined);
        return {
          extensionFactories: [{ name: "stageflow-mcp", factory: () => {} }],
          eventBus,
          connecting,
          cancel: vi.fn(),
        };
      },
    );
  }

  it("POST Check returns connected and does not call openStage", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-mcp-probe-ok-"));
    await writeHostCatalog(root, {
      github: { url: "https://mcp.example.invalid/mcp" },
    });
    const agent = scriptedFakeAgent([]);
    const openStage = vi.spyOn(agent, "openStage");
    const attachSpy = wrapAttachEmit("connected");
    const { server, base } = await withServer(root, agent);
    try {
      const probed = await jsonFetch(`${base}/api/project-mcp/github/probe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(probed.status).toBe(200);
      expect(probed.body).toEqual({ name: "github", status: "connected" });
      expect(openStage).not.toHaveBeenCalled();
    } finally {
      attachSpy.mockRestore();
      openStage.mockRestore();
      await closeServer(server);
    }
  });

  it.each([
    { piStatus: "cached", name: "github", expected: "connected" },
    { piStatus: "needs-auth", name: "oauth", expected: "needs_auth" },
  ])("maps Pi $piStatus to $expected", async ({ piStatus, name, expected }) => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-mcp-probe-map-"));
    await writeHostCatalog(root, {
      github: { url: "https://mcp.example.invalid/mcp" },
      oauth: { url: "https://mcp.example.invalid/oauth" },
    });
    const { server, base } = await withServer(root, scriptedFakeAgent([]));
    const attachSpy = wrapAttachEmit(piStatus);
    try {
      const probed = await jsonFetch(`${base}/api/project-mcp/${name}/probe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(probed.body).toEqual({ name, status: expected });
    } finally {
      attachSpy.mockRestore();
      await closeServer(server);
    }
  });

  it("failed connect is connect_failed with scrubbed text and no resolved blob", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-mcp-probe-fail-"));
    await writeHostCatalog(root, {
      github: {
        url: "https://secret-host.example/mcp",
        headers: { Authorization: `Bearer ${secret}` },
        env: { GITHUB_TOKEN: secret },
      },
    });
    const attachSpy = vi.spyOn(piIsolatedMcp, "attachIsolatedMcp").mockImplementation(
      async () => {
        const eventBus = createEventBus();
        queueMicrotask(() => {
          piIsolatedMcp.emitIsolatedMcpStatus(eventBus, [
            { name: "github", status: "failed" },
          ]);
        });
        const connecting = Promise.reject(
          new resolveStageMcpServers.StageMcpError(
            `MCP server "github" failed to connect (status: failed) token=${secret}`,
            "connect_failed",
          ),
        );
        void connecting.then(() => undefined, () => undefined);
        return {
          extensionFactories: [{ name: "stageflow-mcp", factory: () => {} }],
          eventBus,
          connecting,
          cancel: vi.fn(),
        };
      },
    );
    const { server, base } = await withServer(root, scriptedFakeAgent([]));
    try {
      const probed = await jsonFetch(`${base}/api/project-mcp/github/probe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(probed.status).toBe(200);
      expect(probed.body.status).toBe("connect_failed");
      const payload = JSON.stringify(probed.body);
      expect(payload).not.toContain(secret);
      expect(payload).not.toContain("secret-host.example");
      expect(probed.body.error).toContain("[redacted]");
      expect(payload).not.toMatch(/"env"/);
      expect(payload).not.toMatch(/"headers"/);
      expect(payload).not.toMatch(/"args"/);
      expect(payload).not.toMatch(/"url"/);
      expect(payload).not.toMatch(/"resolved"/);
    } finally {
      attachSpy.mockRestore();
      await closeServer(server);
    }
  });

  it("a client abort cancels the in-flight connect and tears it down", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-mcp-probe-abort-"));
    await writeHostCatalog(root, {
      github: { url: "https://mcp.example.invalid/mcp" },
    });
    let attached: Awaited<ReturnType<typeof piIsolatedMcp.attachIsolatedMcp>> | undefined;
    const attachSpy = vi.spyOn(piIsolatedMcp, "attachIsolatedMcp").mockImplementation(
      async () => {
        const eventBus = createEventBus();
        let finish: (error?: Error) => void = () => {};
        const connecting = new Promise<void>((_resolve, reject) => {
          finish = (error) => {
            if (error) reject(error);
          };
        });
        const cancel = vi.fn(() => {
          finish(
            new resolveStageMcpServers.StageMcpError(
              "MCP connect wait cancelled",
              "connect_failed",
            ),
          );
        });
        void connecting.then(() => undefined, () => undefined);
        attached = {
          extensionFactories: [{ name: "stageflow-mcp", factory: () => {} }],
          eventBus,
          connecting,
          cancel,
        };
        return attached;
      },
    );
    const { server, base } = await withServer(root, scriptedFakeAgent([]));
    try {
      const ac = new AbortController();
      const pending = fetch(`${base}/api/project-mcp/github/probe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
        signal: ac.signal,
      });
      await waitFor(() => Promise.resolve(attached !== undefined));
      ac.abort();
      await pending.catch(() => undefined);
      await waitFor(() => Promise.resolve(Boolean(attached?.cancel && (attached.cancel as ReturnType<typeof vi.fn>).mock.calls.length > 0)));
      expect(attached?.cancel).toHaveBeenCalledTimes(1);
    } finally {
      attachSpy.mockRestore();
      await closeServer(server);
    }
  });

  it("unresolved interpolation is unresolved_var and does not attach", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-mcp-probe-var-"));
    await writeHostCatalog(root, {
      github: {
        url: "https://secret-host.example/${MISSING_PROBE_VAR}/mcp",
        headers: { Authorization: `Bearer ${secret}` },
      },
    });
    const attachSpy = vi.spyOn(piIsolatedMcp, "attachIsolatedMcp");
    const { server, base } = await withServer(root, scriptedFakeAgent([]));
    try {
      attachSpy.mockClear();
      const probed = await jsonFetch(`${base}/api/project-mcp/github/probe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(probed.status).toBe(200);
      expect(probed.body.status).toBe("unresolved_var");
      expect(JSON.stringify(probed.body)).not.toContain(secret);
      expect(JSON.stringify(probed.body)).not.toContain("secret-host.example");
      expect(probed.body).not.toHaveProperty("resolved");
      expect(attachSpy).not.toHaveBeenCalled();
    } finally {
      attachSpy.mockRestore();
      await closeServer(server);
    }
  });

  it("bad catalog is invalid_config without attach", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-mcp-probe-bad-"));
    await writeFile(path.join(root, ".mcp.json"), "{ not json");
    const attachSpy = vi.spyOn(piIsolatedMcp, "attachIsolatedMcp");
    const { server, base } = await withServer(root, scriptedFakeAgent([]));
    try {
      attachSpy.mockClear();
      const probed = await jsonFetch(`${base}/api/project-mcp/github/probe`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      expect(probed.status).toBe(200);
      expect(probed.body).toEqual({ name: "github", status: "invalid_config" });
      expect(attachSpy).not.toHaveBeenCalled();
    } finally {
      attachSpy.mockRestore();
      await closeServer(server);
    }
  });

});

describe("HTTP repository binding surfaces (U7)", () => {
  afterAll(() => {
    setBareCacheRemoteUrlOverrideForTests(null);
    resetBareCacheStateForTests();
    resetGlobalStageflowHomeForTests();
  });

  it("rejects token-shaped start fields and body-level binding stays on task", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-http-u7-token-"));
    const { server, base } = await withServer(root, scriptedFakeAgent([]));
    try {
      const token = await jsonFetch(`${base}/api/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pipeline: netPipeline("docs-only"),
          task: { id: "t", goal: "g" },
          github_token: "nope",
        }),
      });
      expect(token.status).toBe(400);
      expect(token.body.code).toBe("start.token_rejected");
      expect(token.body.field).toBe("github_token");

      const conflict = await jsonFetch(`${base}/api/runs`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pipeline: netPipeline("docs-only"),
          task: {
            id: "t",
            goal: "g",
            repository: "acme/api",
            ref: "main",
            checkout: "/tmp/x",
          },
        }),
      });
      expect(conflict.status).toBe(400);
      expect(conflict.body.code).toBe("task.binding_conflict");
    } finally {
      await closeServer(server);
    }
  });

  it("starts a repository task and get_run shows binding", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "sf-http-u7-home-"));
    await withEnv({ STAGEFLOW_HOME: home }, async () => {
        resetGlobalStageflowHomeForTests();
      resetBareCacheStateForTests();

      const source = await mkdtemp(path.join(tmpdir(), "sf-http-u7-src-"));
      execFileSync("git", ["init", "-b", "main"], { cwd: source });
      execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: source });
      execFileSync("git", ["config", "user.name", "T"], { cwd: source });
      await writeFile(path.join(source, "README"), "hi\n");
      execFileSync("git", ["add", "README"], { cwd: source });
      execFileSync("git", ["commit", "-m", "init"], { cwd: source });
      const sha = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: source,
        encoding: "utf8",
      }).trim();
      setBareCacheRemoteUrlOverrideForTests(() => pathToFileURL(source).href);

      const root = await mkdtemp(path.join(tmpdir(), "sf-http-u7-run-"));
      const agent = {
        openStage(input: { stage: { id: string } }) {
          return createCompletedOnlyStageHandle({
            stageId: input.stage.id,
            run: async () => ({
              ok: true as const,
              envelope: {
                status: "success" as const,
                summary: "ok",
                artifacts: [],
                payload: {},
              },
            }),
          });
        },
        async runStage() {
          return {
            ok: true as const,
            envelope: {
              status: "success" as const,
              summary: "ok",
              artifacts: [],
              payload: {},
            },
          };
        },
      };
      const { server, base } = await withServer(root, agent);
      try {
        const started = await jsonFetch(`${base}/api/runs`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            pipeline: netPipeline("docs-only"),
            task: {
              id: "repo-task",
              goal: "edit",
              repository: "acme/api",
              ref: "main",
            },
          }),
        });
        expect(started.status).toBe(202);
        const runId = started.body.runId as string;
        await waitUntilIdleHealth(base);
        const detail = await jsonFetch(
          `${base}/api/runs/${encodeURIComponent(runId)}`,
        );
        expect(detail.status).toBe(200);
        expect(detail.body.binding).toMatchObject({
          kind: "repository",
          repository: "acme/api",
          ref: "main",
          resolved_sha: sha,
        });
        expect(detail.body.binding.run_branch).toMatch(/^stageflow\/run-/);
        expect(detail.body.binding.checkout_root).toContain("worktrees");
      } finally {
        setBareCacheRemoteUrlOverrideForTests(null);
        resetGlobalStageflowHomeForTests();
        await closeServer(server);
      }
    });
  });
});
describe("HTTP console foundation BF-1–BF-6", () => {
  async function seedHttpCatalogRepo(repoRoot: string): Promise<void> {
    await mkdir(path.join(repoRoot, "pipelines"), { recursive: true });
    await mkdir(path.join(repoRoot, "tasks"), { recursive: true });
    await mkdir(path.join(repoRoot, "triggers"), { recursive: true });
    await mkdir(path.join(repoRoot, "stages"), { recursive: true });
    await writeFile(
      path.join(repoRoot, "stageflow.yaml"),
      [
        "version: 1",
        "model: anthropic/claude-sonnet-4-5",
        "catalog:",
        "  pipelines:",
        "    - pipelines",
        "  tasks:",
        "    - tasks",
        "  triggers:",
        "    - triggers",
        "",
      ].join("\n"),
    );
    await cp(SAMPLE_TASK, path.join(repoRoot, "tasks/sample.task.yaml"));
    await cp(SINGLE_PIPELINE, path.join(repoRoot, "pipelines/single.pipeline.yaml"));
    await cp(
      path.join(fixtures, "stages/clarify.yaml"),
      path.join(repoRoot, "stages/clarify.yaml"),
    );
    await writeFile(
      path.join(repoRoot, "stages/review.yaml"),
      [
        "id: review",
        "model: anthropic/claude-sonnet-4-5",
        "system_prompt: Review changes.",
        "skill: code-review",
        "io:",
        "  input:",
        "    schema:",
        "      type: object",
        "  output:",
        "    schema:",
        "      type: object",
        "",
      ].join("\n"),
    );
    await writeFile(
      path.join(repoRoot, "pipelines/skilled.pipeline.yaml"),
      [
        "id: skilled",
        "stages:",
        "  - id: review",
        "    uses: ../stages/review.yaml",
        "",
      ].join("\n"),
    );
    await writeFile(
      path.join(repoRoot, "triggers/manual-fire.trigger.yaml"),
      [
        "id: manual-fire",
        "pipeline: single",
        "kind: manual",
        "enabled: true",
        "",
      ].join("\n"),
    );
    clearFindProjectRootCacheForTests();
  }

  it("BF-1 POST /api/catalog/validate matches validateCatalog strict full scope", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf1-"));
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf1-store-"));
    await seedHttpCatalogRepo(repoRoot);
    const store = createRunStore({ rootDir: storeRoot });
    await store.ensureProject(LOCAL_OWNER, repoRoot);
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), store, {
      cwd: repoRoot,
    });
    try {
      const expected = await validateCatalog({
        scope: "full",
        cwd: repoRoot,
        strict: true,
      });
      const res = await jsonFetch(`${base}/api/catalog/validate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ strict: true }),
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual(expected);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("BF-1 rejects pipeline and task together", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf1-bad-"));
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf1-bad-store-"));
    await seedHttpCatalogRepo(repoRoot);
    const store = createRunStore({ rootDir: storeRoot });
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), store, {
      cwd: repoRoot,
    });
    try {
      const res = await jsonFetch(`${base}/api/catalog/validate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ pipeline: "pipelines/single.pipeline.yaml", task: netTask("sample") }),
      });
      expect(res.status).toBe(400);
      expect(res.body.error).toContain("at most one");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("resolves a workspace pipeline against the workspace root, not the host cwd", async () => {
    const bootCwd = await mkdtemp(path.join(tmpdir(), "sf-http-validate-cwd-"));
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-validate-store-"));
    const store = createRunStore({ rootDir: storeRoot });
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), store, {
      cwd: bootCwd,
    });
    const { workspaceCatalogPath } = await import("../src/project/workspaceCatalog.js");
    const workspace = workspaceCatalogPath();
    const dir = path.join(workspace, "starters", "validate-probe");
    try {
      await mkdir(dir, { recursive: true });
      for (const name of ["topic-brief.pipeline.yaml", "write-brief.yaml"]) {
        const text = await readFile(path.join(process.cwd(), "starters", "topic-brief", name), "utf8");
        await writeFile(
          path.join(dir, name),
          name.endsWith(".pipeline.yaml") ? text.replace("id: topic-brief\n", "id: topic-brief\nmodel: cursor/auto\n") : text,
        );
      }
      const res = await jsonFetch(`${base}/api/catalog/validate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          pipeline: "starters/validate-probe/topic-brief.pipeline.yaml",
          project_root: "workspace",
          strict: true,
        }),
      });
      expect(res.status).toBe(200);
      expect(res.body.ok).toBe(true);
      const findings = (res.body.findings ?? []) as Array<{ message?: string }>;
      const messages = findings.map((finding) => finding.message ?? "").join("\n");
      expect(messages).not.toContain("Pipeline file not found");
      expect(messages).not.toContain(bootCwd);
    } finally {
      await rm(dir, { recursive: true, force: true });
      await closeServer(server);
    }
  });

  it("BF-2 GET /api/catalog/file reads catalog YAML", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf2-"));
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf2-store-"));
    await seedHttpCatalogRepo(repoRoot);
    const store = createRunStore({ rootDir: storeRoot });
    await store.ensureProject(LOCAL_OWNER, repoRoot);
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), store, {
      cwd: repoRoot,
    });
    try {
      const res = await jsonFetch(`${base}/api/catalog/file?path=${encodeURIComponent(netTask("sample"))}`);
      expect(res.status).toBe(200);
      expect(res.body.path).toBe(netTask("sample"));
      expect(res.body.content).toContain("id: sample");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("BF-2 refuses non-YAML paths such as .env", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf2-env-"));
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf2-env-store-"));
    await seedHttpCatalogRepo(repoRoot);
    await writeFile(path.join(repoRoot, ".env"), "SECRET=1\n");
    const store = createRunStore({ rootDir: storeRoot });
    await store.ensureProject(LOCAL_OWNER, repoRoot);
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), store, {
      cwd: repoRoot,
    });
    try {
      const res = await jsonFetch(
        `${base}/api/catalog/file?path=${encodeURIComponent(".env")}`,
      );
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("unsupported_file_type");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("BF-2 refuses symlink alias.yaml pointing at .env inside root", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf2-alias-env-"));
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf2-alias-env-store-"));
    await seedHttpCatalogRepo(repoRoot);
    await writeFile(path.join(repoRoot, ".env"), "SECRET=1\n");
    await symlink(path.join(repoRoot, ".env"), path.join(repoRoot, "alias.yaml"));
    const store = createRunStore({ rootDir: storeRoot });
    await store.ensureProject(LOCAL_OWNER, repoRoot);
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), store, {
      cwd: repoRoot,
    });
    try {
      const res = await jsonFetch(
        `${base}/api/catalog/file?path=${encodeURIComponent("alias.yaml")}`,
      );
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("unsupported_file_type");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("BF-2 refuses directory named dir.yaml", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf2-dir-yaml-"));
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf2-dir-yaml-store-"));
    await seedHttpCatalogRepo(repoRoot);
    await mkdir(path.join(repoRoot, "dir.yaml"));
    const store = createRunStore({ rootDir: storeRoot });
    await store.ensureProject(LOCAL_OWNER, repoRoot);
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), store, {
      cwd: repoRoot,
    });
    try {
      const res = await jsonFetch(
        `${base}/api/catalog/file?path=${encodeURIComponent("dir.yaml")}`,
      );
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("unsupported_file_type");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("BF-2 refuses symlink escape outside project root", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf2-symlink-"));
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf2-symlink-store-"));
    const outside = await mkdtemp(path.join(tmpdir(), "sf-http-bf2-outside-"));
    await seedHttpCatalogRepo(repoRoot);
    await writeFile(path.join(outside, "secret.yaml"), "id: leaked\n");
    await symlink(path.join(outside, "secret.yaml"), path.join(repoRoot, "pipelines/leak.yaml"));
    const store = createRunStore({ rootDir: storeRoot });
    await store.ensureProject(LOCAL_OWNER, repoRoot);
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), store, {
      cwd: repoRoot,
    });
    try {
      const res = await jsonFetch(
        `${base}/api/catalog/file?path=${encodeURIComponent("pipelines/leak.yaml")}`,
      );
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("path_outside_project_root");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("BF-2 returns 404 for missing catalog file", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf2-miss-"));
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf2-miss-store-"));
    await seedHttpCatalogRepo(repoRoot);
    const store = createRunStore({ rootDir: storeRoot });
    await store.ensureProject(LOCAL_OWNER, repoRoot);
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), store, {
      cwd: repoRoot,
    });
    try {
      const res = await jsonFetch(
        `${base}/api/catalog/file?path=${encodeURIComponent("tasks/missing.task.yaml")}`,
      );
      expect(res.status).toBe(404);
      expect(res.body.code).toBe("catalog_file_not_found");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("BF-2 returns 413 when catalog file exceeds size cap", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf2-big-"));
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf2-big-store-"));
    await seedHttpCatalogRepo(repoRoot);
    const bigPath = path.join(repoRoot, "tasks/huge.task.yaml");
    await writeFile(bigPath, `id: huge\ngoal: ${"x".repeat(512 * 1024)}\n`);
    const store = createRunStore({ rootDir: storeRoot });
    await store.ensureProject(LOCAL_OWNER, repoRoot);
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), store, {
      cwd: repoRoot,
    });
    try {
      const res = await jsonFetch(
        `${base}/api/catalog/file?path=${encodeURIComponent("tasks/huge.task.yaml")}`,
      );
      expect(res.status).toBe(413);
      expect(res.body.code).toBe("catalog_file_too_large");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("BF-3 GET /api/tasks/:id returns task detail", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf3-"));
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf3-store-"));
    await seedHttpCatalogRepo(repoRoot);
    const store = createRunStore({ rootDir: storeRoot });
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), store, {
      cwd: repoRoot,
    });
    try {
      const res = await jsonFetch(`${base}/api/tasks/sample`);
      expect(res.status).toBe(200);
      expect(res.body.task).toMatchObject({
        id: "sample",
        goal: "Design a calendar web app",
        context: "Personal productivity prototype",
        path: netTask("sample"),
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("BF-3 GET /api/tasks/:id returns 404 for unknown task", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf3-miss-"));
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf3-miss-store-"));
    await seedHttpCatalogRepo(repoRoot);
    const store = createRunStore({ rootDir: storeRoot });
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), store, {
      cwd: repoRoot,
    });
    try {
      const res = await jsonFetch(`${base}/api/tasks/missing-task`);
      expect(res.status).toBe(404);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("BF-3 GET /api/tasks/:id returns 400 for unknown project_root filter", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf3-filter-"));
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf3-filter-store-"));
    await seedHttpCatalogRepo(repoRoot);
    const store = createRunStore({ rootDir: storeRoot });
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), store, {
      cwd: repoRoot,
    });
    try {
      const res = await jsonFetch(
        `${base}/api/tasks/sample?project_root=${encodeURIComponent("/no/such/root")}`,
      );
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("unknown_project_root");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("BF-4 PATCH /api/triggers/:id toggles enabled in YAML and store", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf4-"));
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf4-store-"));
    await seedHttpCatalogRepo(repoRoot);
    const store = createRunStore({ rootDir: storeRoot });
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), store, {
      cwd: repoRoot,
    });
    try {
      const res = await jsonFetch(`${base}/api/triggers/manual-fire`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      expect(res.status).toBe(200);
      expect(res.body.enabled).toBe(false);
      const onDisk = await readFile(
        path.join(repoRoot, "triggers/manual-fire.trigger.yaml"),
        "utf8",
      );
      expect(onDisk).toContain("enabled: false");
      const wireRoot = await realpath(repoRoot);
      const record =
        (await store.getTrigger(LOCAL_OWNER, `${wireRoot}::manual-fire`)) ??
        (await store.getTrigger(LOCAL_OWNER, "manual-fire"));
      expect(record?.enabled).toBe(false);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("BF-4 PATCH rejects unknown body fields", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf4-fields-"));
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf4-fields-store-"));
    await seedHttpCatalogRepo(repoRoot);
    const store = createRunStore({ rootDir: storeRoot });
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), store, {
      cwd: repoRoot,
    });
    try {
      const res = await jsonFetch(`${base}/api/triggers/manual-fire`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false, pipeline: "x" }),
      });
      expect(res.status).toBe(400);
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("BF-4 PATCH preserves YAML comments and key order", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf4-format-"));
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf4-format-store-"));
    await seedHttpCatalogRepo(repoRoot);
    const triggerPath = path.join(repoRoot, "triggers/ordered.trigger.yaml");
    const before = [
      "# Keep this comment",
      "pipeline: single",
      "id: ordered-trigger",
      "kind: manual",
      "enabled: true",
      "",
    ].join("\n");
    await writeFile(triggerPath, before);
    clearFindProjectRootCacheForTests();
    const store = createRunStore({ rootDir: storeRoot });
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), store, {
      cwd: repoRoot,
    });
    try {
      const res = await jsonFetch(`${base}/api/triggers/ordered-trigger`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ enabled: false }),
      });
      expect(res.status).toBe(200);
      const after = await readFile(triggerPath, "utf8");
      expect(after).toContain("# Keep this comment");
      expect(after.indexOf("pipeline:")).toBeLessThan(after.indexOf("id:"));
      expect(after).toContain("enabled: false");
      expect(after).not.toContain("enabled: true");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("BF-5 GET /api/triggers/:id includes adapter_status", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf5-"));
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf5-store-"));
    await seedHttpCatalogRepo(repoRoot);
    const store = createRunStore({ rootDir: storeRoot });
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), store, {
      cwd: repoRoot,
    });
    try {
      const res = await jsonFetch(`${base}/api/triggers/manual-fire`);
      expect(res.status).toBe(200);
      expect(res.body.adapter_status).toMatchObject({
        adapter: "manual",
        state: "idle",
      });
      const status = await jsonFetch(`${base}/api/triggers/manual-fire/status`);
      expect(status.status).toBe(200);
      expect(status.body.adapter).toBe("manual");
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });

  it("BF-6 GET /api/skills/usage indexes stage skills", async () => {
    const repoRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf6-"));
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-bf6-store-"));
    await seedHttpCatalogRepo(repoRoot);
    await writeFile(
      path.join(repoRoot, "stageflow.yaml"),
      [
        "version: 1",
        "model: anthropic/claude-sonnet-4-5",
        "catalog:",
        "  pipelines:",
        "    - pipelines",
        "    - pipelines/skilled.pipeline.yaml",
        "  tasks:",
        "    - tasks",
        "  triggers:",
        "    - triggers",
        "",
      ].join("\n"),
    );
    clearFindProjectRootCacheForTests();
    const store = createRunStore({ rootDir: storeRoot });
    const registeredRoot = await store.ensureProject(LOCAL_OWNER, repoRoot);
    const { server, base } = await withServer(storeRoot, scriptedFakeAgent([]), store, {
      cwd: repoRoot,
    });
    try {
      const res = await jsonFetch(
        `${base}/api/skills/usage?project_root=${encodeURIComponent(registeredRoot)}`,
      );
      expect(res.status).toBe(200);
      expect(res.body.usages["code-review"]).toEqual({
        stage_ids: ["review"],
        pipeline_ids: ["skilled"],
      });
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    }
  });
});

describe("GET /api/catalog/roots (U6)", () => {
  afterEach(() => {
    resetGlobalStageflowHomeForTests();
  });

  it("lists workspace and registered roots with labels, and no packaged examples root", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "sf-http-roots-home-"));
    await withEnv({ STAGEFLOW_HOME: home }, async () => {
      resetGlobalStageflowHomeForTests();
      const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-http-roots-store-"));
      const store = createRunStore({ rootDir: storeRoot });
      const { server, base } = await withServer(
        storeRoot,
        scriptedFakeAgent([]),
        store,
        { cwd: catalogRoot },
      );
      try {
        const res = await jsonFetch(`${base}/api/catalog/roots`);
        expect(res.status).toBe(200);
        expect(Array.isArray(res.body.roots)).toBe(true);
        const examples = res.body.roots.find(
          (row: { project_root: string }) => row.project_root === "examples",
        );
        const workspace = res.body.roots.find(
          (row: { project_root: string }) => row.project_root === "workspace",
        );
        const registered = res.body.roots.find(
          (row: { kind: string }) => row.kind === "registered",
        );
        expect(examples).toBeUndefined();
        expect(workspace).toMatchObject({
          kind: "workspace",
          label: "Workspace",
          read_only: false,
          available: true,
        });
        expect(registered).toMatchObject({
          read_only: false,
          available: true,
        });
        expect(typeof registered.label).toBe("string");
      } finally {
        await closeServer(server);
      }
    });
  });
});


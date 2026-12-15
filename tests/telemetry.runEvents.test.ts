import { cp, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { makeMutationLock } from "../src/agent/providerAuth.js";
import { scriptedFakeAgent, type FakeAgentBehavior } from "../src/agent/fakeAgent.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { clearFindProjectRootCacheForTests } from "../src/project/findProjectRoot.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { startUiServer } from "../src/server/http.js";
import { TELEMETRY_BATCH_SIZE, getHostTelemetry } from "../src/telemetry/emitter.js";
import { STAGEFLOW_CLIENT_HEADER, STAGEFLOW_CLI_CLIENT } from "../src/telemetry/client.js";
import { createFakeTelemetrySink, type FakeTelemetrySink } from "../src/telemetry/fakeSink.js";
import { durationBucket, stageCountBucket } from "../src/telemetry/registry.js";
import {
  resetTelemetryEnvSnapshotForTests,
  setTelemetryEnvSnapshotForTests,
} from "../src/telemetry/envSnapshot.js";
import { closeServer } from "./helpers/closeServer.js";
import { netPipeline, netTask } from "./helpers/fixturePaths.js";
import { mcpCall } from "./helpers/mcpCall.js";
import { initTempGitRepo } from "./helpers/projectContext.js";
import { waitFor } from "./helpers/waitFor.js";
import { bindStageflowHomeForTests } from "./helpers/workspaceTestHarness.js";
import type { AskOperatorPrompt } from "../src/tools/askOperator.js";
import type { RunStore } from "../src/runstore/port.js";

import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const SECRET_KEY = "sk-ant-api03-telemetry-secret";
const SECRET_PATH = "/Users/operator/private/pipeline-secret.yaml";
const PIPELINE_ID = "named-pipeline-do-not-leak";
const STAGE_ID = "named-stage-do-not-leak";
const MODEL_ID = "claude-sonnet-4-5";
const PROVIDER_KEY = "sk-provider-secret-value";
const UNKNOWN_PROVIDER = "custom-lab";

const success = (summary: string): FakeAgentBehavior => ({
  type: "emit",
  envelope: { status: "success", summary, artifacts: [] },
});

const prompt: AskOperatorPrompt = {
  kind: "free_text",
  id: "prompt-1",
  message: SECRET_KEY,
};

let catalogRoot: string;
let cleanupCatalog: () => Promise<void>;
const servers: Array<{ close: (cb?: () => void) => void }> = [];
const dirs: string[] = [];

beforeAll(async () => {
  const setup = await initTempGitRepo();
  catalogRoot = await realpath(setup.root);
  cleanupCatalog = setup.cleanup;
  for (const dir of ["pipelines", "tasks", "stages"]) {
    await cp(path.join(fixtures, dir), path.join(catalogRoot, dir), { recursive: true });
  }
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
  await writeFile(
    path.join(catalogRoot, "stages", `${STAGE_ID}.yaml`),
    [
      `id: ${STAGE_ID}`,
      "gate_kinds:",
      "  - free_text",
      `system_prompt: ${SECRET_KEY}`,
      `model: anthropic/${MODEL_ID}`,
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
    path.join(catalogRoot, "pipelines", "leak.pipeline.yaml"),
    [
      `id: ${PIPELINE_ID}`,
      "stages:",
      `  - id: ${STAGE_ID}`,
      `    uses: ../stages/${STAGE_ID}.yaml`,
      "",
    ].join("\n"),
  );
  await writeFile(
    path.join(catalogRoot, "tasks", "leak.task.yaml"),
    [
      "id: leak-task",
      `goal: ${SECRET_KEY}`,
      `context: ${SECRET_PATH}`,
      "constraints: none",
      "",
    ].join("\n"),
  );
  clearFindProjectRootCacheForTests();
});

afterAll(async () => {
  clearFindProjectRootCacheForTests();
  await cleanupCatalog();
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => closeServer(server)));
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  resetGlobalStageflowHomeForTests();
  resetTelemetryEnvSnapshotForTests();
});

beforeEach(() => {
  setTelemetryEnvSnapshotForTests({});
});

async function startHost(
  agent: ReturnType<typeof scriptedFakeAgent>,
  sink: FakeTelemetrySink = createFakeTelemetrySink(),
  extra: { cwd?: string; providerAuthContext?: Parameters<typeof startUiServer>[0]["providerAuthContext"] } = {},
) {
  const home = await mkdtemp(path.join(tmpdir(), "sf-telemetry-run-"));
  dirs.push(home);
  bindStageflowHomeForTests(home);
  const cwd = extra.cwd ?? catalogRoot;
  const store = createRunStore({ rootDir: home });
  await store.ensureProject(LOCAL_OWNER, cwd);
  const started = await startUiServer({
    agent,
    cwd,
    rootDir: home,
    store,
    port: 0,
    uiDistDir: path.join(home, "missing-ui"),
    telemetrySink: sink,
    mcpStateless: true,
    ...(extra.providerAuthContext ? { providerAuthContext: extra.providerAuthContext } : {}),
  });
  servers.push(started.server);
  const address = started.server.address();
  if (!address || typeof address === "string") throw new Error("expected a port");
  const base = `http://127.0.0.1:${address.port}`;
  const call = async (
    method: string,
    urlPath: string,
    body?: unknown,
    headers?: Record<string, string>,
  ) => {
    const response = await fetch(`${base}${urlPath}`, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    return {
      status: response.status,
      body: (text ? JSON.parse(text) : {}) as Record<string, unknown>,
    };
  };
  return { home, base, call, store: started.store ?? store, sink, server: started.server };
}

async function enable(call: Awaited<ReturnType<typeof startHost>>["call"]) {
  const enabled = await call("PUT", "/api/telemetry", { enabled: true });
  expect(enabled.status).toBe(200);
  expect(enabled.body.enabled).toBe(true);
}

async function finishedRun(
  store: RunStore,
  runId: string,
  status: "succeeded" | "failed" | "cancelled",
) {
  await waitFor(async () => (await store.readRun(LOCAL_OWNER, runId)).status === status);
  const meta = await store.readRunMeta(LOCAL_OWNER, runId);
  return meta;
}

function runFinished(sink: FakeTelemetrySink) {
  return sink.events.filter((event) => event.name === "run_finished");
}

describe("run_finished", () => {
  it("emits status, duration, stage count and origin for console, CLI and MCP starts", async () => {
    const sink = createFakeTelemetrySink();
    const host = await startHost(scriptedFakeAgent([success("ui"), success("cli"), success("mcp")]), sink);
    await enable(host.call);

    const ui = await host.call("POST", "/api/runs", {
      task: netTask("sample"),
      pipeline: netPipeline("single"),
    });
    expect(ui.status).toBe(202);
    const uiId = ui.body.runId as string;
    const uiMeta = await finishedRun(host.store, uiId, "succeeded");
    expect(uiMeta.origin).toBeUndefined();

    const cli = await host.call(
      "POST",
      "/api/runs",
      { task: netTask("sample"), pipeline: netPipeline("single") },
      { [STAGEFLOW_CLIENT_HEADER]: STAGEFLOW_CLI_CLIENT },
    );
    expect(cli.status).toBe(202);
    const cliId = cli.body.runId as string;
    await finishedRun(host.store, cliId, "succeeded");

    const mcp = await mcpCall(host.base, "start_run", {
      pipeline: netPipeline("single"),
      task: { id: "mcp-inline", goal: "from mcp" },
    });
    expect(mcp.isError).toBe(false);
    const mcpId = mcp.payload.runId as string;
    await finishedRun(host.store, mcpId, "succeeded");

    await getHostTelemetry().flush();
    const cliMeta = await host.store.readRunMeta(LOCAL_OWNER, cliId);
    const mcpMeta = await host.store.readRunMeta(LOCAL_OWNER, mcpId);
    const events = runFinished(sink);
    expect(events.map((event) => event.properties.origin)).toEqual(["ui", "cli", "mcp"]);
    const metas = [uiMeta, cliMeta, mcpMeta];
    events.forEach((event, index) => {
      const meta = metas[index]!;
      expect(event.properties).toEqual({
        status: "succeeded",
        duration_bucket: durationBucket(Date.parse(meta.finished_at ?? "") - Date.parse(meta.created_at)),
        stage_count_bucket: stageCountBucket(meta.pipeline_dag?.nodes.length ?? 0),
        origin: event.properties.origin,
      });
    });
  });

  it("omits secrets, paths, model ids and custom names", async () => {
    const sink = createFakeTelemetrySink();
    const host = await startHost(scriptedFakeAgent([success("leak")]), sink);
    await enable(host.call);
    const started = await host.call("POST", "/api/runs", {
      task: netTask("leak"),
      pipeline: "pipelines/leak.pipeline.yaml",
    });
    expect(started.status).toBe(202);
    await finishedRun(host.store, started.body.runId as string, "succeeded");
    await getHostTelemetry().flush();
    const blob = JSON.stringify(sink.events);
    for (const secret of [SECRET_KEY, SECRET_PATH, PIPELINE_ID, STAGE_ID, MODEL_ID, catalogRoot, host.home, "leak-task"]) {
      expect(blob).not.toContain(secret);
    }
    expect(runFinished(sink)).toHaveLength(1);
  });

  it("adds a coarse error code only when the failure reason is one", async () => {
    const sink = createFakeTelemetrySink();
    const host = await startHost(
      scriptedFakeAgent([
        { type: "throw", message: "internal_error" },
        { type: "throw", message: `${SECRET_KEY} ${SECRET_PATH}` },
      ]),
      sink,
    );
    await enable(host.call);
    const coded = await host.call("POST", "/api/runs", {
      task: netTask("sample"),
      pipeline: netPipeline("single"),
    });
    await finishedRun(host.store, coded.body.runId as string, "failed");
    const messy = await host.call("POST", "/api/runs", {
      task: netTask("sample"),
      pipeline: netPipeline("single"),
    });
    await finishedRun(host.store, messy.body.runId as string, "failed");
    await getHostTelemetry().flush();
    const events = runFinished(sink);
    expect(events.map((event) => event.properties)).toEqual([
      expect.objectContaining({ status: "failed", error_code: "internal_error", origin: "ui" }),
      expect.objectContaining({ status: "failed", origin: "ui" }),
    ]);
    expect(events[1]?.properties.error_code).toBeUndefined();
    const blob = JSON.stringify(sink.events);
    expect(blob).not.toContain(SECRET_KEY);
    expect(blob).not.toContain(SECRET_PATH);
  });

  it("emits cancelled without a free-text reason", async () => {
    const sink = createFakeTelemetrySink();
    const host = await startHost(
      scriptedFakeAgent([
        {
          type: "wait_then_emit",
          waitRequests: [prompt],
          envelope: { status: "success", summary: "after", artifacts: [] },
        },
      ]),
      sink,
    );
    await enable(host.call);
    const started = await host.call("POST", "/api/runs", {
      task: netTask("sample"),
      pipeline: netPipeline("single"),
    });
    const runId = started.body.runId as string;
    await waitFor(async () => {
      const detail = await host.store.readRun(LOCAL_OWNER, runId);
      return detail.stages.some((stage) => stage.status === "waiting_for_input");
    });
    const cancelled = await host.call("POST", `/api/runs/${encodeURIComponent(runId)}/cancel`, {
      reason: `stop ${SECRET_PATH}`,
    });
    expect(cancelled.status).toBe(202);
    await finishedRun(host.store, runId, "cancelled");
    await getHostTelemetry().flush();
    expect(runFinished(sink).map((event) => event.properties)).toEqual([
      expect.objectContaining({
        status: "cancelled",
        origin: "ui",
        stage_count_bucket: "1",
      }),
    ]);
    expect(runFinished(sink)[0]?.properties.error_code).toBeUndefined();
    expect(JSON.stringify(sink.events)).not.toContain(SECRET_KEY);
    expect(JSON.stringify(sink.events)).not.toContain(SECRET_PATH);
  });

  it("records rerun origin from the console, the CLI header, and MCP", async () => {
    const sink = createFakeTelemetrySink();
    const host = await startHost(
      scriptedFakeAgent([
        success("seed"),
        success("ui-rerun"),
        success("cli-rerun"),
        success("mcp-rerun"),
      ]),
      sink,
    );
    await enable(host.call);
    const seed = await host.call("POST", "/api/runs", {
      task: netTask("sample"),
      pipeline: netPipeline("single"),
    });
    expect(seed.status).toBe(202);
    const seedId = seed.body.runId as string;
    await finishedRun(host.store, seedId, "succeeded");

    const ui = await host.call("POST", `/api/runs/${encodeURIComponent(seedId)}/rerun`, {});
    expect(ui.status).toBe(202);
    const uiId = ui.body.runId as string;
    const uiMeta = await finishedRun(host.store, uiId, "succeeded");
    expect(uiMeta.origin).toBeUndefined();

    const cli = await host.call(
      "POST",
      `/api/runs/${encodeURIComponent(seedId)}/rerun`,
      {},
      { [STAGEFLOW_CLIENT_HEADER]: STAGEFLOW_CLI_CLIENT },
    );
    expect(cli.status).toBe(202);
    const cliId = cli.body.runId as string;
    expect((await finishedRun(host.store, cliId, "succeeded")).origin).toBeUndefined();

    const mcp = await mcpCall(host.base, "start_run", { from_run: seedId });
    expect(mcp.isError).toBe(false);
    const mcpId = mcp.payload.runId as string;
    expect((await finishedRun(host.store, mcpId, "succeeded")).origin).toBeUndefined();

    await getHostTelemetry().flush();
    expect(runFinished(sink).map((event) => event.properties.origin)).toEqual([
      "ui",
      "ui",
      "cli",
      "mcp",
    ]);
  });

  it("emits nothing while consent is off", async () => {
    const sink = createFakeTelemetrySink();
    const host = await startHost(scriptedFakeAgent([success("quiet")]), sink);
    const started = await host.call("POST", "/api/runs", {
      task: netTask("sample"),
      pipeline: netPipeline("single"),
    });
    expect(started.status).toBe(202);
    await finishedRun(host.store, started.body.runId as string, "succeeded");
    await getHostTelemetry().flush();
    expect(sink.events).toEqual([]);
  });

  it("still finishes the run when the sink throws or hangs", async () => {
    const failing = createFakeTelemetrySink();
    failing.fail(new Error("posthog down"));
    const failedHost = await startHost(scriptedFakeAgent([success("still-ok")]), failing);
    await enable(failedHost.call);
    for (let index = 0; index < TELEMETRY_BATCH_SIZE - 1; index += 1) {
      getHostTelemetry().emit("feature_used", { feature: "browser" });
    }
    const startedAt = performance.now();
    const started = await failedHost.call("POST", "/api/runs", {
      task: netTask("sample"),
      pipeline: netPipeline("single"),
    });
    expect(started.status).toBe(202);
    const runId = started.body.runId as string;
    await finishedRun(failedHost.store, runId, "succeeded");
    expect(performance.now() - startedAt).toBeLessThan(2_500);
    await getHostTelemetry().flush();
    expect((await failedHost.store.readRun(LOCAL_OWNER, runId)).status).toBe("succeeded");
    expect(failing.events).toEqual([]);

    const hanging = createFakeTelemetrySink();
    hanging.hang();
    const slowHost = await startHost(scriptedFakeAgent([success("slow-sink")]), hanging);
    await enable(slowHost.call);
    for (let index = 0; index < TELEMETRY_BATCH_SIZE - 1; index += 1) {
      getHostTelemetry().emit("feature_used", { feature: "mcp" });
    }
    const slowStarted = performance.now();
    const slow = await slowHost.call("POST", "/api/runs", {
      task: netTask("sample"),
      pipeline: netPipeline("single"),
    });
    const slowId = slow.body.runId as string;
    await finishedRun(slowHost.store, slowId, "succeeded");
    expect(performance.now() - slowStarted).toBeLessThan(2_500);
    expect((await slowHost.store.readRun(LOCAL_OWNER, slowId)).status).toBe("succeeded");
    expect(hanging.events).toEqual([]);
  });
});

describe("provider_connected", () => {
  function runtime(failLogin = false) {
    const stored = new Set<string>();
    const providers = ["anthropic", UNKNOWN_PROVIDER].map((id) => ({
      id,
      name: id,
      auth: { apiKey: { login: async () => ({}) } },
    }));
    return {
      getProviders: () => providers,
      getProvider: (id: string) => providers.find((provider) => provider.id === id),
      getProviderAuthStatus: (id: string) => ({ configured: stored.has(id) }),
      listCredentials: async () => [...stored].map((providerId) => ({ providerId, type: "api_key" as const })),
      checkAuth: async () => undefined,
      login: async (id: string) => {
        if (failLogin) throw new Error("invalid key");
        stored.add(id);
      },
      logout: async () => undefined,
    };
  }

  async function providerHost(failLogin = false, sink = createFakeTelemetrySink()) {
    return startHost(scriptedFakeAgent([]), sink, {
      cwd: undefined,
      providerAuthContext: {
        createRuntime: async () => runtime(failLogin) as never,
        lock: makeMutationLock(),
      },
    });
  }

  it("emits the provider kind only", async () => {
    const sink = createFakeTelemetrySink();
    const host = await providerHost(false, sink);
    await enable(host.call);
    const headers = { Origin: host.base };
    const known = await host.call(
      "POST",
      "/api/providers/anthropic/login",
      { authType: "api_key", apiKey: PROVIDER_KEY },
      headers,
    );
    expect(known.status).toBe(200);
    const unknown = await host.call(
      "POST",
      `/api/providers/${UNKNOWN_PROVIDER}/login`,
      { authType: "api_key", apiKey: PROVIDER_KEY, model: MODEL_ID },
      headers,
    );
    expect(unknown.status).toBe(200);
    await getHostTelemetry().flush();
    expect(sink.events.filter((event) => event.name === "provider_connected").map((event) => event.properties)).toEqual([
      { provider_kind: "anthropic" },
      { provider_kind: "other" },
    ]);
    const blob = JSON.stringify(sink.events);
    expect(blob).not.toContain(PROVIDER_KEY);
    expect(blob).not.toContain(UNKNOWN_PROVIDER);
    expect(blob).not.toContain(MODEL_ID);
    expect(blob).not.toContain("apiKey");
  });

  it("emits nothing when login fails or consent is off", async () => {
    const off = createFakeTelemetrySink();
    const quiet = await providerHost(false, off);
    const headers = { Origin: quiet.base };
    const saved = await quiet.call(
      "POST",
      "/api/providers/anthropic/login",
      { authType: "api_key", apiKey: PROVIDER_KEY },
      headers,
    );
    expect(saved.status).toBe(200);
    await getHostTelemetry().flush();
    expect(off.events).toEqual([]);

    const failing = createFakeTelemetrySink();
    const host = await providerHost(true, failing);
    await enable(host.call);
    const denied = await host.call(
      "POST",
      "/api/providers/anthropic/login",
      { authType: "api_key", apiKey: PROVIDER_KEY },
      { Origin: host.base },
    );
    expect(denied.status).not.toBe(200);
    await getHostTelemetry().flush();
    expect(failing.events.filter((event) => event.name === "provider_connected")).toEqual([]);
  });
});

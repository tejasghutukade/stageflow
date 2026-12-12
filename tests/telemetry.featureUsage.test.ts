import { sqlitePublishStores } from "../src/runstore/sqlite/artifactStore.js";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import * as childProcess from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { publishArtifact } from "../src/artifacts/publish.js";
import { catalogRootsForArtifacts } from "../src/artifacts/projectScope.js";
import { createInMemoryProfileStore } from "../src/browser/memoryProfileStore.js";
import type { StageBrowserSupport } from "../src/browser/browserHost.js";
import { resolveStageBrowserEnv } from "../src/browser/stageBrowserEnv.js";
import { createChannelHost, stageChannels } from "../src/channels/host.js";
import { registerChannelProvider, unregisterChannelProvider } from "../src/channels/providers.js";
import { createFunctionInvoker } from "../src/functions/invoke.js";
import { FunctionService } from "../src/functions/service.js";
import { FunctionStore } from "../src/functions/store.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { StageHitlController } from "../src/hitl/controller.js";
import { serveStageMcpCall, setStageMcpUpstreamForTests } from "../src/runtime/stageMcpHost.js";
import { createRunStore, createRunStoreWithConnection, sqliteConnectionFromStore } from "../src/runstore/createStore.js";
import {
  TELEMETRY_HEARTBEAT_INTERVAL_MS,
  createTelemetryEmitter,
  installHostTelemetry,
  uninstallHostTelemetry,
  type TelemetryEmitter,
} from "../src/telemetry/emitter.js";
import { createFakeTelemetrySink, type FakeTelemetrySink } from "../src/telemetry/fakeSink.js";
import { noteFeatureUsed, resetFeatureUsageForTests } from "../src/telemetry/featureUsage.js";
import { TELEMETRY_FEATURES } from "../src/telemetry/registry.js";
import { fakeChannelProvider } from "./fixtures/fakeChannelProvider.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

const SECRET = "feature-usage-secret-value";

describe("feature usage helper", () => {
  let enabled = true;
  let sink: FakeTelemetrySink;
  let emitter: TelemetryEmitter;

  beforeEach(() => {
    enabled = true;
    sink = createFakeTelemetrySink();
    emitter = createTelemetryEmitter({
      sink,
      consentState: () => ({ enabled, decision: "test" }),
    });
    installHostTelemetry(emitter);
    resetFeatureUsageForTests();
  });

  afterEach(() => {
    emitter.dispose();
    uninstallHostTelemetry(emitter);
    resetFeatureUsageForTests();
  });

  it("emits each feature once per process lifetime and only the enum", async () => {
    for (const feature of TELEMETRY_FEATURES) {
      noteFeatureUsed(feature);
      noteFeatureUsed(feature);
    }
    await emitter.flush();
    expect(sink.events).toEqual(
      TELEMETRY_FEATURES.map((feature) => ({ name: "feature_used", properties: { feature } })),
    );
    expect(JSON.stringify(sink.events)).not.toContain(SECRET);
  });

  it("does not remember a use that was not enqueued, then emits the next use after consent is on", async () => {
    enabled = false;
    noteFeatureUsed("artifact");
    noteFeatureUsed("artifact");
    await emitter.flush();
    expect(sink.events).toEqual([]);

    enabled = true;
    noteFeatureUsed("artifact");
    await emitter.flush();
    expect(sink.events).toEqual([{ name: "feature_used", properties: { feature: "artifact" } }]);
    noteFeatureUsed("artifact");
    await emitter.flush();
    expect(sink.events).toHaveLength(1);
  });
});

describe("heartbeat cadence", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("emits one heartbeat at start and then at most once per 24h, and stops on shutdown", async () => {
    vi.useFakeTimers();
    const sink = createFakeTelemetrySink();
    const emitter = createTelemetryEmitter({
      sink,
      consentState: () => ({ enabled: true, decision: "test" }),
      heartbeatIntervalMs: TELEMETRY_HEARTBEAT_INTERVAL_MS,
    });
    await emitter.flush();
    expect(sink.events).toEqual([{ name: "heartbeat", properties: {} }]);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(TELEMETRY_HEARTBEAT_INTERVAL_MS - 1);
    await emitter.flush();
    expect(sink.events).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(1);
    await emitter.flush();
    expect(sink.events).toEqual([
      { name: "heartbeat", properties: {} },
      { name: "heartbeat", properties: {} },
    ]);

    await emitter.shutdown();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(TELEMETRY_HEARTBEAT_INTERVAL_MS);
    await emitter.flush();
    expect(sink.events).toHaveLength(2);
  });

  it("drops the start heartbeat while consent is off and emits on the next interval after consent is on", async () => {
    vi.useFakeTimers();
    let enabled = false;
    const sink = createFakeTelemetrySink();
    const emitter = createTelemetryEmitter({
      sink,
      consentState: () => ({ enabled, decision: "test" }),
      heartbeatIntervalMs: TELEMETRY_HEARTBEAT_INTERVAL_MS,
    });
    await emitter.flush();
    expect(sink.events).toEqual([]);

    enabled = true;
    await vi.advanceTimersByTimeAsync(TELEMETRY_HEARTBEAT_INTERVAL_MS - 1);
    await emitter.flush();
    expect(sink.events).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    await emitter.flush();
    expect(sink.events).toEqual([{ name: "heartbeat", properties: {} }]);

    emitter.dispose();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(TELEMETRY_HEARTBEAT_INTERVAL_MS);
    expect(sink.events).toHaveLength(1);
  });
});

describe("feature usage call sites", () => {
  let enabled = true;
  let sink: FakeTelemetrySink;
  let emitter: TelemetryEmitter;
  const dirs: string[] = [];

  beforeEach(() => {
    enabled = true;
    sink = createFakeTelemetrySink();
    emitter = createTelemetryEmitter({ sink, consentState: () => ({ enabled, decision: "test" }) });
    installHostTelemetry(emitter);
    resetFeatureUsageForTests();
  });

  afterEach(async () => {
    emitter.dispose();
    uninstallHostTelemetry(emitter);
    resetFeatureUsageForTests();
    setStageMcpUpstreamForTests(undefined);
    unregisterChannelProvider("fake");
    delete process.env.CH_FEATURE_TOKEN;
    resetGlobalStageflowHomeForTests();
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  function featureEvents(feature: string) {
    return sink.events.filter((event) => event.name === "feature_used" && event.properties.feature === feature);
  }

  it("counts an HITL wait once and omits the prompt", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-feature-hitl-"));
    dirs.push(root);
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({ owner: LOCAL_OWNER,  pipelineId: "single", taskYaml: "id: t\ngoal: g\n" });
    const hitl = new StageHitlController({ store });
    const handle = {
      stageId: "clarify",
      next: () => Promise.reject(new Error("unused")),
      deliverAnswer: () => {},
      close: async () => {},
    };
    const request = { kind: "free_text", id: "prompt-1", message: SECRET };
    const first = hitl.enterWait(run.runId, "clarify", handle, request);
    await vi.waitFor(() => expect(hitl.hasLiveWait(run.runId, "clarify")).toBe(true));
    hitl.clearLiveWait(run.runId, "clarify");
    await first.catch(() => undefined);
    const second = hitl.enterWait(run.runId, "clarify", handle, request);
    await vi.waitFor(() => expect(hitl.hasLiveWait(run.runId, "clarify")).toBe(true));
    hitl.clearLiveWait(run.runId, "clarify");
    await second.catch(() => undefined);
    await emitter.flush();
    expect(featureEvents("hitl_gate")).toEqual([{ name: "feature_used", properties: { feature: "hitl_gate" } }]);
    expect(JSON.stringify(sink.events)).not.toContain(SECRET);
    await store.close();
  });

  it("counts a stage channel send once and omits the message", async () => {
    const provider = fakeChannelProvider();
    registerChannelProvider(provider);
    process.env.CH_FEATURE_TOKEN = SECRET;
    const root = await mkdtemp(path.join(tmpdir(), "sf-feature-ch-"));
    dirs.push(root);
    await writeFile(
      path.join(root, "connections.yaml"),
      `version: 1
connections:
  - id: ops
    provider: fake
    config: { inbox: ops@b.test }
    secrets: { token: env:CH_FEATURE_TOKEN }
`,
    );
    const host = createChannelHost(root);
    const stage = {
      id: "notify",
      system_prompt: "x",
      channels: [{ connection: "ops", to: "#secret-room", operations: ["send" as const] }],
    };
    const send = () => stageChannels(host, stage, "run-1").send({ text: SECRET, operationKey: `k-${Math.random()}` });
    enabled = false;
    await send();
    await emitter.flush();
    expect(featureEvents("channel")).toEqual([]);

    enabled = true;
    await send();
    await send();
    await emitter.flush();
    expect(featureEvents("channel")).toEqual([{ name: "feature_used", properties: { feature: "channel" } }]);
    expect(JSON.stringify(sink.events)).not.toContain(SECRET);
    expect(JSON.stringify(sink.events)).not.toContain("ops");
    expect(JSON.stringify(sink.events)).not.toContain("#secret-room");
    await host.stop();
  });

  it("counts a stage browser session setup once and omits the stage id", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-feature-browser-"));
    dirs.push(root);
    const support: StageBrowserSupport = {
      host: {
        async ensureProfileBrowser() {
          throw new Error("profile browser");
        },
        async stageEnv() {
          return { AGENT_BROWSER_SESSION: SECRET };
        },
        async profileBrowserEnv() {
          return {};
        },
      },
      profiles: createInMemoryProfileStore(),
      blockedSites: [],
      display: () => ({ hasDisplay: false, docker: false }),
    };
    const input = {
      runId: "run-secret",
      stageId: SECRET,
      scope: "local",
      runDir: root,
      browser: {},
    };
    await resolveStageBrowserEnv(support, input);
    await resolveStageBrowserEnv(support, input);
    await emitter.flush();
    expect(featureEvents("browser")).toEqual([{ name: "feature_used", properties: { feature: "browser" } }]);
    expect(JSON.stringify(sink.events)).not.toContain(SECRET);
  });

  it("counts a permitted stage MCP tool call once and skips a denied call", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "sf-feature-mcp-"));
    dirs.push(home);
    process.env.STAGEFLOW_HOME = home;
    resetGlobalStageflowHomeForTests();
    setStageMcpUpstreamForTests({
      async list() {
        return { ok: true, tools: [] };
      },
      async call() {
        return { ok: true, text: SECRET };
      },
    });
    const frozen = [{ name: "secret-mcp-server", url: "https://secret-mcp.example/mcp" }];
    const denied = await serveStageMcpCall({
      frozen,
      stage: { mcp: ["secret-mcp-server"], mcp_tools: { "secret-mcp-server": ["allowed"] } },
      server: "secret-mcp-server",
      tool: "hidden_tool",
      arguments: { q: SECRET },
      signal: new AbortController().signal,
    });
    expect(denied.ok).toBe(false);
    await emitter.flush();
    expect(featureEvents("mcp")).toEqual([]);

    const called = await serveStageMcpCall({
      frozen,
      stage: { mcp: ["secret-mcp-server"], mcp_tools: { "secret-mcp-server": ["allowed"] } },
      server: "secret-mcp-server",
      tool: "allowed",
      arguments: { q: SECRET },
      signal: new AbortController().signal,
    });
    expect(called.ok).toBe(true);
    await serveStageMcpCall({
      frozen,
      stage: { mcp: ["secret-mcp-server"] },
      server: "secret-mcp-server",
      tool: "allowed",
      arguments: { q: SECRET },
      signal: new AbortController().signal,
    });
    await emitter.flush();
    expect(featureEvents("mcp")).toEqual([{ name: "feature_used", properties: { feature: "mcp" } }]);
    expect(JSON.stringify(sink.events)).not.toContain(SECRET);
    expect(JSON.stringify(sink.events)).not.toContain("secret-mcp-server");
    expect(JSON.stringify(sink.events)).not.toContain("allowed");
  });

  it("counts a function execution once and omits the source", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "sf-feature-fn-home-"));
    const project = await mkdtemp(path.join(tmpdir(), "sf-feature-fn-project-"));
    dirs.push(home, project);
    const { connection } = createRunStoreWithConnection({ rootDir: home, openerMode: "migrate" });
    try {
      const service = new FunctionService({ store: new FunctionStore(connection) });
      const source = `export default function execute() {\n  return { passed: true, note: "${SECRET}" };\n}\n`;
      await service.create(
        project,
        { id: "score", name: "Function score", kind: "verification", source, capabilities: [], bindings: [] },
        { source: "file" },
      );
      const invoker = createFunctionInvoker({
        db: connection,
        env: {},
        stageflowHome: home,
        forkFn: (() => {
          const child = new EventEmitter() as ChildProcess & { emitSuccess: () => void };
          child.stdout = null;
          child.stderr = null;
          child.kill = (() => true) as ChildProcess["kill"];
          child.disconnect = () => {};
          child.emitSuccess = () => {
            child.emit("message", {
              type: "result",
              ok: true,
              value: { ok: true },
              logs: "",
              logsTruncated: false,
              disposed: true,
            });
            child.emit("exit", 0, null);
          };
          child.send = (() => {
            queueMicrotask(() => child.emitSuccess());
            return true;
          }) as ChildProcess["send"];
          return child;
        }) as typeof childProcess.fork,
      });
      await invoker.call(project, { functionId: "score", kind: "verification" });
      await invoker.call(project, { functionId: "score", kind: "verification" });
      await emitter.flush();
      expect(featureEvents("function")).toEqual([{ name: "feature_used", properties: { feature: "function" } }]);
      expect(JSON.stringify(sink.events)).not.toContain(SECRET);
    } finally {
      connection.close();
    }
  });

  it("counts a published artifact once and omits the title and body", async () => {
    const home = await mkdtemp(path.join(tmpdir(), "sf-feature-art-home-"));
    const project = await mkdtemp(path.join(tmpdir(), "sf-feature-art-proj-"));
    dirs.push(home, project);
    process.env.STAGEFLOW_HOME = home;
    resetGlobalStageflowHomeForTests();
    const store = createRunStore({ rootDir: home });
    try {
      const registered = await store.ensureProject(project);
      const db = sqliteConnectionFromStore(store)!;
      const roots = await catalogRootsForArtifacts(store);
      const body = {
        owner: { kind: "stage" as const, pipeline: "sales", stage: "summarize" },
        projectRoot: registered,
        id: "weekly",
        kind: "static.markdown",
        title: SECRET,
        bytes: Buffer.from(SECRET),
        publishSource: "api" as const,
        roots,
      };
      await publishArtifact(sqlitePublishStores(db), body);
      await publishArtifact(sqlitePublishStores(db), body);
      await emitter.flush();
      expect(featureEvents("artifact")).toEqual([{ name: "feature_used", properties: { feature: "artifact" } }]);
      expect(JSON.stringify(sink.events)).not.toContain(SECRET);
    } finally {
      await store.close();
    }
  });
});

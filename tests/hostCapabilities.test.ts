import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, vi } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { createOAuthLoginSessionManager } from "../src/agent/oauthSessionManager.js";
import { makeMutationLock } from "../src/agent/providerAuth.js";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { runProvidersCommand } from "../src/cli/providersCommand.js";
import { HostConfigError, loadHostConfig } from "../src/config/hostConfig.js";
import { validatePipeline } from "../src/config/validateCatalog.js";
import { clearFindProjectRootCacheForTests } from "../src/project/findProjectRoot.js";
import { resolveStageMcpServers } from "../src/config/resolveStageMcpServers.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { attemptSessionPath } from "../src/runstore/workspaceLayout.js";
import { stageCapabilityFailure } from "../src/runtime/inprocessStage.js";
import { RunManager } from "../src/runtime/runManager.js";
import { markStageInterrupted } from "../src/runtime/stageRecovery.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import {
  localToolServerRefused,
  parseDisabledCapabilities,
  resolveHostCapabilities,
  unavailableStageCapability,
} from "../src/server/hostCapabilities.js";
import { startUiServer } from "../src/server/http.js";
import { handleProviderRoutes } from "../src/server/providerRoutes.js";
import { closeServer } from "./helpers/closeServer.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { SAMPLE_TASK } from "./helpers/fixturePaths.js";
import { waitFor } from "./helpers/waitFor.js";
import { initTempGitRepo } from "./helpers/projectContext.js";

const DISABLED = "STAGEFLOW_DISABLED_CAPABILITIES";
const REFUSAL = (capability: string) => ({ code: "capability_disabled", capability });

afterEach(() => {
  vi.unstubAllEnvs();
  clearFindProjectRootCacheForTests();
});

describe("resolveHostCapabilities", () => {
  it("offers every switchable capability by default", () => {
    const list = resolveHostCapabilities({}, { browserHost: true });
    expect(list.every((c) => c.id === "stage_sandbox" || c.available)).toBe(true);
    expect(list.map((c) => c.id)).toEqual([
      "provider_setup",
      "agent_backend:claude",
      "model_provider:cursor",
      "browser_sessions",
      "inbound_email",
      "local_tool_servers",
      "stage_sandbox",
      "file_choice",
      "host_settings",
      "host_maintenance",
      "usage_data",
      "skill_install",
      "channel_connections",
      "evals",
      "consumer_identity",
      "a2a",
      "public_inbound",
      "github_polling",
    ]);
  });

  it("reports browser sessions and the stage sandbox from how the Host is set up", () => {
    const bare = resolveHostCapabilities({}, {});
    expect(bare.find((c) => c.id === "browser_sessions")).toEqual({ id: "browser_sessions", available: false, reason: "not_configured" });
    expect(bare.find((c) => c.id === "stage_sandbox")).toEqual({ id: "stage_sandbox", available: false, reason: "not_configured" });
    const sandboxed = resolveHostCapabilities({ STAGEFLOW_STAGE_CONTAINER_IMAGE: "img:1" }, {});
    expect(sandboxed.find((c) => c.id === "stage_sandbox")).toEqual({ id: "stage_sandbox", available: true });
  });

  it("marks listed ids disabled_by_host", () => {
    const list = resolveHostCapabilities({ [DISABLED]: " provider_setup , model_provider:cursor" });
    expect(list.find((c) => c.id === "provider_setup")).toEqual({ id: "provider_setup", available: false, reason: "disabled_by_host" });
    expect(list.find((c) => c.id === "model_provider:cursor")?.reason).toBe("disabled_by_host");
    expect(list.find((c) => c.id === "inbound_email")?.available).toBe(true);
  });

  it("refuses unknown and non-switchable ids as config_invalid", () => {
    for (const raw of ["nope", "stage_sandbox"]) {
      expect(() => parseDisabledCapabilities(raw), raw).toThrow(HostConfigError);
      try {
        parseDisabledCapabilities(raw);
      } catch (err) {
        expect((err as HostConfigError).code).toBe("config_invalid");
      }
    }
  });

  it("switches browser sessions off, and refuses a stage browser only then (#286)", () => {
    const off = resolveHostCapabilities({ [DISABLED]: "browser_sessions" }, { browserHost: true });
    expect(off.find((c) => c.id === "browser_sessions")).toEqual({ id: "browser_sessions", available: false, reason: "disabled_by_host" });
    expect(unavailableStageCapability({ model: "anthropic/x", backend: "pi", browser: { profile: "work" } }, { [DISABLED]: "browser_sessions" })).toBe("browser_sessions");
    expect(unavailableStageCapability({ model: "anthropic/x", backend: "pi" }, { [DISABLED]: "browser_sessions" })).toBeUndefined();
    expect(unavailableStageCapability({ model: "anthropic/x", backend: "pi", browser: { profile: "work" } }, {})).toBeUndefined();
  });

  it("fails Host config on an unknown id and keeps valid ones", () => {
    expect(() => loadHostConfig({ env: { [DISABLED]: "nope" }, configFilePath: null })).toThrow(/unknown capability "nope"/);
    const config = loadHostConfig({ env: { [DISABLED]: "inbound_email" }, configFilePath: null });
    expect(config.disabledCapabilities).toEqual(["inbound_email"]);
    expect(loadHostConfig({ env: {}, configFilePath: null }).disabledCapabilities).toEqual([]);
  });
});

describe("provider_setup off", () => {
  function fakeRuntime() {
    const provider = { id: "acme", name: "Acme", auth: { apiKey: { login: async () => ({}) } } };
    return {
      getProviders: () => [provider],
      getProvider: (id: string) => (id === "acme" ? provider : undefined),
      getProviderAuthStatus: () => ({ configured: true }),
      listCredentials: async () => [],
      checkAuth: async () => undefined,
      login: async () => undefined,
      logout: async () => undefined,
    };
  }

  async function call(method: string, url: string): Promise<{ status: number; body: unknown }> {
    let status = 0;
    let body: unknown;
    await handleProviderRoutes({ method, url } as IncomingMessage, {} as ServerResponse, {
      cwd: process.cwd(),
      readJsonBody: async () => ({ authType: "api_key", apiKey: "sk-test" }),
      json: (_res, code, payload) => {
        status = code;
        body = payload;
      },
      providerAuthContext: { createRuntime: async () => fakeRuntime() as never, lock: makeMutationLock() },
      oauthSessions: createOAuthLoginSessionManager(),
    });
    return { status, body };
  }

  it("refuses the auth and detect routes and still lists providers", async () => {
    vi.stubEnv(DISABLED, "provider_setup");
    for (const [method, url] of [
      ["GET", "/api/providers/detect"],
      ["GET", "/api/providers/acme/auth"],
      ["POST", "/api/providers/acme/login"],
      ["POST", "/api/providers/acme/logout"],
    ] as const) {
      const res = await call(method, url);
      expect(res.status, url).toBe(403);
      expect(res.body, url).toMatchObject(REFUSAL("provider_setup"));
    }
    expect((await call("GET", "/api/providers")).status).toBe(200);
  });

  it("makes sf providers login, logout and source exit non-zero with the code", async () => {
    for (const args of [["login", "acme"], ["logout", "acme"], ["source", "get"], ["source", "set", "sf_owned"]]) {
      const errors: string[] = [];
      const code = await runProvidersCommand(args, process.cwd(), {
        env: { [DISABLED]: "provider_setup" },
        log: () => undefined,
        error: (line: string) => errors.push(line),
      });
      expect(code, args.join(" ")).toBe(1);
      expect(errors.join("\n"), args.join(" ")).toContain("capability_disabled");
    }
  });
});

describe("Host routes", () => {
  it("reports the list, refuses disabled features, and leaves defaults alone", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-capabilities-"));
    const host = await startUiServer({ cwd: root, rootDir: root, port: 0, agent: scriptedFakeAgent({}), uiDistDir: path.join(root, "no-ui") });
    const send = async (method: string, route: string, body?: unknown) => {
      const response = await fetch(`${host.url}${route}`, {
        method,
        headers: { "Content-Type": "application/json", Origin: host.url },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    try {
      const on = await send("GET", "/api/capabilities");
      expect(on.status).toBe(200);
      const caps = on.body.capabilities as Array<{ id: string; available: boolean }>;
      expect(caps.find((c) => c.id === "provider_setup")?.available).toBe(true);
      const info = await send("GET", "/api/host-info");
      expect(info.body.capabilities).toEqual(caps);
      expect((await send("GET", "/api/email/accounts")).status).toBe(200);

      vi.stubEnv(DISABLED, "provider_setup,inbound_email,local_tool_servers");
      const off = await send("GET", "/api/capabilities");
      expect((off.body.capabilities as Array<{ id: string; reason?: string }>).find((c) => c.id === "inbound_email")?.reason).toBe("disabled_by_host");
      expect(await send("POST", "/api/settings", { credentialSource: "sf_owned" })).toMatchObject({ status: 403, body: REFUSAL("provider_setup") });
      expect(await send("GET", "/api/email/accounts")).toMatchObject({ status: 403, body: REFUSAL("inbound_email") });
      expect(await send("PUT", "/api/project-mcp/local", { config: { command: "node" } })).toMatchObject({ status: 403, body: REFUSAL("local_tool_servers") });
      expect(await send("POST", "/api/project-mcp/import", { json: { mcpServers: { local: { command: "node" } } } })).toMatchObject({ status: 403, body: REFUSAL("local_tool_servers") });
      expect((await send("GET", "/api/providers")).status).not.toBe(403);
    } finally {
      await closeServer(host.server);
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("Host boot with inbound_email off", () => {
  it("starts without watching mail and refuses the email routes", async () => {
    vi.stubEnv(DISABLED, "inbound_email");
    const root = await mkdtemp(path.join(tmpdir(), "sf-capabilities-email-"));
    const host = await startUiServer({ cwd: root, rootDir: root, port: 0, agent: scriptedFakeAgent({}), uiDistDir: path.join(root, "no-ui") });
    try {
      const response = await fetch(`${host.url}/api/email/watchers`);
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject(REFUSAL("inbound_email"));
    } finally {
      await closeServer(host.server);
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("validation and stored runs", () => {
  async function pipelineIn(root: string, lines: string[]): Promise<string> {
    const pipelinePath = path.join(root, "worker.pipeline.yaml");
    await writeFile(
      pipelinePath,
      [
        "id: worker",
        ...lines.filter((l) => !l.startsWith("    ")),
        "stages:",
        "  - id: worker",
        "    system_prompt: test",
        "    io:",
        "      input:",
        "        schema:",
        "          type: object",
        "      output:",
        "        schema:",
        "          type: object",
        ...lines.filter((l) => l.startsWith("    ")),
        "",
      ].join("\n"),
    );
    return pipelinePath;
  }

  const capabilityFindings = (result: Awaited<ReturnType<typeof validatePipeline>>) =>
    result.findings.filter((f) => f.code === "stage.capability_unavailable");

  it("rejects a pipeline whose model family or agent backend is off", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      const cursor = await pipelineIn(root, ["    model: cursor/composer-2"]);
      expect(capabilityFindings(await validatePipeline(cursor, { cwd: root }))).toHaveLength(0);
      vi.stubEnv(DISABLED, "model_provider:cursor");
      const [finding] = capabilityFindings(await validatePipeline(cursor, { cwd: root }));
      expect(finding).toMatchObject({ severity: "error", stageId: "worker" });
      expect(finding?.message).toContain("model_provider:cursor");

      const claude = await pipelineIn(root, ["agent: claude", "    model: anthropic/claude-sonnet-4-5"]);
      expect(capabilityFindings(await validatePipeline(claude, { cwd: root }))).toHaveLength(0);
      vi.stubEnv(DISABLED, "agent_backend:claude");
      const result = await validatePipeline(claude, { cwd: root });
      expect(result.ok).toBe(false);
      expect(capabilityFindings(result)[0]?.message).toContain("agent_backend:claude");
    } finally {
      await cleanup();
    }
  });

  it("rejects a stage browser when browser_sessions is off", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      const browsing = await pipelineIn(root, ["    model: anthropic/claude-sonnet-4-5", "    browser:", "      profile: work"]);
      expect(capabilityFindings(await validatePipeline(browsing, { cwd: root }))).toHaveLength(0);
      vi.stubEnv(DISABLED, "browser_sessions");
      const [finding] = capabilityFindings(await validatePipeline(browsing, { cwd: root }));
      expect(finding).toMatchObject({ severity: "error", stageId: "worker" });
      expect(finding?.message).toContain("browser_sessions");
      const plain = await pipelineIn(root, ["    model: anthropic/claude-sonnet-4-5"]);
      expect(capabilityFindings(await validatePipeline(plain, { cwd: root }))).toHaveLength(0);
      expect(
        await stageCapabilityFailure({ stageId: "worker", stage: { model: "anthropic/claude-sonnet-4-5", browser: { profile: "work" } }, pipelineAgent: undefined, projectRoot: root }),
      ).toContain("browser_sessions");
    } finally {
      await cleanup();
    }
  });

  it("rejects a stdio MCP server when local_tool_servers is off", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await writeFile(
        path.join(root, ".mcp.json"),
        JSON.stringify({ mcpServers: { local: { command: "node" }, remote: { type: "http", url: "https://example.test/mcp" } } }),
      );
      const usesLocal = await pipelineIn(root, ["    model: anthropic/claude-sonnet-4-5", "    mcp:", "      local:", "        - t"]);
      expect(capabilityFindings(await validatePipeline(usesLocal, { cwd: root }))).toHaveLength(0);
      vi.stubEnv(DISABLED, "local_tool_servers");
      expect(capabilityFindings(await validatePipeline(usesLocal, { cwd: root }))[0]?.message).toContain('"local"');
      expect(await localToolServerRefused(root, "local")).toBe(true);
      expect(await localToolServerRefused(root, "remote")).toBe(false);

      const usesRemote = await pipelineIn(root, ["    model: anthropic/claude-sonnet-4-5", "    mcp:", "      remote:", "        - t"]);
      expect(capabilityFindings(await validatePipeline(usesRemote, { cwd: root }))).toHaveLength(0);
    } finally {
      await cleanup();
    }
  });

  it("fails a stored run's next attempt with the same code", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-capabilities-run-"));
    try {
      const input = { stageId: "worker", stage: { model: "cursor/composer-2" }, pipelineAgent: undefined, projectRoot: root };
      expect(await stageCapabilityFailure(input)).toBeUndefined();
      vi.stubEnv(DISABLED, "model_provider:cursor");
      expect(await stageCapabilityFailure(input)).toMatch(/^stage\.capability_unavailable: .*model_provider:cursor/);
      vi.stubEnv(DISABLED, "agent_backend:claude");
      expect(await stageCapabilityFailure({ ...input, stage: { model: "anthropic/x" }, pipelineAgent: "claude" })).toContain("agent_backend:claude");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails a stored run's next attempt when its stage uses a local MCP server", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-capabilities-mcp-"));
    try {
      await writeFile(
        path.join(root, ".mcp.json"),
        JSON.stringify({ mcpServers: { local: { command: "node" }, remote: { type: "http", url: "https://example.test/mcp" } } }),
      );
      const input = { stageId: "worker", stage: { model: "anthropic/x", mcp: ["remote", "local"] }, pipelineAgent: undefined, projectRoot: root };
      expect(await stageCapabilityFailure(input)).toBeUndefined();
      vi.stubEnv(DISABLED, "local_tool_servers");
      expect(await stageCapabilityFailure(input)).toMatch(/^stage\.capability_unavailable: .*"local".*local_tool_servers/);
      expect(await stageCapabilityFailure({ ...input, stage: { model: "anthropic/x", mcp: ["remote"] } })).toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses to start a local MCP server for an Agent or a stage", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-capabilities-resolve-"));
    try {
      await writeFile(
        path.join(root, ".mcp.json"),
        JSON.stringify({ mcpServers: { local: { command: "node" }, remote: { type: "http", url: "https://example.test/mcp" } } }),
      );
      const agent = { projectRoot: root, env: {}, scope: { kind: "agent" as const } };
      await expect(resolveStageMcpServers({ ...agent, allowlist: ["local"] })).resolves.toHaveProperty("local");
      vi.stubEnv(DISABLED, "local_tool_servers");
      await expect(resolveStageMcpServers({ ...agent, allowlist: ["local"] })).rejects.toMatchObject({ code: "capability_disabled" });
      await expect(resolveStageMcpServers({ projectRoot: root, env: {}, allowlist: ["local"] })).rejects.toMatchObject({
        code: "capability_disabled",
      });
      await expect(resolveStageMcpServers({ ...agent, allowlist: ["remote"] })).resolves.toHaveProperty("remote");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails a resumed interrupted stage whose agent backend was switched off", async () => {
    const { root, cleanup } = await initTempGitRepo();
    const storeRoot = await mkdtemp(path.join(tmpdir(), "sf-capabilities-store-"));
    try {
      await mkdir(path.join(root, "stages"), { recursive: true });
      await writeFile(
        path.join(root, "stages", "worker.yaml"),
        ["id: worker", "system_prompt: Do it.", "model: anthropic/claude-sonnet-4-5", "io:", "  input:", "    schema:", "      type: object", "  output:", "    schema:", "      type: object", ""].join("\n"),
      );
      const pipeline = path.join(root, "p.pipeline.yaml");
      await writeFile(pipeline, ["id: p", "stages:", "  - id: worker", "    uses: ./stages/worker.yaml", ""].join("\n"));
      const store = createRunStore({ rootDir: storeRoot });
      const manager = new RunManager({
        entryOwner: LOCAL_OWNER,
        agent: scriptedFakeAgent([{ type: "never_emit" }, { type: "emit", envelope: okEnvelope("worker") }]),
        store,
        cwd: root,
      });
      const started = await manager.startRun({ owner: LOCAL_OWNER, task: SAMPLE_TASK, pipeline });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      await waitFor(async () => (await store.readRun(LOCAL_OWNER, started.runId)).stages.find((s) => s.stage_id === "worker")?.status === "failed");
      await markStageInterrupted({ owner: LOCAL_OWNER, store, runId: started.runId, stageId: "worker", reason: "orphaned_no_worker", status: "interrupted" });
      await store.updateRunStatus(LOCAL_OWNER, started.runId, "running");
      const sessionFile = attemptSessionPath(store.getWorkspaceDir(started.runId), "worker", 1);
      await mkdir(path.dirname(sessionFile), { recursive: true });
      await writeFile(sessionFile, '{"role":"assistant","text":"partial"}\n');

      await writeFile(path.join(root, "stageflow.yaml"), "version: 1\ncatalog:\n  pipelines:\n    - .\n  tasks: []\nagent: claude\n");
      vi.stubEnv(DISABLED, "agent_backend:claude");
      await manager.resumeTimedOutStage(started.runId, "worker");
      await waitFor(async () => (await store.readRunMeta(LOCAL_OWNER, started.runId)).status === "failed");
      const worker = (await store.readRun(LOCAL_OWNER, started.runId)).stages.find((s) => s.stage_id === "worker");
      expect(worker?.events.at(-1)).toMatchObject({ event: "failed" });
      expect(worker?.events.at(-1)?.reason).toMatch(/^stage\.capability_unavailable: .*agent_backend:claude/);
    } finally {
      await rm(storeRoot, { recursive: true, force: true });
      await cleanup();
    }
  });
});

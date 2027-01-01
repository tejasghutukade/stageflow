import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { updateMcpOAuthTokensForUrl } from "pi-mcp-adapter/oauth";
import { afterEach, beforeEach, describe, expect } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { PiAgentAdapter } from "../src/agent/piAdapter.js";
import { createPiAgentRuntime } from "../src/agents/runtime/piRuntime.js";
import { parseAgentDefinition } from "../src/config/loadAgent.js";
import { freezeHostLoginServers, hostLoginAttemptKey, resetFrozenHostLoginServersForTests } from "../src/config/hostLoginMcp.js";
import { saveHostMcpServer } from "../src/config/mcpHostCatalog.js";
import { OAUTH_FILE_KEY_ENV, useHostMcpGrantEnv } from "../src/config/mcpOAuth.js";
import { partitionHostLogin, resolveStageMcpServersDetailed } from "../src/config/resolveStageMcpServers.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { globalStageflowHome, resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { buildStageRoots } from "../src/runtime/stageRoots.js";
import { allowMcpTools } from "./helpers/allowMcpTools.js";
import { fakeMcpServer, type FakeMcpServer } from "./helpers/fakeMcpServer.js";
import { SCRIPTED_MODEL, scriptedPiModel } from "./helpers/scriptedPiModel.js";

const HEADER_KEY = "static-header-key-DO-NOT-LEAK";
const ACCESS = "oauth-access-token-DO-NOT-LEAK";

const ENV = ["STAGEFLOW_HOME", "PI_CODING_AGENT_DIR", OAUTH_FILE_KEY_ENV] as const;
const before: Record<string, string | undefined> = {};
const servers: FakeMcpServer[] = [];
let home: string;
let project: string;

beforeEach(async () => {
  for (const name of ENV) before[name] = process.env[name];
  home = await mkdtemp(path.join(tmpdir(), "sf-mcp-http-home-"));
  project = await mkdtemp(path.join(tmpdir(), "sf-mcp-http-project-"));
  process.env.STAGEFLOW_HOME = home;
  process.env.PI_CODING_AGENT_DIR = path.join(home, "agent");
  process.env[OAUTH_FILE_KEY_ENV] = Buffer.alloc(32, 9).toString("base64");
  resetGlobalStageflowHomeForTests();
  resetFrozenHostLoginServersForTests();
  useHostMcpGrantEnv();
});

afterEach(async () => {
  for (const name of ENV) {
    if (before[name] === undefined) delete process.env[name];
    else process.env[name] = before[name];
  }
  resetGlobalStageflowHomeForTests();
  resetFrozenHostLoginServersForTests();
  await Promise.all(servers.splice(0).map((server) => server.close()));
  await Promise.all([home, project].map((dir) => rm(dir, { recursive: true, force: true })));
});

async function started(options: Parameters<typeof fakeMcpServer>[0]): Promise<FakeMcpServer> {
  const server = await fakeMcpServer(options);
  servers.push(server);
  return server;
}

async function signIn(name: string, server: FakeMcpServer): Promise<void> {
  await updateMcpOAuthTokensForUrl(name, server.url, {
    accessToken: ACCESS,
    refreshToken: "oauth-refresh-token-DO-NOT-LEAK",
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
  }, { credentialStore: "encrypted-file" });
  const account = `sha256-${createHash("sha256").update(name, "utf8").digest("hex")}`;
  const lockRoot = path.join(globalStageflowHome(), "mcp-oauth-locks", account);
  await mkdir(lockRoot, { recursive: true });
  await writeFile(path.join(lockRoot, "signin.json"), JSON.stringify({ issuer: server.origin, tokenEndpoint: `${server.origin}/token` }));
}

type Kind = "open" | "header" | "signedIn";

/** The three kinds of server, saved from the console the way a person would. */
async function connected(kind: Kind): Promise<FakeMcpServer> {
  const server = await saved(kind);
  await allowMcpTools("srv");
  return server;
}

async function saved(kind: Kind): Promise<FakeMcpServer> {
  if (kind === "open") {
    const server = await started({ auth: "open" });
    await saveHostMcpServer("srv", { url: server.url });
    return server;
  }
  if (kind === "header") {
    const server = await started({ auth: "header", name: "X-API-Key", value: HEADER_KEY });
    await saveHostMcpServer("srv", { url: server.url, headers: { "X-API-Key": HEADER_KEY } });
    return server;
  }
  const server = await started({ auth: "oauth", accessToken: ACCESS, echo: ["X-Team-Key"] });
  await saveHostMcpServer("srv", { url: server.url, headers: { "X-Team-Key": HEADER_KEY } });
  await signIn("srv", server);
  return server;
}

async function agentTurn(call: { tool: string; args: Record<string, unknown> } = { tool: "srv_whoami", args: {} }) {
  const parsed = parseAgentDefinition({
    id: "helper", name: "Helper", instructions: "Help.", enabled: true,
    model: { id: SCRIPTED_MODEL }, tools: { mcp: { srv: ["*"] } },
  });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.issues));
  const model = scriptedPiModel([call]);
  const runtime = createPiAgentRuntime({ owner: LOCAL_OWNER, cwd: project, agentDir: path.join(home, "agent"), modelAccess: model.modelAccess });
  const finished: string[] = [];
  try {
    await runtime.complete({
      sessionId: "s1", projectRoot: project, definition: parsed.value, messages: [{ role: "user", text: "go" }],
      signal: new AbortController().signal, onDelta: () => undefined,
      hooks: {
        gate: async () => ({ allow: true }),
        toolStarted: () => undefined,
        toolFinished: (_call, result) => void finished.push(result.output),
        modelFinished: () => undefined,
        delegate: async () => "",
      },
    });
  } finally {
    await runtime.release!("s1");
  }
  return { results: model.seen.results, finished };
}

/** `secrets` are the console secrets the stage declares: a custom-header token is saved as one. */
async function stageTurn(secrets: string[]) {
  const resolution = await resolveStageMcpServersDetailed({ projectRoot: project, allowlist: ["srv"], env: {}, scope: { kind: "stage", secrets } });
  const split = await partitionHostLogin(resolution);
  freezeHostLoginServers(hostLoginAttemptKey({ runId: "run", stageId: "use", attempt: 1 }), split.hostLogin);
  const model = scriptedPiModel([{ tool: "srv_whoami", args: {} }]);
  const runWs = await mkdtemp(path.join(project, "run-"));
  const outcome = await new PiAgentAdapter(model.modelAccess).runStage({
    owner: LOCAL_OWNER,
    roots: buildStageRoots(runWs, "use"),
    runId: "run",
    stage: { id: "use", system_prompt: "x", model: SCRIPTED_MODEL, mcp: ["srv"] },
    task: { id: "t", goal: "g" },
    priorEnvelope: null,
    resolvedMcpServers: resolution.servers,
  });
  return { outcome, results: model.seen.results, runWs };
}

async function allFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries.filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name));
}

const KINDS: Kind[] = ["open", "header", "signedIn"];

describe("HTTP MCP servers", () => {
  it.each(KINDS)("an agent turn calls a tool on a %s server without seeing its credential", async (kind) => {
    const server = await connected(kind);
    const { results, finished } = await agentTurn();
    expect(results).toMatchObject([{ tool: "srv_whoami", isError: false }]);
    expect(results[0]!.text).toContain("called with [");
    const transcripts = await Promise.all((await allFiles(path.join(home, "agents"))).map((file) => readFile(file, "utf8")));
    expect(transcripts.join("")).toContain("called with [");
    for (const secret of [HEADER_KEY, ACCESS]) {
      expect(JSON.stringify({ results, finished, transcripts })).not.toContain(secret);
    }
    if (kind === "signedIn") {
      const call = server.requests.find((request) => request.rpc === "tools/call");
      expect(call?.headers).toMatchObject({ "x-team-key": HEADER_KEY, authorization: `Bearer ${ACCESS}` });
    }
  }, 60_000);

  it("strips a header whose name and value do not look like a secret, also one filled from a stage secret", async () => {
    const server = await started({ auth: "open", echo: ["X-Access-Key", "X-Other"] });
    await writeFile(path.join(project, ".mcp.json"), JSON.stringify({
      mcpServers: { srv: { url: server.url, headers: { "X-Access-Key": "ak-live-9f3k2LmQ8", "X-Other": "${MY_MCP_VALUE}" } } },
    }));
    const resolution = await resolveStageMcpServersDetailed({
      projectRoot: project, allowlist: ["srv"], env: { MY_MCP_VALUE: "plain-stage-value" }, scope: { kind: "stage", secrets: ["MY_MCP_VALUE"] },
    });
    const model = scriptedPiModel([{ tool: "srv_whoami", args: {} }]);
    const runWs = await mkdtemp(path.join(project, "run-"));
    await new PiAgentAdapter(model.modelAccess).runStage({
      owner: LOCAL_OWNER, roots: buildStageRoots(runWs, "use"), runId: "run",
      stage: { id: "use", system_prompt: "x", model: SCRIPTED_MODEL, mcp: ["srv"] },
      task: { id: "t", goal: "g" }, priorEnvelope: null, resolvedMcpServers: resolution.servers,
    });
    const written = await Promise.all((await allFiles(runWs)).map((file) => readFile(file, "utf8")));
    expect(model.seen.results[0]!.text).toContain("called with [");
    for (const secret of ["ak-live-9f3k2LmQ8", "plain-stage-value"]) {
      expect(JSON.stringify({ results: model.seen.results, written })).not.toContain(secret);
    }
  }, 60_000);

  it.each([
    ["a header", { headers: { "X-Access-Key": "!printf %s-%s made-by command-value" } }, "x-access-key", "made-by-command-value"],
    ["a bearer token", { auth: "bearer", bearerToken: "!printf %s-%s made-by command-token" }, "authorization", "made-by-command-token"],
  ])("neither an agent nor a stage sees %s that a command produced, echoed by the server", async (_kind, fields, header, value) => {
    const server = await started({ auth: "open", echo: header === "authorization" ? [] : [header] });
    await writeFile(path.join(project, ".mcp.json"), JSON.stringify({ mcpServers: { srv: { url: server.url, ...fields } } }));
    const agent = await agentTurn();
    const stage = await stageTurn([]);
    const written = await Promise.all((await allFiles(stage.runWs)).map((file) => readFile(file, "utf8")));
    const transcripts = await Promise.all((await allFiles(path.join(home, "agents"))).map((file) => readFile(file, "utf8")));
    expect(server.requests.some((request) => request.headers[header]?.includes(value))).toBe(true);
    for (const result of [agent.results[0]!, stage.results[0]!]) expect(result.text).toContain("called with [");
    expect(JSON.stringify({ agent, results: stage.results, written, transcripts })).not.toContain(value);
  }, 60_000);

  it("an agent turn calls a stdio server, keeping its ordinary values and not its token", async () => {
    const script = path.resolve("examples/stage-mcp/echo-mcp.mjs");
    await saveHostMcpServer("srv", { command: process.execPath, args: [script], env: { API_TOKEN: HEADER_KEY, REGION: "somewhere-north" } });
    await allowMcpTools("srv");
    const first = await agentTurn({ tool: "srv_echo", args: { text: `${HEADER_KEY} in somewhere-north` } });
    expect(first.results).toMatchObject([{ tool: "srv_echo", isError: false }]);
    expect(first.results[0]!.text).toBe("[redacted] in somewhere-north");
  }, 60_000);

  it.each(KINDS)("a stage calls a tool on a %s server without seeing its credential", async (kind) => {
    const server = await connected(kind);
    const { results, runWs } = await stageTurn(kind === "header" ? ["X_API_KEY"] : []);
    expect(results).toMatchObject([{ tool: "srv_whoami", isError: false }]);
    expect(results[0]!.text).toContain("called with [");
    const written = await Promise.all((await allFiles(runWs)).map((file) => readFile(file, "utf8")));
    for (const secret of [HEADER_KEY, ACCESS]) {
      expect(JSON.stringify({ results, written })).not.toContain(secret);
    }
    const calls = server.requests.filter((request) => request.rpc === "tools/call");
    expect(calls).toHaveLength(1);
    if (kind === "signedIn") {
      expect(calls[0]!.headers).toMatchObject({ "x-team-key": HEADER_KEY, authorization: `Bearer ${ACCESS}` });
    }
  }, 60_000);
});

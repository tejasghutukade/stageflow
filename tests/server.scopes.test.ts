import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { writeCatalogFile, readCatalogFile } from "../src/config/catalogFile.js";
import { resolveCatalogStartInput } from "../src/config/catalogRelativePath.js";
import { writeAudit } from "../src/logging/audit.js";
import { createMcpHttpHandler } from "../src/mcp/server.js";
import { createRunChangeBus } from "../src/runtime/runChangeBus.js";
import { MCP_TOOL_SCOPES, mcpToolScope } from "../src/mcp/toolScopes.js";
import { registerMcpTools } from "../src/mcp/tools.js";
import { requestAccess, runWithAccess, runWithoutAccess, scopeAllows, type ControlScope } from "../src/owner/access.js";
import { runWithOwner } from "../src/owner/context.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { resolveOwnerAndActor, type OwnerResolver } from "../src/owner/resolve.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { loadControlTokens, requiredScopeFor, tokenAccessScope } from "../src/server/controlToken.js";
import { startUiServer, type UiServerHandle } from "../src/server/http.js";
import { buildToolkit } from "../src/toolkit/index.js";
import { recordMcpTools } from "../src/toolkit/record.js";
import { closeServer } from "./helpers/closeServer.js";
import { initTempGitRepo } from "./helpers/projectContext.js";
import { bindStageflowHomeForTests } from "./helpers/workspaceTestHarness.js";

const DRIVE = "d".repeat(32);
const READ = "r".repeat(32);
const SCOPES: readonly ControlScope[] = ["read", "drive", "manage"];

/** Every `/api` route the Host serves, with the scope it needs. `null`: no control token applies. */
const ROUTES: Record<ControlScope | "open", string[]> = {
  open: [
    "POST /api/triggers/t/webhook",
    "POST /api/agent-inbound/c",
    "GET /api/public/chat/slug",
    "POST /api/public/chat/slug/admission",
    "POST /api/evals/internal/run-case",
    "GET /api/auth-hint",
    "POST /api/console-login",
  ],
  read: [
    "GET /api/health",
    "GET /api/host-info",
    "GET /api/capabilities",
    "GET /api/settings",
    "GET /api/overview",
    "GET /api/channels",
    "GET /api/a2a/status",
    "GET /api/a2a/callers",
    "GET /api/a2a/publications",
    "GET /api/a2a/publications/p",
    "GET /api/a2a/pipeline-stages",
    "GET /api/identity/connections",
    "GET /api/identity/assignments",
    "GET /api/identity/audit",
    "GET /api/identity/setup",
    "GET /api/project-mcp",
    "GET /api/project-mcp/s",
    "GET /api/project-mcp/s/tools",
    "GET /api/project-mcp/s/oauth",
    "GET /api/browser/profiles",
    "GET /api/telemetry",
    "GET /api/providers",
    "GET /api/providers/detect",
    "GET /api/providers/p/auth",
    "GET /api/models",
    "GET /api/memories",
    "GET /api/memories/m",
    "GET /api/memories/m/previous",
    "GET /api/memories/m/cards",
    "GET /api/memories/m/cards/previous",
    "GET /api/artifacts",
    "GET /api/artifacts/o/i",
    "GET /api/artifacts/o/i/versions",
    "GET /api/artifacts/o/i/content",
    "GET /api/artifacts/o/i/data",
    "GET /api/agents",
    "GET /api/agents/a",
    "GET /api/agents/a/channel",
    "GET /api/agents/sessions",
    "GET /api/agents/approvals",
    "GET /api/agents/stageflow-tools",
    "GET /api/internal-agents",
    "GET /api/agent-author/sessions",
    "GET /api/agent-author/sessions/s",
    "GET /api/guide",
    "GET /api/guide/threads",
    "GET /api/guide/threads/g",
    "GET /api/functions",
    "GET /api/functions/f",
    "GET /api/runs",
    "GET /api/runs/r",
    "GET /api/runs/r/artifact",
    "GET /api/runs/r/changes",
    "GET /api/runs/r/diff",
    "GET /api/runs/r/file",
    "GET /api/runs/r/stages/s/verification",
    "GET /api/runs/r/catalog-snapshot",
    "GET /api/runs/r/export",
    "GET /api/runs/r/debug-bundle",
    "GET /api/agents/a/channel/contact",
    "GET /api/agents/a/revisions",
    "GET /api/agents/a/revisions/1",
    "GET /api/agents/a/revisions/1/diff/2",
    "GET /api/agents/a/sessions",
    "GET /api/agents/a/sessions/s",
    "GET /api/agents/a/sessions/s/otlp",
    "GET /api/email/dispatches/health",
    "GET /api/evals/e/runs/estimate",
    "GET /api/evals/e/runs/1",
    "GET /api/evals/e/graders/g/calibrations",
    "GET /api/evals/e/failure-types",
    "GET /api/eval-runs/r/graders/g/label-queue",
    "GET /api/eval-runs/r/results",
    "GET /api/eval-runs/r/results/c",
    "GET /api/eval-runs/r/export",
    "GET /api/eval-runs/r/failures/suggestions",
    "GET /api/eval-runs/r/failures/status",
    "GET /api/functions/f/revisions",
    "GET /api/functions/f/revisions/1",
    "GET /api/functions/f/invocations",
    "GET /api/waiting",
    "GET /api/export",
    "GET /api/projects",
    "GET /api/catalog/roots",
    "GET /api/catalog/file",
    "GET /api/catalog/files",
    "GET /api/pipelines",
    "GET /api/stages",
    "GET /api/tasks",
    "GET /api/tasks/t",
    "GET /api/triggers",
    "GET /api/triggers/t",
    "GET /api/triggers/t/status",
    "GET /api/triggers/t/fires",
    "GET /api/evals",
    "GET /api/evals/e",
    "GET /api/evals/agent-targets",
    "GET /api/datasets",
    "GET /api/datasets/d",
    "GET /api/datasets/candidates",
    "GET /api/eval-runs",
    "GET /api/eval-runs/r",
    "GET /api/eval-compare",
    "GET /api/eval-engine",
    "GET /api/email/triggers",
    "GET /api/email/dispatches",
    "GET /api/email/events",
    "GET /api/email/watchers",
    "GET /api/email/submissions",
    "GET /api/workshop/autosave",
    "GET /api/workshop/picker",
    "GET /api/workshop/builds",
    "GET /api/workshop/builds/b",
    "GET /api/workshop/sessions",
    "GET /api/workshop/sessions/s",
    "GET /api/skills",
    "GET /api/skills/usage",
    "GET /api/extensions",
  ],
  drive: [
    "POST /api/runs",
    "DELETE /api/runs/r",
    "POST /api/runs/gc",
    "POST /api/runs/r/rerun",
    "POST /api/runs/r/stages/s/answer",
    "POST /api/runs/r/stages/s/feedback-decision",
    "POST /api/runs/r/stages/s/retry",
    "POST /api/runs/r/stages/s/resume",
    "POST /api/runs/r/stages/s/recovery",
    "POST /api/runs/r/stages/s/recovery/stop",
    "POST /api/runs/r/stages/s/abandon",
    "POST /api/runs/r/cancel",
    "POST /api/runs/r/save-catalog",
    "POST /api/projects",
    "DELETE /api/projects",
    "POST /api/channels",
    "POST /api/catalog/validate",
    "PUT /api/catalog/file",
    "POST /api/tasks",
    "PUT /api/tasks/t",
    "POST /api/tasks/import",
    "POST /api/stages",
    "POST /api/pipelines",
    "POST /api/drafts/validate",
    "POST /api/drafts/create",
    "POST /api/drafts/overwrite",
    "POST /api/drafts/plan",
    "POST /api/drafts/open",
    "POST /api/drafts/attach-task",
    "POST /api/triggers",
    "PUT /api/triggers/t",
    "PATCH /api/triggers/t",
    "POST /api/triggers/t/fire",
    "POST /api/models/refresh",
    "POST /api/memories",
    "PATCH /api/memories/m",
    "PATCH /api/memories/m/cards",
    "DELETE /api/memories/m/cards",
    "POST /api/artifacts",
    "DELETE /api/artifacts/o/i",
    "POST /api/artifacts/o/i/refresh",
    "POST /api/artifacts/o/i/query",
    "POST /api/artifacts/o/i/promote",
    "POST /api/artifacts/o/i/origins/approve",
    "DELETE /api/artifacts/o/i/origins/approval",
    "POST /api/agents",
    "POST /api/agents/validate",
    "POST /api/agents/a/save",
    "POST /api/agents/a/enable",
    "POST /api/agents/a/disable",
    "POST /api/agents/a/archive",
    "POST /api/agents/a/chat",
    "POST /api/agents/a/chat/stop",
    "POST /api/agents/a/sessions/s/approval/approve",
    "POST /api/agents/a/sessions/s/approval/deny",
    "POST /api/agents/a/sessions/s/ui-events",
    "POST /api/agent-author/chat",
    "POST /api/agent-author/undo",
    "POST /api/agent-author/sessions",
    "PUT /api/agent-author/sessions/s",
    "DELETE /api/agent-author/sessions/s",
    "POST /api/guide/threads",
    "PATCH /api/guide/threads/g",
    "POST /api/guide/threads/g/messages",
    "POST /api/guide/threads/g/stop",
    "POST /api/functions",
    "PUT /api/functions/f",
    "DELETE /api/functions/f",
    "POST /api/functions/f/duplicate",
    "POST /api/functions/f/test",
    "POST /api/evals",
    "PUT /api/evals/e",
    "POST /api/evals/validate",
    "POST /api/evals/sample",
    "POST /api/evals/try",
    "POST /api/evals/e/runs",
    "POST /api/datasets",
    "PATCH /api/datasets/d",
    "DELETE /api/eval-runs/r",
    "POST /api/eval-runs/r/cancel",
    "POST /api/email/triggers",
    "PATCH /api/email/triggers/t",
    "DELETE /api/email/triggers/t",
    "POST /api/email/replay/preview",
    "POST /api/email/replay/execute",
    "POST /api/email/dispatches/d/resume",
    "PUT /api/workshop/autosave",
    "DELETE /api/workshop/autosave",
    "POST /api/workshop/focus",
    "POST /api/workshop/builds",
    "PUT /api/workshop/builds/b",
    "POST /api/workshop/sessions",
    "PATCH /api/workshop/sessions/s",
    "POST /api/workshop/sessions/s/undo",
    "POST /api/workshop/sessions/s/accept",
    "POST /api/workshop/chat",
    "POST /api/workshop/chat/stop",
    "POST /api/workshop/disk-change",
    "POST /api/skills/install",
    "POST /api/skills/s/doctor",
    "POST /api/agents/a/sessions/s/turns/t/delivery/resend",
    "POST /api/agents/a/sessions/s/turns/t/delivery/delivered",
    "POST /api/agents/a/revisions/1/restore",
    "POST /api/evals/runs/estimate",
    "POST /api/evals/e/graders/g/suggest-examples",
    "POST /api/evals/e/graders/g/calibrate",
    "POST /api/datasets/preview",
    "PATCH /api/datasets/d/cases",
    "POST /api/datasets/d/convert",
    "PUT /api/eval-runs/r/results/c/1/review",
    "PUT /api/eval-runs/r/results/c/1/graders/g/label",
    "POST /api/eval-runs/r/failures/sort",
    "POST /api/eval-runs/r/failures/suggestions/accept",
    "POST /api/eval-runs/r/failures/suggestions/dismiss",
    "POST /api/email/dispatches/d/cancel",
  ],
  manage: [
    "GET /api/connections",
    "GET /api/connections/meta",
    "POST /api/connections",
    "POST /api/connections/test",
    "PATCH /api/connections/c",
    "DELETE /api/connections/c",
    "POST /api/connections/c/check",
    "POST /api/connections/c/validate-target",
    "GET /api/email/accounts",
    "POST /api/email/accounts",
    "GET /api/email/accounts/a",
    "PATCH /api/email/accounts/a",
    "DELETE /api/email/accounts/a",
    "GET /api/email/accounts/a/health",
    "POST /api/email/accounts/a/test",
    "GET /api/mcp-secrets",
    "PUT /api/mcp-secrets/n",
    "DELETE /api/mcp-secrets/n",
    "POST /api/project-mcp/import",
    "PUT /api/project-mcp/s",
    "DELETE /api/project-mcp/s",
    "POST /api/project-mcp/s/probe",
    "DELETE /api/project-mcp/s/oauth",
    "POST /api/project-mcp/s/oauth/start",
    "POST /api/project-mcp/s/oauth/complete",
    "POST /api/a2a/enable",
    "POST /api/a2a/disable",
    "POST /api/a2a/reload",
    "POST /api/a2a/callers",
    "PATCH /api/a2a/callers/c",
    "DELETE /api/a2a/callers/c",
    "POST /api/a2a/publications",
    "POST /api/a2a/publications/preview",
    "PATCH /api/a2a/publications/p",
    "DELETE /api/a2a/publications/p",
    "POST /api/identity/connections/oidc",
    "POST /api/identity/connections/handoff",
    "POST /api/identity/connections/channel",
    "POST /api/identity/connections/service",
    "POST /api/identity/connections/c/disable",
    "POST /api/identity/connections/c/oidc/prepare",
    "POST /api/identity/connections/c/oidc/tested",
    "POST /api/identity/connections/c/oidc/activate",
    "POST /api/identity/connections/c/oidc/rotate",
    "POST /api/identity/connections/c/revocation-source",
    "POST /api/identity/assignments",
    "POST /api/identity/assignments/a/revoke",
    "POST /api/identity/preview",
    "POST /api/identity/setup/enable",
    "POST /api/identity/setup/disable",
    "POST /api/identity/setup/engine",
    "POST /api/identity/setup/engine/test",
    "POST /api/identity/setup/orders",
    "POST /api/identity/setup/orders/clear",
    "POST /api/identity/setup/orders/signing-key",
    "POST /api/identity/setup/orders/test",
    "DELETE /api/browser/profiles/p",
    "DELETE /api/browser/profiles/p/pin",
    "POST /api/browser/profiles/p/check",
    "POST /api/browser/profiles/p/login",
    "POST /api/browser/profiles/p/login/finish",
    "DELETE /api/browser/profiles/p/login",
    "POST /api/settings",
    "PUT /api/telemetry",
    "POST /api/telemetry/reset-id",
    "POST /api/providers/p/login",
    "GET /api/providers/p/login/s",
    "POST /api/providers/p/login/s/answer",
    "POST /api/providers/p/login/s/cancel",
    "POST /api/providers/p/logout",
    "GET /api/backup",
    "GET /api/backup/f",
    "POST /api/backup",
    "GET /api/archive/a",
    "POST /api/archive",
    "POST /api/restore",
    "GET /api/update",
    "GET /api/update/preflight",
    "POST /api/update/check",
    "POST /api/update/apply",
    "POST /api/update/cancel",
    "POST /api/update/skip",
    "DELETE /api/update/skip",
    "PUT /api/update/settings",
    "POST /api/console-login/mint",
  ],
};

const walked = (["read", "drive", "manage"] as const).flatMap((scope) =>
  ROUTES[scope].map((entry) => {
    const [method, route] = entry.split(" ") as [string, string];
    return { method, route, scope };
  }),
);

const LIVE_VIEW = "/api/runs/r/stages/s/live-view";

let host: UiServerHandle;
let repo: { root: string; cleanup: () => Promise<void> };
let storeRoot: string;

/** The test's resolver: the person and their scope come from headers. */
const resolver: OwnerResolver = ({ request }) => {
  const scope = (request as IncomingMessage | undefined)?.headers["x-actor-scope"];
  return typeof scope === "string"
    ? { owner: LOCAL_OWNER, actor: { id: "person-1", name: "Person One", scope: scope as ControlScope } }
    : LOCAL_OWNER;
};

beforeAll(async () => {
  storeRoot = await mkdtemp(path.join(tmpdir(), "sf-scopes-"));
  repo = await initTempGitRepo();
  bindStageflowHomeForTests(storeRoot);
  host = await startUiServer({
    agent: scriptedFakeAgent([]),
    cwd: repo.root,
    rootDir: storeRoot,
    store: createRunStore({ rootDir: storeRoot }),
    port: 0,
    mcpStateless: true,
    controlTokens: loadControlTokens({ STAGEFLOW_CONTROL_TOKEN: DRIVE, STAGEFLOW_READ_TOKEN: READ }),
    ownerResolver: resolver,
  });
});

afterAll(async () => {
  await closeServer(host.server);
  await repo.cleanup();
  await rm(storeRoot, { recursive: true, force: true });
});

async function call(method: string, route: string, options: { token?: string; actor?: string; body?: string } = {}) {
  const response = await fetch(host.url + route, {
    method,
    headers: {
      Origin: host.url,
      "Content-Type": "application/json",
      Authorization: `Bearer ${options.token ?? DRIVE}`,
      ...(options.actor ? { "x-actor-scope": options.actor } : {}),
    },
    ...(method === "GET" || method === "DELETE" ? {} : { body: options.body ?? "not json" }),
  });
  const text = await response.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    // a download or a stream
  }
  return { status: response.status, body };
}

async function rpc(body: unknown, options: { token?: string; actor?: string; session?: string } = {}) {
  const response = await fetch(`${host.url}/mcp?toolsets=all`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${options.token ?? DRIVE}`,
      ...(options.actor ? { "x-actor-scope": options.actor } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  const data = text.split("\n").find((line) => line.startsWith("data: "));
  return JSON.parse(data ? data.slice(6) : text) as any;
}

describe("HTTP routes and scopes", () => {
  it("maps every route to its scope", () => {
    for (const { method, route, scope } of walked) {
      if (route === "/api/console-login/mint") continue;
      expect(requiredScopeFor(method, route), `${method} ${route}`).toBe(scope);
    }
    for (const entry of ROUTES.open) {
      const [method, route] = entry.split(" ") as [string, string];
      if (route === "/api/auth-hint" || route === "/api/console-login") continue;
      expect(requiredScopeFor(method, route), entry).toBeNull();
    }
  });

  it.each(SCOPES)("an actor with %s is refused exactly the routes above it", async (actor) => {
    for (const { method, route, scope } of walked) {
      if (scopeAllows(actor, scope)) continue;
      const answer = await call(method, route, { actor });
      expect(answer.status, `${method} ${route}`).toBe(403);
      expect(answer.body, `${method} ${route}`).toMatchObject({ error: "insufficient_scope", required_scope: scope });
    }
  });

  it.each(SCOPES)("an actor with %s reaches the routes within it", async (actor) => {
    // Updating, restoring and backing up would act on the machine, so their allowed side is the table above.
    const acts = /^\/api\/(update|restore|backup|archive)/;
    for (const { method, route, scope } of walked) {
      if (!scopeAllows(actor, scope) || (acts.test(route) && method !== "GET")) continue;
      const answer = await call(method, route, { actor });
      expect(answer.body?.error, `${method} ${route}`).not.toBe("insufficient_scope");
    }
  });

  it("refuses the read token everything above read, whatever the actor says", async () => {
    for (const { method, route, scope } of walked) {
      if (scope === "read") continue;
      const answer = await call(method, route, { token: READ, actor: "manage" });
      expect(answer.status, `${method} ${route}`).toBe(403);
      expect(answer.body.required_scope ?? answer.body.error, `${method} ${route}`).toBeDefined();
    }
  });

  it("keeps the control token's access for a plain owner", async () => {
    expect(tokenAccessScope("drive")).toBe("manage");
    expect(tokenAccessScope("read")).toBe("read");
    expect((await call("GET", "/api/connections")).status).toBe(200);
    expect((await call("GET", "/api/connections", { token: READ })).status).toBe(403);
    expect((await call("GET", "/api/runs", { token: READ })).status).toBe(200);
  });

  it("tells the console the caller's scope", async () => {
    expect((await call("GET", "/api/host-info")).body.access).toEqual({ scope: "manage" });
    expect((await call("GET", "/api/host-info", { token: READ })).body.access).toEqual({ scope: "read" });
    expect((await call("GET", "/api/host-info", { actor: "drive" })).body.access).toEqual({
      scope: "drive",
      actor: { id: "person-1", name: "Person One" },
    });
  });

  it("limits live view by the actor", async () => {
    for (const action of ["input", "dialog", "reopen-tab", "navigate"]) {
      const answer = await call("POST", `${LIVE_VIEW}/${action}`, { actor: "read" });
      expect(answer.body, action).toMatchObject({ error: "insufficient_scope", required_scope: "drive" });
    }
    const control = await call("POST", `${LIVE_VIEW}/ticket`, { actor: "read", body: '{"mode":"control"}' });
    expect(control.body).toMatchObject({ error: "insufficient_scope", required_scope: "drive" });
    const view = await call("POST", `${LIVE_VIEW}/ticket`, { actor: "read", body: '{"mode":"view"}' });
    expect(view.status).toBe(404);
  });

  it("needs manage to set a webhook secret", async () => {
    const trigger = JSON.stringify({ id: "hook", kind: "webhook", pipeline: "p.pipeline.yaml", secret: "s".repeat(32) });
    const answer = await call("POST", "/api/triggers", { actor: "drive", body: trigger });
    expect(answer.body).not.toMatchObject({ ok: true });
    expect([400, 403]).toContain(answer.status);
  });

  it("needs manage to author an agent that holds manage tools", async () => {
    const agent = { id: "connector", name: "Connector", instructions: "Help.", tools: { stageflow: { tools: ["get_connection"] } } };
    const answer = await call("POST", "/api/agents", { actor: "drive", body: JSON.stringify({ definition: agent }) });
    expect(answer.status).toBe(403);
    expect(answer.body).toEqual({ error: "insufficient_scope", code: "insufficient_scope", required_scope: "manage" });
  });

  it("needs manage to publish an agent revision that holds manage tools", async () => {
    const agent = { id: "publisher", name: "Publisher", instructions: "Help.", tools: { stageflow: { tools: ["get_connection"] } } };
    expect((await call("POST", "/api/agents", { actor: "manage", body: JSON.stringify({ definition: agent }) })).status).toBe(201);
    const publish = { target: "agent:publisher", channel: "stable" };
    for (const body of [publish, { ...publish, revision: 1 }]) {
      const refused = await call("POST", "/api/channels", { actor: "drive", body: JSON.stringify(body) });
      expect(refused.status).toBe(403);
      expect(refused.body).toEqual({ error: "insufficient_scope", code: "insufficient_scope", required_scope: "manage" });
    }
    const overMcp = async (actor: ControlScope) => {
      const answer = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "publish_channel", arguments: publish } }, { actor });
      return JSON.parse(answer.result.content[0].text);
    };
    expect(await overMcp("drive")).toEqual({ error: "insufficient_scope", code: "insufficient_scope", required_scope: "manage", status: 403 });
    expect(await overMcp("manage")).toMatchObject({ channel: "stable", revision: 1 });
    expect((await call("POST", "/api/channels", { actor: "manage", body: JSON.stringify(publish) })).status).toBe(200);
  });

  // A new path, method or sub-route changes this file: add the route to ROUTES above, then run vitest with -u.
  it("has no route declaration that was not reviewed against ROUTES", async () => {
    const dir = path.join(import.meta.dirname, "../src/server");
    const inventory: Record<string, string[]> = {};
    for (const file of (await readdir(dir, { recursive: true })).sort()) {
      if (!file.endsWith(".ts")) continue;
      const source = await readFile(path.join(dir, file), "utf8");
      const found = [
        ...source.matchAll(/["'`](\/api\/[^"'`\s]*)["'`]/g),
        ...source.matchAll(/(\/\^\\\/api(?:\\.|\[(?:\\.|[^\]])*\]|[^/\n\\[])*\/)/g),
        ...source.matchAll(/(tail [!=]== "[^"]*")/g),
      ].map((match) => match[1]!);
      const methods = [...source.matchAll(/method(?:\s*[!=]==|:)\s*"([A-Z]+)"/g)].map((match) => match[1]!);
      const counts = [...new Set(methods)].sort().map((m) => `${m} x${methods.filter((other) => other === m).length}`);
      const entries = [...[...new Set(found)].sort(), ...counts];
      if (entries.length > 0) inventory[file] = entries;
    }
    await expect(`${JSON.stringify(inventory, null, 2)}\n`).toMatchFileSnapshot("server.scopes.routes.json");
  });

  it("walks every route named in the server source", async () => {
    const dir = path.join(import.meta.dirname, "../src/server");
    const paths = [...walked.map((w) => w.route), ...ROUTES.open.map((entry) => entry.split(" ")[1]!)];
    const missing: string[] = [];
    for (const file of await readdir(dir)) {
      if (!file.endsWith(".ts") || file === "controlToken.ts" || file === "liveViewPath.ts") continue;
      const source = await readFile(path.join(dir, file), "utf8");
      for (const [, literal] of source.matchAll(/(?:pathname ===|pathname !==|path: )\s*"(\/api\/[^"]+)"/g)) {
        if (!paths.includes(literal!) && !paths.some((p) => p.startsWith(`${literal}/`))) missing.push(`${file}: ${literal}`);
      }
      for (const [, pattern] of source.matchAll(/\/\^(\\\/api\\\/(?:\\.|\[[^\]]*\]|[^/\n\\[])+)\$\//g)) {
        const route = new RegExp(`^${pattern}$`);
        if (!paths.some((p) => route.test(p))) missing.push(`${file}: ${route.source}`);
      }
    }
    expect(missing).toEqual([]);
  });
});

const toolDeps = () => ({ cwd: repo.root, store: {} as never, manager: {} as never });

describe("MCP tools and scopes", () => {
  it("has every registered tool in the table, and nothing else", () => {
    const registered = recordMcpTools(toolDeps()).map((tool) => tool.name).sort();
    expect(Object.keys(MCP_TOOL_SCOPES).sort()).toEqual(registered);
    expect(mcpToolScope("a_tool_added_later")).toBe("manage");
  });

  it.each(SCOPES)("refuses every tool above %s", async (scope) => {
    for (const tool of recordMcpTools(toolDeps())) {
      const required = mcpToolScope(tool.name);
      if (scopeAllows(scope, required)) continue;
      const result = (await runWithAccess({ scope }, async () => tool.handler({}, {}))) as { isError: boolean; content: Array<{ text: string }> };
      expect(result.isError, tool.name).toBe(true);
      expect(JSON.parse(result.content[0]!.text), tool.name).toEqual({
        error: "insufficient_scope",
        code: "insufficient_scope",
        required_scope: required,
        status: 403,
      });
    }
  });

  it("guards the tools the Guide and agents call with the person's scope", async () => {
    const tool = buildToolkit(toolDeps()).find((t) => t.name === "get_connection")!;
    const signal = new AbortController().signal;
    const refused = await runWithAccess({ scope: "drive" }, () => tool.run({}, { signal }));
    expect(refused.ok).toBe(false);
    expect(refused.text).toContain("insufficient_scope");
    const background = await runWithAccess({ scope: "read" }, () => runWithoutAccess(() => tool.run({}, { signal })));
    expect(background.text).not.toContain("insufficient_scope");
  });

  it("filters a session per request, not by who opened it", async () => {
    const handler = createMcpHttpHandler({ ...toolDeps(), runChangeBus: createRunChangeBus() });
    let access: ControlScope = "manage";
    const server = createServer((req, res) => {
      void runWithAccess({ scope: access }, () => runWithOwner(LOCAL_OWNER, () => handler.handle(req, res)));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
    const post = (body: unknown, session?: string) =>
      fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          ...(session ? { "mcp-session-id": session } : {}),
        },
        body: JSON.stringify(body),
      });
    try {
      const opened = await post({
        jsonrpc: "2.0",
        id: 0,
        method: "initialize",
        params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "0" } },
      });
      const session = opened.headers.get("mcp-session-id")!;
      await opened.text();
      await post({ jsonrpc: "2.0", method: "notifications/initialized" }, session);
      const names = async () => {
        const text = await (await post({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, session)).text();
        const data = text.split("\n").find((line) => line.startsWith("data: "))!;
        return (JSON.parse(data.slice(6)) as { result: { tools: Array<{ name: string }> } }).result.tools.map((t) => t.name);
      };
      expect(await names()).toContain("start_run");
      access = "read";
      const read = await names();
      expect(read).toContain("get_run");
      expect(read).not.toContain("start_run");
    } finally {
      await handler.close();
      await closeServer(server);
    }
  });

  it.each(SCOPES)("lists to %s only the tools it may call", async (scope) => {
    const listed = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { actor: scope });
    const expected = Object.keys(MCP_TOOL_SCOPES).filter((name) => scopeAllows(scope, MCP_TOOL_SCOPES[name]!));
    expect(listed.result.tools.map((t: { name: string }) => t.name).sort()).toEqual(expected.sort());
  });

  it("keeps the read token off /mcp, as before", async () => {
    const answer = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }, { token: READ, actor: "manage" });
    expect(answer).toMatchObject({ error: "insufficient_scope", required_scope: "drive" });
  });

  it("lets a read actor list and open work, and refuses starting, answering and connections", async () => {
    const callTool = async (name: string, args: object) => {
      const answer = await rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, { actor: "read" });
      return answer.result.content[0].text as string;
    };
    expect(await callTool("list_waiting", {})).not.toContain("insufficient_scope");
    expect(await callTool("get_run", { runId: "nope" })).not.toContain("insufficient_scope");
    expect(await callTool("start_run", { pipeline: "p.pipeline.yaml", task_path: "t.task.yaml" })).toContain('"drive"');
    expect(await callTool("cancel_run", { runId: "nope", reason: "test" })).toContain("insufficient_scope");
    expect(await callTool("answer_gate", { runId: "nope", stageId: "s", text: "yes" })).toMatch(/insufficient_scope|Invalid arguments/);
    expect(await callTool("get_connection", {})).toContain('"manage"');
    expect(await callTool("validate", { kind: "connection_recipient", id: "c", to: "x" })).toContain('"manage"');
  });
});

describe("actors", () => {
  it("narrows only, and refuses an actor it cannot read", async () => {
    const answer = (actor: unknown) => resolveOwnerAndActor(() => ({ owner: LOCAL_OWNER, actor }) as never, { surface: "rest", callerId: null });
    expect(await answer({ id: "p", scope: "admin" })).toBeUndefined();
    expect(await answer({ scope: "read" })).toBeUndefined();
    expect(await answer(undefined)).toEqual({ owner: LOCAL_OWNER });
  });

  it("names the actor in the audit record", () => {
    const records: Array<Record<string, unknown>> = [];
    const log = { info: (_e: string, _m: string, fields: Record<string, unknown>) => void records.push(fields) } as never;
    const record = { caller_id: "default", surface: "rest", action: "start_run", outcome: "ok" } as const;
    runWithAccess({ scope: "drive", actor: { id: "person-1", scope: "drive" } }, () => writeAudit(log, record));
    writeAudit(log, record);
    expect(records[0]).toMatchObject({ actor_id: "person-1" });
    expect(records[1]).not.toHaveProperty("actor_id");
    expect(requestAccess()).toEqual({ scope: "manage" });
  });

  it("needs manage for the catalog files that configure the Host", async () => {
    const { roots, wireRoot } = await runWithOwner(LOCAL_OWNER, () =>
      resolveCatalogStartInput({ store: createRunStore({ rootDir: storeRoot }), bootCwd: repo.root }, undefined),
    );
    await mkdir(wireRoot.path, { recursive: true });
    await writeFile(path.join(wireRoot.path, "connections.yaml"), "connections: {}\n");
    const input = { roots, projectRoot: wireRoot.path, fieldName: "path" };
    await runWithAccess({ scope: "drive" }, async () => {
      expect(await readCatalogFile({ ...input, inputPath: "connections.yaml" })).toMatchObject({ code: "insufficient_scope" });
      for (const inputPath of ["connections.yaml", "Connections.yaml", "a2a.yaml"]) {
        expect(await writeCatalogFile({ ...input, inputPath, content: "x: 1\n", create: true })).toMatchObject({ code: "insufficient_scope" });
      }
    });
    expect(await readCatalogFile({ ...input, inputPath: "connections.yaml" })).toMatchObject({ ok: true });
  });
});

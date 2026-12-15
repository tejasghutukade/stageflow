import { sqliteArtifactStore, sqlitePublishStores } from "../src/runstore/sqlite/artifactStore.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { presentInline } from "../src/genui/present.js";
import { agentSessionIsEval } from "../src/artifacts/sessionPublish.js";
import { LIBRARY_NAME, LIBRARY_VERSION } from "../src/artifacts/library/index.js";
import { catalogRootsForArtifacts } from "../src/artifacts/projectScope.js";
import { listArtifacts } from "../src/artifacts/query.js";
import {
  createSessionArtifactScope,
  expireDueSessionArtifacts,
  promoteSessionArtifact,
  purgeSessionArtifacts,
  SESSION_ARTIFACT_TTL_MS,
  type SessionArtifactScope,
} from "../src/artifacts/sessionScope.js";
import { artifactStorageKey } from "../src/artifacts/keys.js";
import { agentProjectKey } from "../src/agents/store.js";
import type { McpToolDeps } from "../src/mcp/deps.js";
import { consoleUrl } from "../src/mcp/writeTarget.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { createRunStore, sqliteConnectionFromStore } from "../src/runstore/createStore.js";

const cleanups: Array<() => Promise<void>> = [];
const previousHome = process.env.STAGEFLOW_HOME;
let sessions: SessionArtifactScope;

beforeEach(() => {
  sessions = createSessionArtifactScope();
});

afterEach(async () => {
  resetGlobalStageflowHomeForTests();
  if (previousHome === undefined) delete process.env.STAGEFLOW_HOME;
  else process.env.STAGEFLOW_HOME = previousHome;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openStore() {
  const home = await mkdtemp(path.join(tmpdir(), "sf-session-art-"));
  const projectDir = await mkdtemp(path.join(tmpdir(), "sf-session-proj-"));
  process.env.STAGEFLOW_HOME = home;
  resetGlobalStageflowHomeForTests();
  const store = createRunStore({ rootDir: home });
  const project = await store.ensureProject(LOCAL_OWNER, projectDir);
  cleanups.push(async () => {
    await store.close().catch(() => undefined);
    await rm(home, { recursive: true, force: true });
    await rm(projectDir, { recursive: true, force: true });
  });
  const db = sqliteConnectionFromStore(store)!;
  db.prepare(
    `INSERT INTO agent_definitions (project_key, agent_id, current_revision, archived, created_at, updated_at)
     VALUES (?, 'helper', 1, 0, '2026-11-25T00:00:00.000Z', '2026-11-25T00:00:00.000Z')`,
  ).run(agentProjectKey(project));
  const roots = await catalogRootsForArtifacts(store, LOCAL_OWNER);
  return { db, roots, project };
}

function manifest(program: string) {
  return {
    format: "openui-lang",
    library: { name: LIBRARY_NAME, version: LIBRARY_VERSION },
    bindings: [],
    kind: "live.declarative",
    program,
  };
}

describe("session artifacts", () => {
  it("saves an inline program, hides it from the default list, and promotes it", async () => {
    const { db, roots, project } = await openStore();
    const nowMs = Date.parse("2026-11-25T00:00:00.000Z");
    const shown = await presentInline({
      ownerScope: LOCAL_OWNER,
      stores: sqlitePublishStores(db),
      roots,
      projectRoot: project,
      program: 'root = TextContent("card")',
      manifest: manifest('root = TextContent("card")'),
      sessionId: "sess-1",
      ownerScope: LOCAL_OWNER, owner: { kind: "agent", agent: "helper" },
      presentedInMessage: 1,
      nowMs,
      allowedKinds: ["live.declarative"],
      sessionArtifacts: sessions,
      consoleUrl: (hashPath: string) => consoleUrl({ cwd: project } as McpToolDeps, hashPath),
      title: "Card",
    });
    expect(shown.ok).toBe(true);
    if (!shown.ok) return;
    expect(shown.envelope.ui.key.startsWith("agent:helper/")).toBe(true);
    const hidden = (await listArtifacts(sqliteArtifactStore(db), LOCAL_OWNER, { limit: 20 }, roots));
    expect(hidden.artifacts.map((row) => row.key)).not.toContain(shown.envelope.ui.key);
    const sessionList = (await listArtifacts(sqliteArtifactStore(db), LOCAL_OWNER, { limit: 20, scope: "session" }, roots));
    expect(sessionList.artifacts.map((row) => row.key)).toEqual([shown.envelope.ui.key]);
    expect(sessionList.artifacts[0]?.scope).toBe("session");
    expect(Date.parse(sessionList.artifacts[0]!.expires_at!)).toBe(nowMs + SESSION_ARTIFACT_TTL_MS);

    const record = sessionList.artifacts[0]!;
    (await promoteSessionArtifact(sqliteArtifactStore(db), LOCAL_OWNER, artifactStorageKey(record.project.id, `agent:${record.owner.kind === "agent" ? record.owner.agent : ""}`, record.id)));
    const after = (await listArtifacts(sqliteArtifactStore(db), LOCAL_OWNER, { limit: 20 }, roots));
    expect(after.artifacts.map((row) => row.key)).toContain(shown.envelope.ui.key);
    expect(after.artifacts[0]?.scope).toBe("project");
    expect(after.artifacts[0]?.expires_at).toBeNull();
  });

  it("titles an untitled markdown artifact from its first heading", async () => {
    const { db, roots, project } = await openStore();
    const program = "# Visitor checklist\n\n- one\n- two";
    const shown = await presentInline({
      ownerScope: LOCAL_OWNER,
      stores: sqlitePublishStores(db),
      roots,
      projectRoot: project,
      program,
      manifest: { kind: "static.markdown" },
      sessionId: "sess-1",
      ownerScope: LOCAL_OWNER, owner: { kind: "agent", agent: "helper" },
      presentedInMessage: 1,
      allowedKinds: ["static.markdown"],
      sessionArtifacts: sessions,
      consoleUrl: (hashPath: string) => consoleUrl({ cwd: project } as McpToolDeps, hashPath),
    });
    expect(shown.ok).toBe(true);
    if (!shown.ok) return;
    expect(shown.envelope.ui.title).toBe("Visitor checklist");
  });

  it("tells the agent which kinds it may use when manifest.kind is missing", async () => {
    const { db, roots, project } = await openStore();
    const shown = await presentInline({
      ownerScope: LOCAL_OWNER,
      stores: sqlitePublishStores(db),
      roots,
      projectRoot: project,
      program: "# Plan",
      manifest: {},
      sessionId: "sess-1",
      ownerScope: LOCAL_OWNER, owner: { kind: "agent", agent: "helper" },
      presentedInMessage: 1,
      allowedKinds: ["static.markdown", "live.html"],
      sessionArtifacts: sessions,
      consoleUrl: (hashPath: string) => consoleUrl({ cwd: project } as McpToolDeps, hashPath),
    });
    expect(shown).toMatchObject({ ok: false, code: "artifact.invalid_shape" });
    if (shown.ok) return;
    expect(shown.message).toContain("static.markdown, live.html");
  });

  it("returns the validation error and does not store an invalid program", async () => {
    const { db, roots, project } = await openStore();
    const shown = await presentInline({
      ownerScope: LOCAL_OWNER,
      stores: sqlitePublishStores(db),
      roots,
      projectRoot: project,
      program: 'root = NotAThing("x")',
      manifest: manifest('root = NotAThing("x")'),
      sessionId: "sess-1",
      ownerScope: LOCAL_OWNER, owner: { kind: "agent", agent: "helper" },
      presentedInMessage: 1,
      allowedKinds: ["live.declarative"],
      sessionArtifacts: sessions,
      consoleUrl: (hashPath: string) => consoleUrl({ cwd: project } as McpToolDeps, hashPath),
    });
    expect(shown.ok).toBe(false);
    if (shown.ok) return;
    expect(shown.code).toBe("artifact.program_invalid");
    expect(shown.message.length).toBeGreaterThan(0);
    expect((await listArtifacts(sqliteArtifactStore(db), LOCAL_OWNER, { limit: 20, scope: "session" }, roots)).artifacts).toEqual([]);
  });

  it("omits eval-session artifacts from every list and purges them with the session", async () => {
    const { db, roots, project } = await openStore();
    db.prepare(
      `INSERT INTO agent_sessions (
         session_id, project_key, agent_id, revision, backend, status, source, created_at, updated_at
       ) VALUES ('eval-1', 'p', 'helper', 1, 'pi', 'closed', 'eval', '2026-11-25T00:00:00.000Z', '2026-11-25T00:00:00.000Z')`,
    ).run();
    const shown = await presentInline({
      ownerScope: LOCAL_OWNER,
      stores: sqlitePublishStores(db),
      roots,
      projectRoot: project,
      program: 'root = TextContent("card")',
      manifest: manifest('root = TextContent("card")'),
      sessionId: "eval-1",
      ownerScope: LOCAL_OWNER, owner: { kind: "agent", agent: "helper" },
      hidden: await agentSessionIsEval(sqlitePublishStores(db).agents, LOCAL_OWNER, "eval-1"),
      presentedInMessage: 1,
      allowedKinds: ["live.declarative"],
      sessionArtifacts: sessions,
      consoleUrl: (hashPath: string) => consoleUrl({ cwd: project } as McpToolDeps, hashPath),
    });
    expect(shown.ok).toBe(true);
    expect(await agentSessionIsEval(sqlitePublishStores(db).agents, LOCAL_OWNER, "eval-1")).toBe(true);
    expect(await agentSessionIsEval(sqlitePublishStores(db).agents, LOCAL_OWNER, "sess-1")).toBe(false);
    expect((await listArtifacts(sqliteArtifactStore(db), LOCAL_OWNER, { limit: 20 }, roots)).artifacts).toEqual([]);
    expect((await listArtifacts(sqliteArtifactStore(db), LOCAL_OWNER, { limit: 20, scope: "session" }, roots)).artifacts).toEqual([]);
    const removed = await purgeSessionArtifacts(sqliteArtifactStore(db), LOCAL_OWNER, ["eval-1"]);
    expect(removed).toBe(1);
    const left = db.prepare(`SELECT COUNT(*) AS n FROM artifacts WHERE source_session_id = 'eval-1'`).get() as { n: number };
    expect(left.n).toBe(0);
  });

  it("expires a session artifact when its expiry has passed", async () => {
    const { db, roots, project } = await openStore();
    const shown = await presentInline({
      ownerScope: LOCAL_OWNER,
      stores: sqlitePublishStores(db),
      roots,
      projectRoot: project,
      program: 'root = TextContent("card")',
      manifest: manifest('root = TextContent("card")'),
      sessionId: "sess-2",
      ownerScope: LOCAL_OWNER, owner: { kind: "agent", agent: "helper" },
      presentedInMessage: 1,
      nowMs: Date.parse("2026-01-01T00:00:00.000Z"),
      allowedKinds: ["live.declarative"],
      sessionArtifacts: sessions,
      consoleUrl: (hashPath: string) => consoleUrl({ cwd: project } as McpToolDeps, hashPath),
    });
    expect(shown.ok).toBe(true);
    expect((await expireDueSessionArtifacts(sqliteArtifactStore(db), LOCAL_OWNER, "2026-11-25T00:00:00.000Z"))).toBe(1);
    const page = (await listArtifacts(sqliteArtifactStore(db), LOCAL_OWNER, { limit: 20, scope: "session" }, roots));
    expect(page.artifacts[0]?.status).toBe("expired");
    expect(page.artifacts[0]?.expired_reason).toBe("session_expired");
  });
});

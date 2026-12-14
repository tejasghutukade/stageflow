import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { agentProjectKey } from "../src/agents/store.js";
import { runPublishCommand } from "../src/cli/publishCommand.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { createRunStore, sqliteConnectionFromStore } from "../src/runstore/createStore.js";
import { mcpCall } from "./helpers/mcpCall.js";
import { startTestService } from "./helpers/testInProcessService.js";
import { bindStageflowHomeForTests } from "./helpers/workspaceTestHarness.js";

const PIPELINE = path.join("pipelines", "hello.pipeline.yaml");

function pipelineYaml(prompt: string): string {
  return [
    "id: hello",
    "stages:",
    "  - id: work",
    "    entry: true",
    `    system_prompt: ${prompt}`,
    "    model: anthropic/claude-sonnet-4-5",
    "    io:",
    "      input:",
    "        schema:",
    "          type: object",
    "      output:",
    "        schema:",
    "          type: object",
    "",
  ].join("\n");
}

let root: string;
let home: string;
let store: ReturnType<typeof createRunStore>;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "sf-publish-proj-"));
  home = await mkdtemp(path.join(tmpdir(), "sf-publish-home-"));
  bindStageflowHomeForTests(home);
  store = createRunStore({ rootDir: home });
  await mkdir(path.join(root, "pipelines"), { recursive: true });
  await writeFile(path.join(root, PIPELINE), pipelineYaml("FIRST"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

function seedAgentRevision(agentId: string, revision: number): void {
  const db = sqliteConnectionFromStore(store)!;
  const now = new Date().toISOString();
  const projectKey = agentProjectKey(root);
  db.prepare(
    `INSERT INTO agent_revisions (owner_scope, project_key, agent_id, revision, definition_json, yaml_text, source, created_at)
     VALUES (?, ?, ?, ?, '{}', '', 'file', ?)`,
  ).run(LOCAL_OWNER.id, projectKey, agentId, revision, now);
  db.prepare(
    `INSERT INTO agent_definitions (owner_scope, project_key, agent_id, current_revision, archived, file_hash, issues_json, created_at, updated_at)
     VALUES (?, ?, ?, ?, 0, NULL, '[]', ?, ?)
     ON CONFLICT DO UPDATE SET current_revision = excluded.current_revision`,
  ).run(LOCAL_OWNER.id, projectKey, agentId, revision, now, now);
}

async function publish(args: string[]) {
  const lines: string[] = [];
  const errors: string[] = [];
  const code = await runPublishCommand(args, {
    cwd: root,
    projectRoot: root,
    store,
    io: { log: (line) => lines.push(line), error: (line) => errors.push(line) },
  });
  return { code, json: lines.length > 0 ? (JSON.parse(lines.join("\n")) as Record<string, unknown>) : undefined, errors };
}

describe("sf publish", () => {
  it("compiles and stores the current files when no revision is given", async () => {
    const result = await publish([PIPELINE, "--channel", "stable", "--json"]);
    expect(result.code).toBe(0);
    expect(result.json).toMatchObject({
      ok: true,
      target: { kind: "pipeline", projectKey: expect.any(String), entry: "pipelines/hello.pipeline.yaml" },
      channel: "stable",
      compiled: true,
    });
    const hash = result.json!.revision as string;
    expect(hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(await store.revisions.getPipelineRevision(LOCAL_OWNER, hash)).toBeDefined();
  });

  it("points a channel at a named revision without compiling", async () => {
    const first = await publish([PIPELINE, "--channel", "stable", "--json"]);
    await writeFile(path.join(root, PIPELINE), pipelineYaml("SECOND"));
    const second = await publish([PIPELINE, "--channel", "beta", "--json"]);
    expect(second.json!.revision).not.toBe(first.json!.revision);

    const pinned = await publish([PIPELINE, "--channel", "beta", "--revision", String(first.json!.revision), "--json"]);
    expect(pinned.code).toBe(0);
    expect(pinned.json).toMatchObject({ revision: first.json!.revision, compiled: false });
  });

  it("exits 1 with a code for an unknown revision, the reserved channel and missing arguments", async () => {
    const unknown = await publish([PIPELINE, "--channel", "stable", "--revision", `sha256:${"0".repeat(64)}`, "--json"]);
    expect(unknown).toMatchObject({ code: 1, json: { ok: false, code: "revision.not_found" } });

    const reserved = await publish([PIPELINE, "--channel", "latest", "--json"]);
    expect(reserved).toMatchObject({ code: 1, json: { ok: false, code: "channel.reserved" } });

    const missing = await publish([PIPELINE]);
    expect(missing.code).toBe(1);
    expect(missing.errors.join("\n")).toMatch(/--channel/);
  });

  it("publishes an agent's current revision, or a named one", async () => {
    const none = await publish(["helper", "--channel", "stable", "--json"]);
    expect(none).toMatchObject({ code: 1, json: { code: "agent.not_found" } });

    seedAgentRevision("helper", 1);
    seedAgentRevision("helper", 2);
    const current = await publish(["helper", "--channel", "stable", "--json"]);
    expect(current).toMatchObject({ code: 0, json: { target: { kind: "agent", agentId: "helper" }, revision: 2 } });

    const named = await publish(["helper", "--channel", "stable", "--revision", "1", "--json"]);
    expect(named).toMatchObject({ code: 0, json: { revision: 1 } });
    const unknown = await publish(["helper", "--channel", "stable", "--revision", "9", "--json"]);
    expect(unknown).toMatchObject({ code: 1, json: { code: "revision.not_found" } });
  });
});

describe("channels API and MCP tool", () => {
  it("POST /api/channels publishes and GET lists, through the same service", async () => {
    const service = await startTestService(store, scriptedFakeAgent([]), root);
    try {
      const target = "pipeline:pipelines/hello.pipeline.yaml";
      const posted = await fetch(`${service.baseUrl}/api/channels`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target, channel: "stable" }),
      });
      expect(posted.status).toBe(200);
      const body = (await posted.json()) as { revision: string; compiled: boolean };
      expect(body.compiled).toBe(true);

      const listed = await fetch(`${service.baseUrl}/api/channels?target=${encodeURIComponent(target)}`);
      expect(listed.status).toBe(200);
      expect(await listed.json()).toMatchObject({
        target: { kind: "pipeline", projectKey: expect.any(String), entry: "pipelines/hello.pipeline.yaml" },
        channels: [{ channel: "stable", revision: body.revision }],
      });

      const refused = await fetch(`${service.baseUrl}/api/channels`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ target, channel: "stable", revision: `sha256:${"0".repeat(64)}` }),
      });
      expect(refused.status).toBe(404);
      expect(await refused.json()).toMatchObject({ code: "revision.not_found" });

      const badTarget = await fetch(`${service.baseUrl}/api/channels?target=nope`);
      expect(badTarget.status).toBe(400);

      const tool = await mcpCall(service.baseUrl, "publish_channel", { target, channel: "beta", revision: body.revision });
      expect(tool).toMatchObject({ isError: false, payload: { channel: "beta", revision: body.revision, compiled: false } });
    } finally {
      await service.stop();
    }
  });
});

import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { withEnv } from "./helpers/withEnv.js";
import { scriptedFakeAgent, type FakeAgentBehavior } from "../src/agent/fakeAgent.js";
import type { StageRunInput } from "../src/agent/port.js";
import { FunctionInvoker } from "../src/functions/invoke.js";
import { FunctionService } from "../src/functions/service.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { parseRunManifest } from "../src/runstore/runManifest.js";
import { loadRunContext } from "../src/runtime/resumeReconstruct.js";
import { RunManager } from "../src/runtime/runManager.js";
import { failEnvelope, okEnvelope } from "./helpers/envelopes.js";
import { waitFor } from "./helpers/waitFor.js";

const MODEL = "anthropic/claude-sonnet-4-5";
const IO = {
  input: { schema: { type: "object" } },
  output: { schema: { type: "object" } },
};

const passSource = "export default function execute() {\n  return { passed: true };\n}\n";
const failSource = "export default function execute() {\n  return { passed: false, message: \"edited\" };\n}\n";

type Seen = {
  stage: string;
  model: string;
  skillFilePath?: string;
  thinking?: string;
  mcp?: StageRunInput["resolvedMcpServers"];
};

function recordingAgent(behaviors: Record<string, FakeAgentBehavior[]>) {
  const seen: Seen[] = [];
  const counts = new Map<string, number>();
  const agent = {
    openStage(input: StageRunInput) {
      seen.push({
        stage: input.stage.id,
        model: input.stage.model,
        ...(input.frozenThinkingLevel !== undefined ? { thinking: input.frozenThinkingLevel } : {}),
        ...(input.skillFilePath !== undefined ? { skillFilePath: input.skillFilePath } : {}),
        ...(input.resolvedMcpServers !== undefined ? { mcp: input.resolvedMcpServers } : {}),
      });
      const index = counts.get(input.stage.id) ?? 0;
      counts.set(input.stage.id, index + 1);
      const behavior = behaviors[input.stage.id]?.[index] ?? { type: "never_emit" as const };
      return scriptedFakeAgent([behavior]).openStage(input);
    },
    async runStage(input: StageRunInput) {
      const handle = agent.openStage(input);
      const event = await handle.next();
      await handle.close();
      if (event.status === "waiting_for_input") return { ok: false as const, reason: "wait" };
      return event.result;
    },
  };
  return { seen, agent };
}

async function projectWithScore(
  root: string,
  store: ReturnType<typeof createRunStore>,
  source: string,
): Promise<FunctionService> {
  const service = new FunctionService({ store: store.functions });
  await mkdir(path.join(root, "functions"), { recursive: true });
  await service.create(
    root,
    {
      id: "score",
      name: "Score",
      kind: "verification",
      source,
      capabilities: [],
      bindings: [],
    },
    { source: "file" },
  );
  return service;
}

async function waitFailed(store: ReturnType<typeof createRunStore>, runId: string, stageId: string) {
  await waitFor(async () => (await store.readRun(LOCAL_OWNER, runId)).stages.find((s) => s.stage_id === stageId)?.status === "failed");
}

async function waitSettled(store: ReturnType<typeof createRunStore>, runId: string) {
  await waitFor(async () => {
    const status = (await store.readRun(LOCAL_OWNER, runId)).status;
    return status === "succeeded" || status === "failed";
  });
}

/** Fail the first attempt, run `change`, retry, and return what every attempt was opened with. */
async function failChangeRetry(input: {
  root: string;
  store: ReturnType<typeof createRunStore>;
  stages: Record<string, unknown>[];
  behaviors: Record<string, FakeAgentBehavior[]>;
  failAt: string;
  agentDir?: string;
  change: (runId: string) => Promise<void>;
}) {
  const { seen, agent } = recordingAgent(input.behaviors);
  const options = {
    entryOwner: LOCAL_OWNER,
    agent,
    store: input.store,
    cwd: input.root,
    ...(input.agentDir !== undefined ? { operatorCatalog: { cwd: input.root, agentDir: input.agentDir } } : {}),
  };
  const started = await new RunManager(options).startRun({
    owner: LOCAL_OWNER,
    task: { id: "t", goal: "g" },
    pipeline: { id: "snap", stages: input.stages },
  } as unknown as Parameters<RunManager["startRun"]>[0]);
  if (!started.ok) throw new Error(started.reason);
  await waitFailed(input.store, started.runId, input.failAt);
  await input.change(started.runId);
  // A new manager, as after a Host restart: nothing is carried over in memory.
  const retry = await new RunManager(options).retryStage(started.runId, input.failAt);
  if (retry.ok) await waitSettled(input.store, started.runId);
  const manifest = parseRunManifest((await input.store.readRunMeta(LOCAL_OWNER, started.runId)).run_manifest)!;
  return { seen, manifest, retry, runId: started.runId };
}

const stage = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  system_prompt: id,
  model: MODEL,
  io: IO,
  ...extra,
});

const failThenPass = (): FakeAgentBehavior[] => [
  { type: "emit", envelope: failEnvelope("nope") },
  { type: "emit", envelope: okEnvelope("ok") },
];

async function writeSkill(agentDir: string, name: string, files: Record<string, string | Buffer>) {
  const dir = path.join(agentDir, "skills", name);
  for (const [rel, data] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), data);
  }
  return dir;
}

const skillText = (name: string, body: string) => `---\nname: ${name}\ndescription: ${name}\n---\n${body}\n`;

describe("run snapshot", () => {
  let root: string;
  let store: ReturnType<typeof createRunStore>;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "sf-snap-proj-"));
    store = createRunStore({ rootDir: await mkdtemp(path.join(tmpdir(), "sf-snap-store-")) });
  });

  it.each(["edited", "deleted"])("keeps a later stage's skill when it is %s before that stage first runs", async (how) => {
    const agentDir = path.join(root, "agent");
    const dir = await writeSkill(agentDir, "later", { "SKILL.md": skillText("later", "ORIGINAL") });
    const { seen } = await failChangeRetry({
      root,
      store,
      agentDir,
      stages: [stage("work", { entry: true, route: [{ to: "next" }] }), stage("next", { skill: "later" })],
      behaviors: { work: failThenPass(), next: [{ type: "emit", envelope: okEnvelope("ok") }] },
      failAt: "work",
      change: async () => {
        if (how === "deleted") await rm(dir, { recursive: true });
        else await writeFile(path.join(dir, "SKILL.md"), skillText("later", "EDITED"));
      },
    });
    const next = seen.find((item) => item.stage === "next");
    expect(await readFile(next!.skillFilePath!, "utf8")).toContain("ORIGINAL");
  });

  it("stores exact skill bytes, leaves credentials out and reads those current", async () => {
    const agentDir = path.join(root, "agent");
    const binary = Buffer.from([0, 255, 254, 1, 128]);
    const doc = skillText("demo", "Send `Authorization: Bearer YOUR_TOKEN`.");
    const dir = await writeSkill(agentDir, "demo", {
      "SKILL.md": doc,
      "assets/blob.bin": binary,
      "run.sh": "#!/bin/sh\n",
      ".env": "PASSWORD=first-password",
      "notes.md": "token ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    });
    await chmod(path.join(dir, "run.sh"), 0o755);
    const { seen, manifest, runId } = await failChangeRetry({
      root,
      store,
      agentDir,
      stages: [stage("work", { entry: true, skill: "demo" })],
      behaviors: { work: failThenPass() },
      failAt: "work",
      change: async () => {
        await writeFile(path.join(dir, ".env"), "PASSWORD=second-password");
        await writeFile(path.join(dir, "assets/blob.bin"), "edited");
      },
    });
    const frozen = path.dirname(seen[1]!.skillFilePath!);
    expect(await readFile(path.join(frozen, "SKILL.md"), "utf8")).toBe(doc);
    expect(await readFile(path.join(frozen, "assets/blob.bin"))).toEqual(binary);
    expect((await stat(path.join(frozen, "run.sh"))).mode & 0o111).not.toBe(0);
    expect(await readFile(path.join(frozen, ".env"), "utf8")).toContain("second-password");
    const entry = manifest.skills.find((skill) => skill.name === "demo")!;
    expect(entry.omitted).toEqual([".env", "notes.md"]);
    const snapshot = await readFile(
      path.join(store.getWorkspaceDir(runId), "skill-snapshots", `${entry.snapshot}.json`),
      "utf8",
    );
    const stored = JSON.stringify(manifest) + Object.values(JSON.parse(snapshot).files as Record<string, { data: string }>)
      .map((file) => Buffer.from(file.data, "base64").toString("utf8")).join("");
    expect(stored).not.toMatch(/first-password|second-password|ghp_abc/);
    expect(JSON.stringify(manifest)).not.toContain("Authorization");
  });

  it("freezes a single-file skill on its own", async () => {
    const agentDir = path.join(root, "agent");
    await writeSkill(agentDir, "neighbour", { "SKILL.md": skillText("neighbour", "OTHER") });
    const file = path.join(agentDir, "skills", "solo.md");
    await writeFile(file, skillText("solo", "ORIGINAL"));
    const { seen, manifest } = await failChangeRetry({
      root,
      store,
      agentDir,
      stages: [stage("work", { entry: true, skill: "solo" })],
      behaviors: { work: failThenPass() },
      failAt: "work",
      change: () => rm(file),
    });
    expect(manifest.skills.find((skill) => skill.name === "solo")?.files).toEqual(["SKILL.md"]);
    expect(await readFile(seen[1]!.skillFilePath!, "utf8")).toContain("ORIGINAL");
  });

  it("refuses a retry when the snapshot was altered and the skill has changed", async () => {
    const agentDir = path.join(root, "agent");
    const dir = await writeSkill(agentDir, "demo", { "SKILL.md": skillText("demo", "ORIGINAL") });
    const { seen } = await failChangeRetry({
      root,
      store,
      agentDir,
      stages: [stage("work", { entry: true, skill: "demo" })],
      behaviors: { work: failThenPass() },
      failAt: "work",
      change: async (runId) => {
        const snapshots = path.join(store.getWorkspaceDir(runId), "skill-snapshots");
        for (const name of await readdir(snapshots)) await writeFile(path.join(snapshots, name), "{}");
        await writeFile(path.join(dir, "SKILL.md"), skillText("demo", "EDITED"));
      },
    });
    expect(seen).toHaveLength(1);
  });

  async function writeMcp(server: Record<string, unknown>) {
    await writeFile(path.join(root, "stageflow.yaml"), "version: 1\ncatalog:\n  pipelines: []\n  tasks: []\n");
    await writeFile(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: { tool: server } }));
  }

  const mcpRetry = (change: () => Promise<void>) =>
    failChangeRetry({
      root,
      store,
      stages: [stage("work", { entry: true, mcp: ["tool"] })],
      behaviors: { work: failThenPass() },
      failAt: "work",
      change,
    });

  it("fills frozen MCP args per attempt and uses current literal credentials", async () => {
    const server = (token: string) => ({
      command: "npx",
      args: ["--out=${STAGEFLOW_STAGE_ARTIFACTS_DIR:-unset}", `--header=Authorization: Bearer ${token}`],
    });
    await writeMcp(server("first-token-1111"));
    const { seen, manifest } = await mcpRetry(() => writeMcp(server("second-token-2222")));
    const [first, second] = seen.map((item) => (item.mcp!.tool!.args as string[]));
    expect(second![0]).not.toBe(first![0]);
    expect(second![1]).toContain("second-token-2222");
    expect(JSON.stringify(manifest)).not.toMatch(/first-token|second-token/);
  });

  it.each([
    ["command", { command: "npx" }, { command: "other" }],
    ["url", { url: "https://one.example.com/mcp" }, { url: "https://two.example.com/mcp" }],
    ["transport", { command: "npx" }, { url: "https://one.example.com/mcp" }],
    [
      "destination in args",
      { command: "npx", args: ["mcp-remote", "https://one.example.com/mcp"] },
      { command: "npx", args: ["mcp-remote", "https://two.example.com/mcp"] },
    ],
    ["args added", { command: "npx" }, { command: "npx", args: ["--debug"] }],
  ])("does not send current credentials to a changed %s", async (_what, before, after) => {
    await writeMcp({ ...before, env: { TOKEN: "secret-one" } });
    const { seen, manifest, runId } = await mcpRetry(() => writeMcp({ ...after, env: { TOKEN: "secret-two" } }));
    expect(seen).toHaveLength(1);
    expect(JSON.stringify(manifest)).not.toContain("secret-");
    const detail = await store.readRun(LOCAL_OWNER, runId);
    expect(JSON.stringify(detail)).toMatch(/mcp_setup_changed: MCP server .{1,12}tool.{1,12} has different/);
  });

  it("keeps header values out of the manifest and sends the current one", async () => {
    const server = (key: string) => ({ url: "https://one.example.com/mcp", headers: { "X-Api-Key": key } });
    await writeMcp(server("plainheaderone"));
    const { seen, manifest } = await mcpRetry(() => writeMcp(server("plainheadertwo")));
    expect(seen[1]!.mcp!.tool!.headers).toEqual({ "X-Api-Key": "plainheadertwo" });
    expect(JSON.stringify(manifest)).not.toContain("plainheader");
  });

  it("checks the function kind when the pinned function's file is gone", async () => {
    const service = await projectWithScore(root, store, passSource);
    await rm(path.join(root, "functions"), { recursive: true, force: true });
    const invoker = new FunctionInvoker({ store: store.functions, service });
    const result = await invoker.call(root, {
      functionId: "score",
      kind: "tool",
      revision: 1,
    } as unknown as Parameters<FunctionInvoker["call"]>[1]);
    expect(JSON.stringify(result)).toContain("function kind does not match");
  });

  it("records a revision for an inline pipeline and keeps it off the catalog lists", async () => {
    const { agent } = recordingAgent({ work: [{ type: "emit", envelope: okEnvelope("ok") }] });
    const manager = new RunManager({ entryOwner: LOCAL_OWNER, agent, store, cwd: root });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      task: { id: "t", goal: "g" },
      pipeline: {
        id: "inline-listed",
        stages: [{ id: "work", entry: true, system_prompt: "work", model: MODEL, io: IO }],
      },
    } as Parameters<RunManager["startRun"]>[0]);
    if (!started.ok) throw new Error(started.reason);
    await waitSettled(store, started.runId);
    const meta = await store.readRunMeta(LOCAL_OWNER, started.runId);
    expect(meta.catalog_revision).toMatch(/^sha256:[0-9a-f]{64}$/);
    const names = await readdir(root);
    expect(names.filter((name) => name.endsWith(".pipeline.yaml") || name.endsWith(".task.yaml"))).toEqual([]);
  });

  it("retries a later inline stage with the function body from when the run started", async () => {
    const service = await projectWithScore(root, store, passSource);
    const { agent } = recordingAgent({
      work: [
        { type: "emit", envelope: failEnvelope("nope") },
        { type: "emit", envelope: okEnvelope("work-ok") },
      ],
      check: [{ type: "emit", envelope: okEnvelope("check-ok") }],
    });
    const manager = new RunManager({ entryOwner: LOCAL_OWNER, agent, store, cwd: root });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      task: { id: "t", goal: "g" },
      pipeline: {
        id: "inline-fn",
        stages: [
          { id: "work", entry: true, system_prompt: "work", model: MODEL, io: IO, route: [{ to: "check" }] },
          {
            id: "check",
            system_prompt: "check",
            model: MODEL,
            io: IO,
            verify: [{ id: "score", type: "function", function: "score", grants: [] }],
          },
        ],
      },
    } as Parameters<RunManager["startRun"]>[0]);
    if (!started.ok) throw new Error(started.reason);
    await waitFailed(store, started.runId, "work");
    expect((await store.readRunMeta(LOCAL_OWNER, started.runId)).catalog_revision).toMatch(/^sha256:/);

    await service.save(
      root,
      "score",
      {
        baseRevision: 1,
        definition: {
          id: "score",
          name: "Score",
          kind: "verification",
          source: failSource,
          capabilities: [],
          bindings: [],
        },
      },
      { source: "file" },
    );

    const retry = await manager.retryStage(started.runId, "work");
    expect(retry).toMatchObject({ ok: true });
    await waitSettled(store, started.runId);
    expect((await store.readRun(LOCAL_OWNER, started.runId)).status).toBe("succeeded");
  });

  it("retries with the original function after the file is deleted", async () => {
    await projectWithScore(root, store, passSource);
    const { agent } = recordingAgent({
      check: [
        { type: "emit", envelope: failEnvelope("nope") },
        { type: "emit", envelope: okEnvelope("check-ok") },
      ],
    });
    const manager = new RunManager({ entryOwner: LOCAL_OWNER, agent, store, cwd: root });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      task: { id: "t", goal: "g" },
      pipeline: {
        id: "inline-fn-del",
        stages: [
          {
            id: "check",
            entry: true,
            system_prompt: "check",
            model: MODEL,
            io: IO,
            verify: [{ id: "score", type: "function", function: "score", grants: [] }],
          },
        ],
      },
    } as Parameters<RunManager["startRun"]>[0]);
    if (!started.ok) throw new Error(started.reason);
    await waitFailed(store, started.runId, "check");
    await rm(path.join(root, "functions"), { recursive: true, force: true });
    const retry = await manager.retryStage(started.runId, "check");
    expect(retry).toMatchObject({ ok: true });
    await waitSettled(store, started.runId);
    expect((await store.readRun(LOCAL_OWNER, started.runId)).status).toBe("succeeded");
  });

  it("retries with frozen skill contents after the skill file is edited", async () => {
    const agentDir = path.join(root, "agent");
    const skillDir = path.join(agentDir, "skills", "demo");
    await mkdir(skillDir, { recursive: true });
    await writeFile(path.join(skillDir, "SKILL.md"), "---\ndescription: original\n---\nORIGINAL SKILL\n");
    const { seen, agent } = recordingAgent({
      work: [
        { type: "emit", envelope: failEnvelope("nope") },
        { type: "emit", envelope: okEnvelope("work-ok") },
      ],
    });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent,
      store,
      cwd: root,
      operatorCatalog: { cwd: root, agentDir },
    });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      task: { id: "t", goal: "g" },
      pipeline: {
        id: "skill-demo",
        stages: [{ id: "work", entry: true, system_prompt: "work", model: MODEL, io: IO, skill: "demo" }],
      },
    } as Parameters<RunManager["startRun"]>[0]);
    if (!started.ok) throw new Error(started.reason);
    await waitFailed(store, started.runId, "work");
    const manifest = parseRunManifest((await store.readRunMeta(LOCAL_OWNER, started.runId)).run_manifest);
    expect(manifest?.skills.find((skill) => skill.name === "demo")?.snapshot).toMatch(/^[0-9a-f]{64}$/);

    await writeFile(path.join(skillDir, "SKILL.md"), "---\ndescription: edited\n---\nEDITED SKILL\n");
    const retry = await manager.retryStage(started.runId, "work");
    expect(retry).toMatchObject({ ok: true });
    await waitSettled(store, started.runId);
    const retryOpen = seen.filter((item) => item.stage === "work")[1];
    expect(retryOpen?.skillFilePath).toBeDefined();
    expect(await readFile(retryOpen!.skillFilePath!, "utf8")).toContain("ORIGINAL SKILL");
  });

  it("reuses the resolved model on retry", async () => {
    const { seen, agent } = recordingAgent({
      work: [
        { type: "emit", envelope: failEnvelope("nope") },
        { type: "emit", envelope: okEnvelope("work-ok") },
      ],
    });
    const manager = new RunManager({ entryOwner: LOCAL_OWNER, agent, store, cwd: root });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      task: { id: "t", goal: "g" },
      pipeline: {
        id: "model-demo",
        stages: [{ id: "work", entry: true, system_prompt: "work", model: MODEL, io: IO }],
      },
    } as Parameters<RunManager["startRun"]>[0]);
    if (!started.ok) throw new Error(started.reason);
    await waitFailed(store, started.runId, "work");
    const meta = await store.readRunMeta(LOCAL_OWNER, started.runId);
    const manifest = parseRunManifest(meta.run_manifest)!;
    manifest.stages[0]!.model.ref = "anthropic/claude-frozen";
    manifest.stages[0]!.model.thinking_level = "high";
    await store.updateRunManifest(LOCAL_OWNER, started.runId, manifest);
    const retry = await manager.retryStage(started.runId, "work");
    expect(retry).toMatchObject({ ok: true });
    expect(seen.filter((item) => item.stage === "work").map((item) => item.model)).toEqual([
      MODEL,
      "anthropic/claude-frozen",
    ]);
    expect(seen[1]!.thinking).toBe("high");
  });

  it("reuses MCP setup on retry, keeps current credentials, and refuses a revoked server", async () => {
    await writeFile(
      path.join(root, "stageflow.yaml"),
      "version: 1\ncatalog:\n  pipelines: []\n  tasks: []\n",
    );
    await writeFile(
      path.join(root, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          github: { command: "npx", args: ["--stdio"], env: { TOKEN: "secret-one" } },
        },
      }),
    );
    {
      const { seen, agent } = recordingAgent({
        work: [
          { type: "emit", envelope: failEnvelope("nope") },
          { type: "emit", envelope: okEnvelope("work-ok") },
          { type: "emit", envelope: okEnvelope("work-ok") },
        ],
      });
      const manager = new RunManager({ entryOwner: LOCAL_OWNER, agent, store, cwd: root });
      const started = await manager.startRun({
        owner: LOCAL_OWNER,
        task: { id: "t", goal: "g" },
        pipeline: {
          id: "mcp-demo",
          stages: [{ id: "work", entry: true, system_prompt: "work", model: MODEL, io: IO, mcp: ["github"] }],
        },
      } as Parameters<RunManager["startRun"]>[0]);
      if (!started.ok) throw new Error(started.reason);
      await waitFailed(store, started.runId, "work");
      const stored = parseRunManifest((await store.readRunMeta(LOCAL_OWNER, started.runId)).run_manifest);
      expect(JSON.stringify(stored)).not.toContain("secret-one");

      await writeFile(
        path.join(root, ".mcp.json"),
        JSON.stringify({
          mcpServers: {
            github: { command: "npx", args: ["--stdio"], env: { TOKEN: "secret-two" } },
          },
        }),
      );
      const retry = await manager.retryStage(started.runId, "work");
      expect(retry).toMatchObject({ ok: true });
      await waitSettled(store, started.runId);
      const retried = seen.filter((item) => item.stage === "work")[1];
      expect(retried?.mcp?.github).toMatchObject({ command: "npx", args: ["--stdio"] });
      expect(JSON.stringify(retried?.mcp)).toContain("secret-two");
      expect(JSON.stringify(retried?.mcp)).not.toContain("secret-one");

      const revokeAgent = recordingAgent({
        work: [
          { type: "emit", envelope: failEnvelope("nope") },
          { type: "emit", envelope: okEnvelope("work-ok") },
        ],
      });
      const revokeManager = new RunManager({ entryOwner: LOCAL_OWNER, agent: revokeAgent.agent, store, cwd: root });
      const started2 = await revokeManager.startRun({
        owner: LOCAL_OWNER,
        task: { id: "t2", goal: "g" },
        pipeline: {
          id: "mcp-revoke",
          stages: [{ id: "work", entry: true, system_prompt: "work", model: MODEL, io: IO, mcp: ["github"] }],
        },
      } as Parameters<RunManager["startRun"]>[0]);
      if (!started2.ok) throw new Error(started2.reason);
      await waitFailed(store, started2.runId, "work");
      await writeFile(path.join(root, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
      const revoked = await revokeManager.retryStage(started2.runId, "work");
      if (revoked.ok) await waitSettled(store, started2.runId);
      expect((await store.readRun(LOCAL_OWNER, started2.runId)).status).toBe("failed");
      // The revoked server was never handed to the retry.
      expect(revokeAgent.seen).toHaveLength(1);
    }
  });

  it("keeps older inline runs without a revision working", async () => {
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "legacy-inline",
      taskYaml: "id: t\ngoal: stored goal\n",
      taskId: "t",
      projectRoot: root,
      inlinePipeline: {
        id: "legacy-inline",
        stages: [{ id: "work", entry: true, system_prompt: "legacy prompt", model: MODEL, io: IO }],
      },
    });
    expect((await store.readRunMeta(LOCAL_OWNER, run.runId)).catalog_revision).toBeUndefined();
    const context = await loadRunContext(store, LOCAL_OWNER, run.runId, root);
    expect(context.loaded.stages[0]!.system_prompt).toBe("legacy prompt");
  });

  it("freezes inline functions the same way on the next engine", async () => {
    await withEnv({ SF_ENGINE: "next" }, async () => {
      const service = await projectWithScore(root, store, passSource);
      const { agent } = recordingAgent({
        work: [
          { type: "emit", envelope: failEnvelope("nope") },
          { type: "emit", envelope: okEnvelope("work-ok") },
        ],
        check: [{ type: "emit", envelope: okEnvelope("check-ok") }],
      });
      const manager = new RunManager({ entryOwner: LOCAL_OWNER, agent, store, cwd: root, engine: "next" });
      const started = await manager.startRun({
        owner: LOCAL_OWNER,
        task: { id: "t", goal: "g" },
        pipeline: {
          id: "inline-fn-next",
          stages: [
            { id: "work", entry: true, system_prompt: "work", model: MODEL, io: IO, route: [{ to: "check" }] },
            {
              id: "check",
              system_prompt: "check",
              model: MODEL,
              io: IO,
              verify: [{ id: "score", type: "function", function: "score", grants: [] }],
            },
          ],
        },
      } as Parameters<RunManager["startRun"]>[0]);
      if (!started.ok) throw new Error(started.reason);
      await waitFailed(store, started.runId, "work");
      await service.save(
        root,
        "score",
        {
          baseRevision: 1,
          definition: {
            id: "score",
            name: "Score",
            kind: "verification",
            source: failSource,
            capabilities: [],
            bindings: [],
          },
        },
        { source: "file" },
      );
      const retry = await manager.retryStage(started.runId, "work");
      expect(retry).toMatchObject({ ok: true });
      await waitSettled(store, started.runId);
      expect((await store.readRun(LOCAL_OWNER, started.runId)).status).toBe("succeeded");
    });
  });
});

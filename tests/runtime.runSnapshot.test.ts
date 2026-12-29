import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, expect } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { withEnv } from "./helpers/withEnv.js";
import { scriptedFakeAgent, type FakeAgentBehavior } from "../src/agent/fakeAgent.js";
import type { StageRunInput } from "../src/agent/port.js";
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

describe("run snapshot", () => {
  let root: string;
  let store: ReturnType<typeof createRunStore>;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "sf-snap-proj-"));
    store = createRunStore({ rootDir: await mkdtemp(path.join(tmpdir(), "sf-snap-store-")) });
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
    expect(manifest?.skills.find((skill) => skill.name === "demo")?.contents?.["SKILL.md"]).toContain("ORIGINAL SKILL");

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
    manifest.stages[0]!.model.resolved = "anthropic/claude-frozen";
    await store.updateRunManifest(LOCAL_OWNER, started.runId, manifest);
    const retry = await manager.retryStage(started.runId, "work");
    expect(retry).toMatchObject({ ok: true });
    expect(seen.filter((item) => item.stage === "work").map((item) => item.model)).toEqual([
      MODEL,
      "anthropic/claude-frozen",
    ]);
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
            github: { command: "npx", args: ["--other"], env: { TOKEN: "secret-two" } },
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
      if (revoked.ok) {
        await waitSettled(store, started2.runId);
        expect((await store.readRun(LOCAL_OWNER, started2.runId)).status).toBe("failed");
      } else {
        expect(revoked.ok).toBe(false);
      }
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

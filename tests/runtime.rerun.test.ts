import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { pipelinePath, catalogLocators, taskPath, SAMPLE_TASK, DOCS_ONLY_PIPELINE, LINEAR_EXPLICIT_PIPELINE } from "./helpers/fixturePaths.js";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { gatedAgent } from "./helpers/admissionAgents.js";
import { createCompletedOnlyStageHandle } from "../src/agent/port.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { parseRunManifest } from "../src/runstore/runManifest.js";
import { RunManager } from "../src/runtime/runManager.js";
import { runSkillsDir } from "../src/runtime/runSkills.js";
import { startPipeline } from "../src/runtime/pipelineRunner.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");

function successEnvelope(summary: string) {
  return {
    type: "emit" as const,
    envelope: {
      status: "success" as const,
      summary,
      artifacts: [],
      payload: {},
    },
  };
}

describe("run manager re-run", () => {
  const previousMaxQueued = process.env.STAGEFLOW_MAX_QUEUED;

  beforeEach(() => {
    process.env.STAGEFLOW_MAX_QUEUED = "0";
  });

  afterEach(() => {
    if (previousMaxQueued === undefined) {
      delete process.env.STAGEFLOW_MAX_QUEUED;
    } else {
      process.env.STAGEFLOW_MAX_QUEUED = previousMaxQueued;
    }
  });

  it("re-run creates a new run id with the same task snapshot and pipeline", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-rerun-"));
    const store = createRunStore({ rootDir: root });
    const sourceTask = "id: snap\ngoal: from copy\n";
    const source = await store.createRun({
      owner: LOCAL_OWNER,
      ...catalogLocators("docs-only"),
      taskYaml: sourceTask,
      taskId: "snap",
    });

    const agent = scriptedFakeAgent([
      successEnvelope("1"),
      successEnvelope("2"),
      successEnvelope("3"),
    ]);

    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent,
      cwd: fixtures,
      store,
    });

    const result = await manager.rerun(source.runId, { owner: LOCAL_OWNER });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.runId).not.toBe(source.runId);
    const copy = await store.readTaskYaml(LOCAL_OWNER, result.runId);
    expect(copy).toBe(sourceTask);

    await new Promise((r) => setTimeout(r, 50));
    while (manager.getActiveCount() > 0) {
      await new Promise((r) => setTimeout(r, 20));
    }
  });

  it("rejects a second UI start when soft max is full", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-busy-"));
    const store = createRunStore({ rootDir: root });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const agent = {
      openStage(input: { stage: { id: string } }) {
        return createCompletedOnlyStageHandle({
          stageId: input.stage.id,
          run: async () => {
            await gate;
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
        });
      },
      async runStage() {
        await gate;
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

    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent,
      cwd: fixtures,
      store,
      maxConcurrent: 1,
    });

    const first = await manager.startRun({
      owner: LOCAL_OWNER,
      task: SAMPLE_TASK,
      pipeline: pipelinePath("docs-only"),
    });
    expect(first.ok).toBe(true);

    const second = await manager.startRun({
      owner: LOCAL_OWNER,
      task: SAMPLE_TASK,
      pipeline: pipelinePath("docs-only"),
    });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.status).toBe(409);
      expect(second.code).toBe("busy_capacity");
      expect(second.activeCount).toBe(1);
      expect(second.maxConcurrent).toBe(1);
      if (first.ok) {
        expect(second.activeRunIds).toContain(first.runId);
      }
    }

    release();
    while (manager.getActiveCount() > 0) {
      await new Promise((r) => setTimeout(r, 20));
    }
  });

  it("startPipeline returns runId before stages finish", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-start-"));
    const store = createRunStore({ rootDir: root });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const agent = {
      openStage(input: { stage: { id: string } }) {
        return createCompletedOnlyStageHandle({
          stageId: input.stage.id,
          run: async () => {
            await gate;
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
        });
      },
      async runStage() {
        await gate;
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

    const started = await startPipeline({
      owner: LOCAL_OWNER,
      agent,
      store,
      taskPath: SAMPLE_TASK,
      pipeline: pipelinePath("docs-only"),
      cwd: fixtures,
    });
    expect(started.runId).toBeTruthy();
    release();
    const result = await started.done;
    expect(result.ok).toBe(true);
  });

  it("retry keeps same run id while rerun creates a new run", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-rerun-vs-retry-"));
    const store = createRunStore({ rootDir: root });

    function envelope(summary: string, status: "success" | "failure") {
      return { status, summary, artifacts: [] as string[], payload: {} };
    }

    const agent = scriptedFakeAgent([
      { type: "emit", envelope: envelope("clarify", "success") },
      { type: "emit", envelope: envelope("design-fail", "failure") },
      { type: "emit", envelope: envelope("design-retry", "success") },
      { type: "emit", envelope: envelope("plan", "success") },
    ]);

    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent, cwd: fixtures, store });
    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      task: SAMPLE_TASK,
      pipeline: pipelinePath("linear-explicit"),
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    await new Promise((r) => setTimeout(r, 100));
    while (manager.getActiveCount() > 0) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const meta = await store.readRunMeta(LOCAL_OWNER, started.runId);
    expect(meta.status).toBe("failed");

    const retry = await manager.retryStage(started.runId, "design-doc");
    expect(retry.ok).toBe(true);
    if (!retry.ok) return;
    expect(retry.runId).toBe(started.runId);

    while (manager.getActiveCount() > 0) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const rerun = await manager.rerun(started.runId, { owner: LOCAL_OWNER });
    expect(rerun.ok).toBe(true);
    if (!rerun.ok) return;
    expect(rerun.runId).not.toBe(started.runId);

    while (manager.getActiveCount() > 0) {
      await new Promise((r) => setTimeout(r, 20));
    }
  });

  it("rerun carries run-supplied skills into the new run", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-rerun-skills-"));
    const store = createRunStore({ rootDir: root });
    const skillBody =
      "---\nname: carry-skill\ndescription: Carry.\n---\n# Carry\n";
    const agent = scriptedFakeAgent([
      successEnvelope("1"),
      successEnvelope("2"),
      successEnvelope("3"),
      successEnvelope("1b"),
      successEnvelope("2b"),
      successEnvelope("3b"),
    ]);
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent,
      cwd: fixtures,
      store,
    });

    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      task: SAMPLE_TASK,
      pipeline: pipelinePath("docs-only"),
      skills: {
        "carry-skill": {
          "SKILL.md": skillBody,
        },
      },
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    const rerun = await manager.rerun(started.runId, { owner: LOCAL_OWNER });
    expect(rerun.ok).toBe(true);
    if (!rerun.ok) return;
    expect(rerun.runId).not.toBe(started.runId);

    const copied = await readFile(
      path.join(
        runSkillsDir(store.getWorkspaceDir(rerun.runId)),
        "carry-skill",
        "SKILL.md",
      ),
      "utf8",
    );
    expect(copied).toBe(skillBody);

    while (manager.getActiveCount() > 0) {
      await new Promise((r) => setTimeout(r, 20));
    }
  });

  it("rerun keeps supporting files of a skill a stage used", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-rerun-skills-used-"));
    const store = createRunStore({ rootDir: root });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: scriptedFakeAgent([successEnvelope("1"), successEnvelope("1b")]),
      cwd: fixtures,
      store,
      operatorCatalog: { cwd: fixtures, agentDir: path.join(root, "agent") },
    });
    const schema = { schema: { type: "object" } };

    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      task: SAMPLE_TASK,
      pipeline: {
        id: "uses-skill",
        stages: [
          {
            id: "only",
            system_prompt: "Work.",
            model: "anthropic/claude-sonnet-4-5",
            skill: "carry-skill",
            io: { input: schema, output: schema },
          },
        ],
      },
      skills: {
        "carry-skill": {
          "SKILL.md": "---\nname: carry-skill\ndescription: Carry.\n---\n",
          "references/notes.md": "notes\n",
        },
      },
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    await started.done;

    const meta = await store.readRunMeta(LOCAL_OWNER, started.runId);
    expect(parseRunManifest(meta.run_manifest)?.skills).toMatchObject([
      { name: "carry-skill", files: ["SKILL.md", "references/notes.md"] },
    ]);

    const rerun = await manager.rerun(started.runId, { owner: LOCAL_OWNER });
    expect(rerun.ok).toBe(true);
    if (!rerun.ok) return;
    await rerun.done;

    const copied = await readFile(
      path.join(
        runSkillsDir(store.getWorkspaceDir(rerun.runId)),
        "carry-skill",
        "references/notes.md",
      ),
      "utf8",
    );
    expect(copied).toBe("notes\n");
  });

  it("rerun of a queued run copies its skills into another queued run", async () => {
    process.env.STAGEFLOW_MAX_QUEUED = "2";
    const root = await mkdtemp(path.join(tmpdir(), "sf-rerun-skills-queued-"));
    const store = createRunStore({ rootDir: root });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: gatedAgent(gate),
      cwd: fixtures,
      store,
      maxConcurrent: 1,
    });
    const start = (skills?: Record<string, Record<string, string>>) =>
      manager.startRun({
        owner: LOCAL_OWNER,
        task: SAMPLE_TASK,
        pipeline: pipelinePath("single"),
        ...(skills ? { skills } : {}),
      });

    const holder = await start();
    const queued = await start({
      "carry-skill": { "SKILL.md": "# queued\n" },
    });
    expect(queued.ok && queued.queued).toBe(true);
    if (!holder.ok || !queued.ok) return;
    const rerun = await manager.rerun(queued.runId, { owner: LOCAL_OWNER });
    expect(rerun.ok && rerun.queued).toBe(true);
    if (!rerun.ok) return;

    const copied = await readFile(
      path.join(
        runSkillsDir(store.getWorkspaceDir(rerun.runId)),
        "carry-skill",
        "SKILL.md",
      ),
      "utf8",
    );
    expect(copied).toBe("# queued\n");

    release();
    await Promise.all([holder.done, queued.done, rerun.done]);
  });

  it("rerun fails when source run skills are missing from workspace", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-rerun-skills-miss-"));
    const store = createRunStore({ rootDir: root });
    const skillBody =
      "---\nname: gone-skill\ndescription: Gone.\n---\n# Gone\n";
    const agent = scriptedFakeAgent([
      successEnvelope("1"),
      successEnvelope("2"),
      successEnvelope("3"),
    ]);
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent,
      cwd: fixtures,
      store,
    });

    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      task: SAMPLE_TASK,
      pipeline: pipelinePath("docs-only"),
      skills: {
        "gone-skill": {
          "SKILL.md": skillBody,
        },
      },
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    while (manager.getActiveCount() > 0) {
      await new Promise((r) => setTimeout(r, 20));
    }

    await rm(runSkillsDir(store.getWorkspaceDir(started.runId)), {
      recursive: true,
      force: true,
    });

    const rerun = await manager.rerun(started.runId, { owner: LOCAL_OWNER });
    expect(rerun.ok).toBe(false);
    if (rerun.ok) return;
    expect(rerun.code).toBe("run_skills_unavailable");
  });

  it("rerun replays CI identity from the source run", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-rerun-ci-"));
    const store = createRunStore({ rootDir: root });
    const agent = scriptedFakeAgent([
      successEnvelope("1"),
      successEnvelope("2"),
      successEnvelope("3"),
      successEnvelope("1b"),
      successEnvelope("2b"),
      successEnvelope("3b"),
    ]);
    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, agent, cwd: fixtures, store });

    const started = await manager.startRun({
      owner: LOCAL_OWNER,
      task: SAMPLE_TASK,
      pipeline: pipelinePath("docs-only"),
      gitSha: "deadbeef",
      ciPrUrl: "https://github.com/acme/repo/pull/42",
      ciJobUrl: "https://github.com/acme/repo/actions/runs/99",
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;

    while (manager.getActiveCount() > 0) {
      await new Promise((r) => setTimeout(r, 20));
    }

    const source = await store.readRunMeta(LOCAL_OWNER, started.runId);
    expect(source.git_sha).toBe("deadbeef");
    expect(source.ci_pr_url).toBe("https://github.com/acme/repo/pull/42");
    expect(source.ci_job_url).toBe(
      "https://github.com/acme/repo/actions/runs/99",
    );

    const result = await manager.rerun(started.runId, { owner: LOCAL_OWNER });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.runId).not.toBe(started.runId);

    const copy = await store.readRunMeta(LOCAL_OWNER, result.runId);
    expect(copy.git_sha).toBe("deadbeef");
    expect(copy.ci_pr_url).toBe("https://github.com/acme/repo/pull/42");
    expect(copy.ci_job_url).toBe(
      "https://github.com/acme/repo/actions/runs/99",
    );

    while (manager.getActiveCount() > 0) {
      await new Promise((r) => setTimeout(r, 20));
    }
  });
});

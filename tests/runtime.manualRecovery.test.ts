import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { StageRunInput } from "../src/agent/port.js";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { readStageVerificationHistory } from "../src/runstore/verificationHistory.js";
import { RunManager } from "../src/runtime/runManager.js";
import { runPipeline } from "../src/runtime/pipelineRunner.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { startUiServer } from "../src/server/http.js";
import { closeServer } from "./helpers/closeServer.js";
import { mcpCall } from "./helpers/mcpCall.js";
import { waitFor } from "./helpers/waitFor.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

async function writeManualRecoveryCatalog(root: string): Promise<string> {
  await writeFile(
    path.join(root, "implement.yaml"),
    [
      "id: implement",
      "system_prompt: Implement the approved work.",
      "model: anthropic/claude-sonnet-4-5",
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
  const pipeline = path.join(root, "manual.pipeline.yaml");
  await writeFile(
    pipeline,
    [
      "id: manual-recovery-demo",
      "stages:",
      "  - id: implement",
      "    uses: ./implement.yaml",
      "    completion:",
      "      mode: all",
      "      checks:",
      "        - id: self-review",
      "          type: checklist",
      "          items: [Tests pass]",
      "    recovery:",
      "      mode: manual",
      "      retry_safety: idempotent",
      "      include_failed_checks: true",
      "",
    ].join("\n"),
  );
  return pipeline;
}

async function writeTargetManualRecoveryCatalog(root: string): Promise<string> {
  await writeFile(
    path.join(root, "implement.yaml"),
    [
      "id: implement",
      "system_prompt: Implement the approved work.",
      "model: anthropic/claude-sonnet-4-5",
      "io:",
      "  input:",
      "    schema:",
      "      type: object",
      "  output:",
      "    schema:",
      "      type: object",
      "verify:",
      "  - id: self-review",
      "    type: checklist",
      "    items: [Tests pass]",
      "    when: [after]",
      "",
    ].join("\n"),
  );
  const pipeline = path.join(root, "manual.pipeline.yaml");
  await writeFile(
    pipeline,
    [
      "id: manual-recovery-demo",
      "stages:",
      "  - id: implement",
      "    uses: ./implement.yaml",
      "    on_verify_fail:",
      "      mode: manual",
      "      retry_safety: idempotent",
      "      include_failed_checks: true",
      "",
    ].join("\n"),
  );
  return pipeline;
}

function failFirstAttempt(
  store: ReturnType<typeof createRunStore>,
  cwd: string,
  pipeline: string,
) {
  return runPipeline({
    owner: LOCAL_OWNER,
    agent: scriptedFakeAgent([
      { type: "emit", envelope: { status: "success", summary: "candidate", artifacts: [] } },
    ]),
    store,
    taskYaml: "id: t\ngoal: g\n",
    pipeline,
    cwd,
    executionMode: "inprocess",
  });
}

async function jsonFetch(url: string, init?: RequestInit) {
  const res = await fetch(url, init);
  const body = await res.json();
  return { status: res.status, body };
}

describe("manual completion recovery", () => {
  it("starts only after operator approval and gives the recovery agent guidance plus failed checks", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-manual-recover-"));
    const pipeline = await writeManualRecoveryCatalog(root);
    const store = createRunStore({ rootDir: root });
    const initial = await failFirstAttempt(store, root, pipeline);
    expect(initial).toMatchObject({ ok: false, outcome: "failed" });
    await expect(
      store.getLatestStageExecution(LOCAL_OWNER, initial.runId, "implement"),
    ).resolves.toMatchObject({ verification_outcome: "failed" });

    const inputs: StageRunInput[] = [];
    const base = scriptedFakeAgent([
      {
        type: "emit",
        envelope: {
          status: "success",
          summary: "recovered",
          artifacts: [],
          checklist_attestations: [{ check_id: "self-review", items: ["Tests pass"] }],
        },
      },
    ]);
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: {
        openStage(input) {
          inputs.push(input);
          return base.openStage(input);
        },
        runStage(input) {
          return base.runStage(input);
        },
      },
      store,
      cwd: root,
      projectRoot: root,
      executionMode: "inprocess",
    });

    await expect(manager.retryStage(initial.runId, "implement")).resolves.toMatchObject({
      ok: false,
      status: 409,
      reason: "Stage uses manual recovery; use the manual recovery action instead of retry",
    });

    await store.updateStageExecution(LOCAL_OWNER, initial.runId, "implement", 1, {
      verification_outcome: "not_run",
    });
    await expect(
      manager.recoverManualStage(initial.runId, "implement"),
    ).resolves.toMatchObject({
      ok: false,
      status: 409,
      reason: "Manual recovery is only available after a completion verification failure",
    });
    await store.updateStageExecution(LOCAL_OWNER, initial.runId, "implement", 1, {
      verification_outcome: "failed",
    });

    const recovered = await manager.recoverManualStage(
      initial.runId,
      "implement",
      "Run the focused tests and fix the reported failure.",
    );

    expect(recovered).toMatchObject({ ok: true, attemptIndex: 2 });
    if (recovered.ok) {
      await recovered.done;
    }
    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.repairContext).toMatchObject({
      prior_attempt: 1,
      operator_guidance: "Run the focused tests and fix the reported failure.",
      failed_checks: [{ id: "self-review", type: "checklist" }],
    });
    await expect(store.readRunMeta(LOCAL_OWNER, initial.runId)).resolves.toMatchObject({
      status: "succeeded",
    });
    await expect(
      store.getLatestStageExecution(LOCAL_OWNER, initial.runId, "implement"),
    ).resolves.toMatchObject({ verification_outcome: "passed" });
    await expect(
      store.listStageEvents(LOCAL_OWNER, initial.runId, "implement", 2),
    ).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "manual_recovery_requested",
          guidance: "Run the focused tests and fix the reported failure.",
        }),
      ]),
    );
  });

  it("records a stop decision and will not restart the stage in this run", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-manual-stop-"));
    const pipeline = await writeManualRecoveryCatalog(root);
    const store = createRunStore({ rootDir: root });
    const initial = await failFirstAttempt(store, root, pipeline);
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: scriptedFakeAgent([]),
      store,
      cwd: root,
      projectRoot: root,
      executionMode: "inprocess",
    });

    await expect(manager.stopManualRecovery(initial.runId, "implement")).resolves.toEqual({
      ok: true,
      runId: initial.runId,
      stageId: "implement",
    });
    await expect(
      readStageVerificationHistory(store, LOCAL_OWNER, initial.runId, "implement"),
    ).resolves.toMatchObject({
      manual_recovery: { status: "stopped", failed_attempt: 1 },
    });
    await expect(
      manager.recoverManualStage(initial.runId, "implement"),
    ).resolves.toMatchObject({
      ok: false,
      status: 409,
      reason: "Manual recovery has been stopped for this stage",
    });
    await expect(manager.retryStage(initial.runId, "implement")).resolves.toMatchObject({
      ok: false,
      status: 409,
      reason: "Stage uses manual recovery; use the manual recovery action instead of retry",
    });
  });

  it("recovers a target-dialect on_verify_fail manual stage", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-manual-target-"));
    const pipeline = await writeTargetManualRecoveryCatalog(root);
    const store = createRunStore({ rootDir: root });
    const initial = await failFirstAttempt(store, root, pipeline);
    expect(initial).toMatchObject({ ok: false, outcome: "failed" });

    const inputs: StageRunInput[] = [];
    const base = scriptedFakeAgent([
      {
        type: "emit",
        envelope: {
          status: "success",
          summary: "recovered",
          artifacts: [],
          checklist_attestations: [{ check_id: "self-review", items: ["Tests pass"] }],
        },
      },
    ]);
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: {
        openStage(input) {
          inputs.push(input);
          return base.openStage(input);
        },
        runStage(input) {
          return base.runStage(input);
        },
      },
      store,
      cwd: root,
      projectRoot: root,
      executionMode: "inprocess",
    });

    const recovered = await manager.recoverManualStage(
      initial.runId,
      "implement",
      "Fix the reported failure.",
    );
    expect(recovered).toMatchObject({ ok: true, attemptIndex: 2 });
    if (recovered.ok) {
      await recovered.done;
    }
    expect(inputs[0]?.repairContext).toMatchObject({
      prior_attempt: 1,
      operator_guidance: "Fix the reported failure.",
      failed_checks: [{ id: "self-review", type: "checklist" }],
    });
    await expect(store.readRunMeta(LOCAL_OWNER, initial.runId)).resolves.toMatchObject({
      status: "succeeded",
    });
  });

  it("resume keeps snapshot after-checks and emit-checks from the pinned revision, ignoring new-dialect edits", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-resume-snapshot-"));
    await writeFile(
      path.join(root, "implement.yaml"),
      [
        "id: implement",
        "system_prompt: Implement the approved work.",
        "model: anthropic/claude-sonnet-4-5",
        "payload_schema:",
        "  type: object",
        "clone_input_schema:",
        "  type: object",
        "pre_emit_checks:",
        "  - id: snapshot-emit",
        "    type: artifact_declared",
        "    basename: snapshot-emit.txt",
        "",
      ].join("\n"),
    );
    const pipeline = path.join(root, "manual.pipeline.yaml");
    await writeFile(
      pipeline,
      [
        "id: manual-recovery-demo",
        "stages:",
        "  - id: implement",
        "    uses: ./implement.yaml",
        "    completion:",
        "      mode: all",
        "      checks:",
        "        - id: snap-after",
        "          type: checklist",
        "          items: [Tests pass]",
        "    recovery:",
        "      mode: manual",
        "      retry_safety: idempotent",
        "      include_failed_checks: true",
        "",
      ].join("\n"),
    );
    const store = createRunStore({ rootDir: root });
    const initial = await failFirstAttempt(store, root, pipeline);
    expect(initial).toMatchObject({ ok: false, outcome: "failed" });
    const frozen = (await store.readRunMeta(LOCAL_OWNER, initial.runId)).pipeline_dag;
    expect(frozen?.nodes[0]?.completion).toEqual({
      mode: "all",
      checks: [{ id: "snap-after", type: "checklist", items: ["Tests pass"] }],
    });
    expect(frozen?.nodes[0]?.recovery).toMatchObject({ mode: "manual" });

    await writeFile(
      path.join(root, "implement.yaml"),
      [
        "id: implement",
        "system_prompt: Implement the approved work.",
        "model: anthropic/claude-sonnet-4-5",
        "io:",
        "  input:",
        "    schema:",
        "      type: object",
        "  output:",
        "    schema:",
        "      type: object",
        "verify:",
        "  - id: reloaded-emit",
        "    type: artifact",
        "    basename: reloaded-emit.txt",
        "    when: [emit]",
        "  - id: disk-after",
        "    type: command",
        "    run: \"false\"",
        "    when: [after]",
        "",
      ].join("\n"),
    );
    await writeFile(
      pipeline,
      [
        "id: manual-recovery-demo",
        "stages:",
        "  - id: implement",
        "    uses: ./implement.yaml",
        "    on_verify_fail:",
        "      mode: manual",
        "      retry_safety: idempotent",
        "      include_failed_checks: true",
        "",
      ].join("\n"),
    );

    const inputs: StageRunInput[] = [];
    const base = scriptedFakeAgent([
      {
        type: "emit",
        envelope: {
          status: "success",
          summary: "recovered",
          artifacts: [],
          checklist_attestations: [{ check_id: "snap-after", items: ["Tests pass"] }],
        },
      },
    ]);
    const manager = new RunManager({
      entryOwner: LOCAL_OWNER,
      agent: {
        openStage(input) {
          inputs.push(input);
          return base.openStage(input);
        },
        runStage(input) {
          return base.runStage(input);
        },
      },
      store,
      cwd: root,
      projectRoot: root,
      executionMode: "inprocess",
    });

    const recovered = await manager.recoverManualStage(initial.runId, "implement");
    expect(recovered).toMatchObject({ ok: true, attemptIndex: 2 });
    if (recovered.ok) {
      await recovered.done;
    }

    expect(inputs).toHaveLength(1);
    expect(inputs[0]?.completionContract).toEqual(frozen?.nodes[0]?.completion);
    expect(inputs[0]?.completionContract?.checks.map((check) => check.id)).toEqual([
      "snap-after",
    ]);
    expect(inputs[0]?.stage.pre_emit_checks).toEqual([
      { id: "snapshot-emit", type: "artifact_declared", basename: "snapshot-emit.txt" },
    ]);
    const afterMeta = await store.readRunMeta(LOCAL_OWNER, initial.runId);
    expect(afterMeta.pipeline_dag?.nodes[0]?.completion).toEqual(frozen?.nodes[0]?.completion);
    expect(afterMeta.pipeline_dag?.nodes[0]?.recovery).toEqual(frozen?.nodes[0]?.recovery);
    expect(JSON.stringify(afterMeta.pipeline_dag)).not.toContain("disk-after");
    expect(JSON.stringify(afterMeta.pipeline_dag)).not.toContain("on_verify_fail");
    await expect(store.readRunMeta(LOCAL_OWNER, initial.runId)).resolves.toMatchObject({
      status: "succeeded",
    });
  });

  it("HTTP /recovery and MCP stage_action recover a target-dialect stage", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-manual-http-mcp-"));
    const pipeline = await writeTargetManualRecoveryCatalog(root);
    const store = createRunStore({ rootDir: root });
    const initial = await failFirstAttempt(store, root, pipeline);
    expect(initial).toMatchObject({ ok: false, outcome: "failed" });

    const recoverAgent = scriptedFakeAgent([
      {
        type: "emit",
        envelope: {
          status: "success",
          summary: "recovered",
          artifacts: [],
          checklist_attestations: [{ check_id: "self-review", items: ["Tests pass"] }],
        },
      },
    ]);
    const started = await startUiServer({
      agent: recoverAgent,
      cwd: root,
      rootDir: root,
      store,
      port: 0,
      uiDistDir: path.join(root, "missing-ui"),
      mcpStateless: true,
    });
    const address = started.server.address();
    if (!address || typeof address === "string") {
      throw new Error("expected TCP address");
    }
    const base = `http://127.0.0.1:${address.port}`;
    try {
      const recovered = await jsonFetch(
        `${base}/api/runs/${encodeURIComponent(initial.runId)}/stages/implement/recovery`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ guidance: "Fix via HTTP recovery." }),
        },
      );
      expect(recovered.status).toBe(202);
      expect(recovered.body).toMatchObject({
        runId: initial.runId,
        stageId: "implement",
        attemptIndex: 2,
      });
      await waitFor(async () => (await store.readRunMeta(LOCAL_OWNER, initial.runId)).status === "succeeded");
    } finally {
      await closeServer(started.server);
    }

    const stopRoot = await mkdtemp(path.join(tmpdir(), "sf-manual-mcp-stop-"));
    const stopPipeline = await writeTargetManualRecoveryCatalog(stopRoot);
    const stopStore = createRunStore({ rootDir: stopRoot });
    const parked = await failFirstAttempt(stopStore, stopRoot, stopPipeline);
    const mcpAgent = scriptedFakeAgent([
      {
        type: "emit",
        envelope: {
          status: "success",
          summary: "recovered",
          artifacts: [],
          checklist_attestations: [{ check_id: "self-review", items: ["Tests pass"] }],
        },
      },
    ]);
    const mcpStarted = await startUiServer({
      agent: mcpAgent,
      cwd: stopRoot,
      rootDir: stopRoot,
      store: stopStore,
      port: 0,
      uiDistDir: path.join(stopRoot, "missing-ui"),
      mcpStateless: true,
    });
    const mcpAddress = mcpStarted.server.address();
    if (!mcpAddress || typeof mcpAddress === "string") {
      throw new Error("expected TCP address");
    }
    const mcpBase = `http://127.0.0.1:${mcpAddress.port}`;
    try {
      const recovered = await mcpCall(mcpBase, "stage_action", {
        action: "recover",
        runId: parked.runId,
        stageId: "implement",
        guidance: "Fix via MCP stage_action recover.",
      });
      expect(recovered.isError).toBe(false);
      expect(recovered.payload).toMatchObject({
        runId: parked.runId,
        stageId: "implement",
        attemptIndex: 2,
      });
      await waitFor(
        async () => (await stopStore.readRunMeta(LOCAL_OWNER, parked.runId)).status === "succeeded",
      );
    } finally {
      await closeServer(mcpStarted.server);
    }
  });

  it("MCP recover returns before a recovered ask_operator stage is answered", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-manual-mcp-recover-wait-"));
    const pipeline = await writeTargetManualRecoveryCatalog(root);
    const store = createRunStore({ rootDir: root });
    const parked = await failFirstAttempt(store, root, pipeline);
    const prompt = { kind: "free_text" as const, id: "prompt-1", message: "Name?" };
    const mcpAgent = scriptedFakeAgent([
      {
        type: "wait_then_emit",
        waitRequests: [prompt],
        envelope: {
          status: "success",
          summary: "recovered",
          artifacts: [],
          checklist_attestations: [{ check_id: "self-review", items: ["Tests pass"] }],
        },
      },
    ]);
    const mcpStarted = await startUiServer({
      agent: mcpAgent,
      cwd: root,
      rootDir: root,
      store,
      port: 0,
      uiDistDir: path.join(root, "missing-ui"),
      mcpStateless: true,
    });
    const mcpAddress = mcpStarted.server.address();
    if (!mcpAddress || typeof mcpAddress === "string") {
      throw new Error("expected TCP address");
    }
    const mcpBase = `http://127.0.0.1:${mcpAddress.port}`;
    try {
      const startedAt = Date.now();
      const recovered = await mcpCall(mcpBase, "stage_action", {
        action: "recover",
        runId: parked.runId,
        stageId: "implement",
        guidance: "Ask, then finish.",
      });
      expect(Date.now() - startedAt).toBeLessThan(1500);
      expect(recovered.isError).toBe(false);
      expect(recovered.payload).toMatchObject({
        runId: parked.runId,
        stageId: "implement",
        attemptIndex: 2,
      });
      await waitFor(async () => {
        const detail = await store.readRun(LOCAL_OWNER, parked.runId);
        return detail.stages.find((s) => s.stage_id === "implement")?.status === "waiting_for_input";
      });
    } finally {
      await closeServer(mcpStarted.server);
    }
  });
});

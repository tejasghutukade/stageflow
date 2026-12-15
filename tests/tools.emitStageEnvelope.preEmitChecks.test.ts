import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadPipelineOutcome } from "../src/config/loadPipeline.js";
import {
  appendOperatorAnswer,
  appendOperatorPrompt,
  createAttemptQaTrailReader,
  type QaExchange,
} from "../src/hitl/qaTrail.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { createEmitStageEnvelopeTool } from "../src/tools/emitStageEnvelope.js";
import { createWriteStageArtifactTool } from "../src/tools/writeStageArtifact.js";
import type { AskOperatorAnswer, AskOperatorPrompt } from "../src/tools/askOperator.js";
import type { PreEmitCheck } from "../src/types/preEmitCheck.js";
import type { StageGateKind } from "../src/types/stage.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

const approvedSuccess = {
  status: "success" as const,
  summary: "plan accepted",
  artifacts: ["stages/plan-review/attempts/1/artifacts/plan.md"],
  payload: { approved: true },
};

const artifactPrompt: AskOperatorPrompt = {
  kind: "artifact_backed",
  id: "ae2-plan-review",
  message: "Review the plan artifact",
  artifacts: ["stages/plan-review/attempts/1/artifacts/plan.md"],
};

function artifactAnswer(decision: "accept" | "reject"): AskOperatorAnswer {
  return {
    promptId: artifactPrompt.id,
    kind: "artifact_backed",
    decision,
  };
}

function confirmPrompt(id: string): AskOperatorPrompt {
  return { kind: "confirm", id, message: "Proceed?" };
}

function confirmAnswer(
  id: string,
  decision: "accept" | "reject",
): AskOperatorAnswer {
  return { promptId: id, kind: "confirm", decision };
}

function freeTextExchange(answered: boolean): QaExchange {
  const prompt: AskOperatorPrompt = {
    kind: "free_text",
    id: "ft-1",
    message: "Module name?",
  };
  return {
    prompt,
    answer: answered
      ? { promptId: "ft-1", kind: "free_text", text: "billing" }
      : null,
  };
}

function multiQuestionExchange(): QaExchange {
  return {
    prompt: {
      kind: "multi_question",
      id: "mq-1",
      questions: [{ id: "q-module", kind: "free_text", message: "Module?" }],
    },
    answer: {
      promptId: "mq-1",
      kind: "multi_question",
      answers: {
        "q-module": { kind: "free_text", text: "billing" },
      },
    },
  };
}

function gateCheck(kind: StageGateKind): PreEmitCheck {
  return { id: `gate-${kind}`, type: "gate", kind };
}

async function emitSuccess(tool: ReturnType<typeof createEmitStageEnvelopeTool>) {
  return tool.execute("emit-1", approvedSuccess);
}

const explainerHtml = "stages/oss-explain-issue/attempts/1/artifacts/issue-explainer.html";

type EmitOptions = NonNullable<Parameters<typeof createEmitStageEnvelopeTool>[4]>;

async function emit(
  options: EmitOptions | undefined,
  envelope: Record<string, unknown> = approvedSuccess,
  payloadSchema?: Record<string, unknown>,
) {
  const capture = {};
  const tool = createEmitStageEnvelopeTool(
    capture,
    payloadSchema,
    undefined,
    undefined,
    options,
  );
  const result = await tool.execute("emit-1", envelope);
  return { result, capture };
}

function expectAccepted({ result, capture }: Awaited<ReturnType<typeof emit>>) {
  expect(result.isError).toBeUndefined();
  expect(result.terminate).toBe(true);
  expect(capture).toHaveProperty("envelope");
}

function expectRejected({ result, capture }: Awaited<ReturnType<typeof emit>>) {
  expect(result.isError).toBe(true);
  expect(result.terminate).toBeUndefined();
  expect(capture).not.toHaveProperty("envelope");
}

const plainSuccess = { status: "success", summary: "ok", artifacts: [] };

describe("emit_stage_envelope payload_schema", () => {
  const schema = {
    type: "object",
    required: ["changed_files"],
    properties: {
      changed_files: { type: "array", items: { type: "string" }, minItems: 1 },
    },
  };

  it("accepts a matching payload, rejects a bad one, and skips the schema on failure", async () => {
    expectAccepted(
      await emit(undefined, { ...plainSuccess, payload: { changed_files: ["a.ts"] } }, schema),
    );
    expectRejected(
      await emit(undefined, { ...plainSuccess, payload: { changed_files: [] } }, schema),
    );

    const failure = await emit(
      undefined,
      { status: "failure", summary: "blocked", artifacts: [] },
      schema,
    );
    expectAccepted(failure);
    expect(failure.capture).toMatchObject({ envelope: { status: "failure" } });
  });

  it("accepts an untyped payload when the stage declares no payload_schema", async () => {
    const out = await emit(undefined, { ...plainSuccess, payload: { anything: true } });
    expectAccepted(out);
    expect(out.capture).toMatchObject({ envelope: { payload: { anything: true } } });
  });
});

describe("emit_stage_envelope pre_emit_checks: gate", () => {
  const ftChecks = (kind: StageGateKind) => ({ checks: [gateCheck(kind)] });

  it.each([
    {
      name: "artifact_backed with zero QA events is rejected",
      kind: "artifact_backed" as const,
      trail: [] as QaExchange[],
      ok: false,
    },
    {
      name: "last artifact_backed decision reject is rejected",
      kind: "artifact_backed" as const,
      trail: [{ prompt: artifactPrompt, answer: artifactAnswer("reject") }],
      ok: false,
    },
    {
      name: "reject then accept is accepted",
      kind: "artifact_backed" as const,
      trail: [
        { prompt: artifactPrompt, answer: artifactAnswer("reject") },
        { prompt: artifactPrompt, answer: artifactAnswer("accept") },
      ],
      ok: true,
    },
    {
      name: "last pending prompt after accept does not satisfy",
      kind: "artifact_backed" as const,
      trail: [
        { prompt: artifactPrompt, answer: artifactAnswer("accept") },
        { prompt: artifactPrompt, answer: null },
      ],
      ok: false,
    },
    {
      name: "confirm accept then reject: only the last decision matters (rejected)",
      kind: "confirm" as const,
      trail: [
        { prompt: confirmPrompt("c1"), answer: confirmAnswer("c1", "accept") },
        { prompt: confirmPrompt("c2"), answer: confirmAnswer("c2", "reject") },
      ],
      ok: false,
    },
    {
      name: "confirm reject then accept: only the last decision matters (accepted)",
      kind: "confirm" as const,
      trail: [
        { prompt: confirmPrompt("c1"), answer: confirmAnswer("c1", "reject") },
        { prompt: confirmPrompt("c2"), answer: confirmAnswer("c2", "accept") },
      ],
      ok: true,
    },
    {
      name: "free_text: any completed answer satisfies without decision",
      kind: "free_text" as const,
      trail: [freeTextExchange(true)],
      ok: true,
    },
    {
      name: "free_text: pending-only does not satisfy",
      kind: "free_text" as const,
      trail: [freeTextExchange(false)],
      ok: false,
    },
    {
      name: "multi_question: any completed answer satisfies",
      kind: "multi_question" as const,
      trail: [multiQuestionExchange()],
      ok: true,
    },
  ])("$name", async ({ kind, trail, ok }) => {
    const out = await emit({ ...ftChecks(kind), readQaTrail: () => trail }, plainSuccess);
    if (ok) expectAccepted(out);
    else expectRejected(out);
  });

  it("omitted pre_emit_checks may emit success with no QA events", async () => {
    expectAccepted(await emit(undefined));
  });

  it("empty checks list skips completion even when a reader is present", async () => {
    expectAccepted(await emit({ checks: [], readQaTrail: () => [] }));
  });

  it("failure envelopes skip the declared-gate check", async () => {
    const out = await emit(
      { ...ftChecks("artifact_backed"), readQaTrail: () => [] },
      { status: "failure", summary: "blocked", artifacts: [] },
    );
    expectAccepted(out);
    expect(out.capture).toMatchObject({ envelope: { status: "failure" } });
  });

  it("gate check without a reader fails closed on success", async () => {
    expectRejected(await emit(ftChecks("artifact_backed")));
  });

  it("reads the trail inside execute, not at factory time", async () => {
    const exchanges: QaExchange[] = [];
    const capture = {};
    const tool = createEmitStageEnvelopeTool(capture, undefined, undefined, undefined, {
      checks: [gateCheck("artifact_backed")],
      readQaTrail: () => exchanges,
    });
    const before = await emitSuccess(tool);
    expect(before.isError).toBe(true);
    expect(capture).not.toHaveProperty("envelope");

    exchanges.push({ prompt: artifactPrompt, answer: artifactAnswer("accept") });
    const after = await emitSuccess(tool);
    expect(after.isError).toBeUndefined();
    expect(after.terminate).toBe(true);
    expect(capture).toHaveProperty("envelope");
  });

  it("live RunStore reader sees answers appended after the tool is created", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-emit-gate-"));
    const store = createRunStore({ rootDir: root });
    const run = await store.createRun({
      owner: LOCAL_OWNER,
      pipelineId: "plan-review-proving",
      taskYaml: "id: t\ngoal: g\n",
    });
    await store.ensureStageWorkspace(LOCAL_OWNER, run.runId, "plan-review");
    const capture = {};
    const tool = createEmitStageEnvelopeTool(
      capture,
      undefined,
      undefined,
      undefined,
      {
        checks: [gateCheck("artifact_backed")],
        readQaTrail: createAttemptQaTrailReader(
          store,
          LOCAL_OWNER,
          run.runId,
          "plan-review",
          1,
        ),
      },
    );
    const before = await emitSuccess(tool);
    expect(before.isError).toBe(true);
    expect(capture).not.toHaveProperty("envelope");

    await appendOperatorPrompt(store, LOCAL_OWNER, run.runId, "plan-review", artifactPrompt);
    await appendOperatorAnswer(
      store,
      LOCAL_OWNER,
      run.runId,
      "plan-review",
      artifactAnswer("accept"),
    );
    const after = await emitSuccess(tool);
    expect(after.isError).toBeUndefined();
    expect(after.terminate).toBe(true);
    expect(capture).toHaveProperty("envelope");
  });
});

describe("emit_stage_envelope pre_emit_checks: artifact_declared", () => {
  const explainerOptions = (basename: string) => ({
    checks: [{ id: "artifact-present", type: "artifact_declared" as const, basename }],
  });
  const explained = (artifacts: string[], status = "success") => ({
    status,
    summary: "explained the issue",
    artifacts,
  });

  it.each([
    { name: "artifacts: [] is rejected", artifacts: [] as string[], ok: false },
    { name: "run-relative explainer path satisfies the name", artifacts: [explainerHtml], ok: true },
    { name: "exact basename satisfies the name", artifacts: ["issue-explainer.html"], ok: true },
    { name: "only notes.md does not satisfy", artifacts: ["notes.md"], ok: false },
    { name: "foo-issue-explainer.html does not satisfy", artifacts: ["foo-issue-explainer.html"], ok: false },
    {
      name: "prefixed basename after a directory separator fails without a slash boundary",
      artifacts: ["stages/oss-explain-issue/attempts/1/artifacts/foo-issue-explainer.html"],
      ok: false,
    },
  ])("issue-explainer.html required: $name", async ({ artifacts, ok }) => {
    const out = await emit(explainerOptions("issue-explainer.html"), explained(artifacts));
    if (ok) {
      expectAccepted(out);
      expect(out.capture).toMatchObject({ envelope: { artifacts } });
    } else {
      expectRejected(out);
    }
  });

  it("failure emit with empty artifacts succeeds even when artifact_declared is set", async () => {
    const out = await emit(explainerOptions("issue-explainer.html"), explained([], "failure"));
    expectAccepted(out);
    expect(out.capture).toMatchObject({ envelope: { status: "failure", artifacts: [] } });
  });
});

describe("emit_stage_envelope pre_emit_checks: mixed gate + artifact_declared", () => {
  const mixedChecks = [
    gateCheck("artifact_backed"),
    { id: "artifact-present", type: "artifact_declared" as const, basename: "plan.md" },
  ];

  it("declaration order matters for a predictable single error message", async () => {
    const out = await emit({ checks: mixedChecks, readQaTrail: () => [] }, plainSuccess);
    expectRejected(out);
    expect(out.result.details).toMatchObject({
      error: expect.stringMatching(/artifact_backed/),
    });
  });

  it("artifact_declared still rejects when the gate passes but the artifact is missing", async () => {
    const out = await emit(
      {
        checks: mixedChecks,
        readQaTrail: () => [{ prompt: artifactPrompt, answer: artifactAnswer("accept") }],
      },
      plainSuccess,
    );
    expectRejected(out);
    expect(out.result.details).toMatchObject({
      error: expect.stringMatching(/plan\.md/),
    });
  });

  it("both checks pass: gate accepted and artifact declared", async () => {
    expectAccepted(
      await emit(
        {
          checks: mixedChecks,
          readQaTrail: () => [{ prompt: artifactPrompt, answer: artifactAnswer("accept") }],
        },
        { ...plainSuccess, artifacts: ["stages/plan-review/attempts/1/artifacts/plan.md"] },
      ),
    );
  });
});

describe("emit_stage_envelope verify when: [emit]", () => {
  it("gate failure is isError and does not terminate", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-verify-emit-"));
    await writeFile(
      path.join(root, "demo.pipeline.yaml"),
      [
        "id: demo",
        "stages:",
        "  - id: plan",
        "    system_prompt: Do work",
        "    model: anthropic/claude-sonnet-4-5",
        "    io:",
        "      input:",
        "        schema:",
        "          type: object",
        "      output:",
        "        schema:",
        "          type: object",
        "    gate_kinds: [confirm]",
        "    verify:",
        "      - id: approved",
        "        type: gate",
        "        kind: confirm",
        "        when: [emit]",
        "",
      ].join("\n"),
    );
    const loaded = await loadPipelineOutcome("demo.pipeline.yaml", { cwd: root });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    const capture = {};
    const tool = createEmitStageEnvelopeTool(
      capture,
      undefined,
      undefined,
      undefined,
      {
        checks: loaded.value.stages[0]?.pre_emit_checks,
        readQaTrail: () => [],
      },
    );
    const result = await emitSuccess(tool);
    expect(result.isError).toBe(true);
    expect(result.terminate).toBeUndefined();
    expect(capture).not.toHaveProperty("envelope");
  });

  it("lists envelope basename for type: artifact when emit and requires the file on disk", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-verify-emit-artifact-"));
    await writeFile(
      path.join(root, "demo.pipeline.yaml"),
      [
        "id: demo",
        "stages:",
        "  - id: plan",
        "    system_prompt: Do work",
        "    model: anthropic/claude-sonnet-4-5",
        "    io:",
        "      input:",
        "        schema:",
        "          type: object",
        "      output:",
        "        schema:",
        "          type: object",
        "    verify:",
        "      - id: report",
        "        type: artifact",
        "        basename: report.md",
        "        when: [emit, after]",
        "",
      ].join("\n"),
    );
    const loaded = await loadPipelineOutcome("demo.pipeline.yaml", { cwd: root });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    const runWorkspaceDir = await mkdtemp(path.join(tmpdir(), "sf-emit-disk-"));
    const presence = {
      runWorkspaceDir,
      stageId: "plan",
      attempt: 1,
    };
    const emitOpts = {
      checks: loaded.value.stages[0]?.pre_emit_checks,
      artifactPresence: presence,
    };

    const missing = {};
    const missingTool = createEmitStageEnvelopeTool(
      missing,
      undefined,
      undefined,
      undefined,
      emitOpts,
    );
    const missingResult = await missingTool.execute("emit-1", {
      status: "success",
      summary: "ok",
      artifacts: [],
    });
    expect(missingResult.isError).toBe(true);
    expect(missingResult.terminate).toBeUndefined();

    const listedMissing = {};
    const listedMissingTool = createEmitStageEnvelopeTool(
      listedMissing,
      undefined,
      undefined,
      undefined,
      emitOpts,
    );
    const listedMissingResult = await listedMissingTool.execute("emit-1", {
      status: "success",
      summary: "ok",
      artifacts: ["stages/plan/attempts/1/artifacts/report.md"],
    });
    expect(listedMissingResult.isError).toBe(true);
    expect(listedMissingResult.terminate).toBeUndefined();
    expect(String(listedMissingResult.details.error)).toMatch(/report\.md/);
    expect(String(listedMissingResult.details.error)).toMatch(/write_stage_artifact/);
    expect(listedMissing).not.toHaveProperty("envelope");

    const writeTool = createWriteStageArtifactTool(presence);
    const written = await writeTool.execute("w1", {
      path: "report.md",
      content: "report body\n",
    });
    expect(written.isError).toBeUndefined();

    const listed = {};
    const listedTool = createEmitStageEnvelopeTool(
      listed,
      undefined,
      undefined,
      undefined,
      emitOpts,
    );
    const listedResult = await listedTool.execute("emit-1", {
      status: "success",
      summary: "ok",
      artifacts: ["stages/plan/attempts/1/artifacts/report.md"],
    });
    expect(listedResult.isError).toBeUndefined();
    expect(listedResult.terminate).toBe(true);
    expect(listed).toHaveProperty("envelope");
  });
});

describe("emit_stage_envelope artifact disk-truth", () => {
  async function withPresence(stageId = "plan", attempt = 1) {
    const runWorkspaceDir = await mkdtemp(path.join(tmpdir(), "sf-emit-presence-"));
    return {
      runWorkspaceDir,
      stageId,
      attempt,
      artifactPresence: { runWorkspaceDir, stageId, attempt },
    };
  }

  it("accepts when write_stage_artifact created the listed path", async () => {
    const ctx = await withPresence("clarify", 1);
    const writeTool = createWriteStageArtifactTool(ctx.artifactPresence);
    const written = await writeTool.execute("w1", {
      path: "notes.md",
      content: "hello",
    });
    expect(written.details.path).toBe(
      "stages/clarify/attempts/1/artifacts/notes.md",
    );

    const out = await emit(
      { artifactPresence: ctx.artifactPresence },
      {
        status: "success",
        summary: "ok",
        artifacts: [written.details.path as string],
      },
    );
    expectAccepted(out);
  });

  it("accepts empty artifacts: [] with presence configured", async () => {
    const ctx = await withPresence();
    expectAccepted(
      await emit({ artifactPresence: ctx.artifactPresence }, plainSuccess),
    );
  });

  it("rejects a listed basename that is missing on disk", async () => {
    const ctx = await withPresence();
    const out = await emit(
      { artifactPresence: ctx.artifactPresence },
      {
        status: "success",
        summary: "ok",
        artifacts: ["stages/plan/attempts/1/artifacts/missing.json"],
      },
    );
    expectRejected(out);
    expect(String(out.result.details.error)).toMatch(/missing\.json/);
    expect(String(out.result.details.error)).toMatch(/write_stage_artifact/);
  });

  it("rejects a foreign-stage run-relative path", async () => {
    const ctx = await withPresence("plan", 1);
    await mkdir(
      path.join(ctx.runWorkspaceDir, "stages", "other", "attempts", "1", "artifacts"),
      { recursive: true },
    );
    await writeFile(
      path.join(
        ctx.runWorkspaceDir,
        "stages",
        "other",
        "attempts",
        "1",
        "artifacts",
        "report.md",
      ),
      "foreign\n",
    );

    const out = await emit(
      { artifactPresence: ctx.artifactPresence },
      {
        status: "success",
        summary: "ok",
        artifacts: ["stages/other/attempts/1/artifacts/report.md"],
      },
    );
    expectRejected(out);
    expect(String(out.result.details.error)).toMatch(/report\.md/);
    expect(String(out.result.details.error)).toMatch(/write_stage_artifact/);
  });

  it("rejects a path escape under the attempt artifacts dir", async () => {
    const ctx = await withPresence();
    const out = await emit(
      { artifactPresence: ctx.artifactPresence },
      {
        status: "success",
        summary: "ok",
        artifacts: ["../escape.md"],
      },
    );
    expectRejected(out);
    expect(String(out.result.details.error)).toMatch(/escape\.md/);
    expect(String(out.result.details.error)).toMatch(/write_stage_artifact/);
  });

  it("rejects all-or-nothing when only one of two listed paths exists", async () => {
    const ctx = await withPresence();
    const writeTool = createWriteStageArtifactTool(ctx.artifactPresence);
    await writeTool.execute("w1", { path: "a.md", content: "a" });

    const out = await emit(
      { artifactPresence: ctx.artifactPresence },
      {
        status: "success",
        summary: "ok",
        artifacts: [
          "stages/plan/attempts/1/artifacts/a.md",
          "stages/plan/attempts/1/artifacts/b.md",
        ],
      },
    );
    expectRejected(out);
    expect(String(out.result.details.error)).toMatch(/b\.md/);
    expect(String(out.result.details.error)).toMatch(/write_stage_artifact/);
  });

  it("compiles a function check onto emit only when when includes it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-fn-verify-yaml-"));
    await mkdir(path.join(root, "functions"), { recursive: true });
    await writeFile(
      path.join(root, "functions", "score.function.yaml"),
      [
        "id: score",
        "name: Score",
        "kind: verification",
        "source: |",
        "  export default function execute() {",
        "    return { passed: true };",
        "  }",
        "capabilities: []",
        "bindings: []",
        "",
      ].join("\n"),
    );
    await writeFile(
      path.join(root, "demo.pipeline.yaml"),
      [
        "id: demo",
        "model: anthropic/claude-sonnet-4-5",
        "stages:",
        "  - id: check",
        "    system_prompt: Check.",
        "    model: anthropic/claude-sonnet-4-5",
        "    io:",
        "      input:",
        "        schema:",
        "          type: object",
        "      output:",
        "        schema:",
        "          type: object",
        "    verify:",
        "      - id: at-emit",
        "        type: function",
        "        function: score",
        "        when: [emit]",
        "      - id: at-after",
        "        type: function",
        "        function: score",
        "      - id: both",
        "        type: function",
        "        function: score",
        "        when: [emit, after]",
        "",
      ].join("\n"),
    );
    const loaded = await loadPipelineOutcome(path.join(root, "demo.pipeline.yaml"), {
      cwd: root,
      projectRoot: root,
    });
    expect(loaded.ok ? [] : loaded.issues).toEqual([]);
    if (!loaded.ok) return;
    const stage = loaded.value.stages.find((item) => item.id === "check");
    const node = loaded.value.dag.nodes.find((item) => item.id === "check");
    expect(stage?.pre_emit_checks).toEqual([
      { id: "at-emit", type: "function", function: "score", grants: [] },
      { id: "both", type: "function", function: "score", grants: [] },
    ]);
    expect(node?.completion).toEqual({
      mode: "all",
      checks: [
        { id: "at-after", type: "function", function: "score", grants: [] },
        { id: "both", type: "function", function: "score", grants: [] },
      ],
    });
  });

  it("keeps a failed function check, a thrown function, and an extra field distinct", async () => {
    const calls: string[] = [];
    const responses = [
      { ok: true, value: { passed: false, message: "low" }, revision: 1 },
      { ok: false, code: "exception", message: "Error: boom", revision: 1 },
      { ok: true, value: { passed: true, extra: true }, revision: 1 },
    ];
    const functions = {
      async invoke(request: { checkId: string }) {
        calls.push(request.checkId);
        const next = responses[calls.length - 1];
        if (!next) throw new Error("unexpected function check");
        return next;
      },
    };
    const revision = () => 1;
    const check = (id: string) =>
      ({ id, type: "function", function: "score", grants: [] }) as PreEmitCheck;
    const failed = await emit(
      { checks: [check("low")], functions, functionRevision: revision } as EmitOptions,
      plainSuccess,
    );
    const thrown = await emit(
      { checks: [check("boom")], functions, functionRevision: revision } as EmitOptions,
      plainSuccess,
    );
    const extra = await emit(
      { checks: [check("extra")], functions, functionRevision: revision } as EmitOptions,
      plainSuccess,
    );
    expectRejected(failed);
    expectRejected(thrown);
    expectRejected(extra);
    expect(String(failed.result.details.error)).toBe("low");
    expect(String(thrown.result.details.error)).toMatch(/exception/);
    expect(String(thrown.result.details.error)).not.toMatch(/invalid_output/);
    expect(String(extra.result.details.error)).toMatch(/invalid_output/);
    expect(String(extra.result.details.error)).toMatch(/extra/);
    expect(calls).toEqual(["low", "boom", "extra"]);
  });

  it("stops at the first failing emit function check", async () => {
    const calls: string[] = [];
    const functions = {
      async invoke(request: { checkId: string; revision: number }) {
        calls.push(`${request.checkId}:${request.revision}`);
        return { ok: true, value: { passed: false, message: request.checkId }, revision: request.revision };
      },
    };
    const out = await emit(
      {
        checks: [
          { id: "first", type: "function", function: "score", grants: [] },
          { id: "second", type: "function", function: "score", grants: [] },
        ] as PreEmitCheck[],
        functions,
        functionRevision: () => 4,
      } as EmitOptions,
      plainSuccess,
    );
    expectRejected(out);
    expect(calls).toEqual(["first:4"]);
    expect(String(out.result.details.error)).toBe("first");
  });

  it("a failure envelope does not run function checks", async () => {
    const calls: string[] = [];
    const functions = {
      async invoke(request: { checkId: string }) {
        calls.push(request.checkId);
        return { ok: true, value: { passed: false, message: "low" }, revision: 1 };
      },
    };
    const out = await emit(
      {
        checks: [{ id: "score", type: "function", function: "score", grants: [] }] as PreEmitCheck[],
        functions,
        functionRevision: () => 1,
      } as EmitOptions,
      { status: "failure", summary: "blocked", artifacts: [] },
    );
    expectAccepted(out);
    expect(out.capture).toMatchObject({ envelope: { status: "failure" } });
    expect(calls).toEqual([]);
  });

  it("skips disk-truth on status: failure even with listed phantoms", async () => {
    const ctx = await withPresence();
    const out = await emit(
      { artifactPresence: ctx.artifactPresence },
      {
        status: "failure",
        summary: "blocked",
        artifacts: ["stages/plan/attempts/1/artifacts/missing.md"],
      },
    );
    expectAccepted(out);
  });
});

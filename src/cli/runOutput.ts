import { sqlitePublishStores } from "../runstore/sqlite/artifactStore.js";
import { LOCAL_OWNER } from "../owner/ownerScope.js";
import { publishedArtifactsForRun } from "../artifacts/sessionPublish.js";
import { projectRun } from "../projection/projectRun.js";
import { sqliteConnectionFromStore } from "../runstore/createStore.js";
import type { RunStore } from "../runstore/port.js";
import type { PipelineRunResult } from "../runtime/pipelineRunner.js";
import type { BusyCode, StartRunResult } from "../runtime/runManager.js";
import { redactString } from "../logging/redact.js";
import { hostBaseUrl } from "../server/ensureGlobalService.js";
import type { OwnerScope } from "../owner/ownerScope.js";

export type CliRunReportIo = {
  log: (line: string) => void;
  error: (line: string) => void;
};

export type CliRunReportEvent =
  | { kind: "start-failure"; started: Extract<StartRunResult, { ok: false }> }
  | { kind: "completion"; result: PipelineRunResult };

function stringify(payload: Record<string, unknown>): string {
  return JSON.stringify(payload, null, 2);
}

function formatUsd(amount: number): string {
  return `$${amount.toFixed(4)}`;
}

function questionLine(summary: string | undefined): string | undefined {
  if (!summary) return undefined;
  const line = redactString(summary).replace(/\s+/g, " ").trim();
  if (line.length === 0 || line === "Waiting for input") return undefined;
  if (line.length <= 120) return line;
  return `${line.slice(0, 119)}…`;
}

/** Best-effort total cost for a run; undefined (not thrown) on any read failure or when no stage reported usage. */
async function tryReadTotalCostUsd(
  store: Pick<RunStore, "readRun"> | undefined,
  owner: OwnerScope,
  runId: string,
): Promise<number | undefined> {
  if (!store) return undefined;
  try {
    const detail = await store.readRun(owner, runId);
    return detail.total_cost_usd;
  } catch {
    return undefined;
  }
}

function isBusyCode(code: string | undefined): code is BusyCode {
  return code === "busy_capacity" || code === "busy_checkout";
}

/** Stderr line when start_run was admitted to the queue (origin transparency rule). */
export function writeQueuedAdmissionLine(
  started: Extract<StartRunResult, { ok: true }>,
  io: Pick<CliRunReportIo, "error">,
): void {
  if (started.queued === true && started.queuePosition !== undefined) {
    io.error(`queued at position ${started.queuePosition}`);
  }
}

function formatRunBusyJson(
  started: Extract<StartRunResult, { ok: false }>,
): string {
  const payload: Record<string, unknown> = {
    ok: false,
    outcome: "busy",
  };
  if (started.code !== undefined) payload.code = started.code;
  payload.reason = started.reason;
  if (started.activeCount !== undefined) payload.activeCount = started.activeCount;
  if (started.maxConcurrent !== undefined) {
    payload.maxConcurrent = started.maxConcurrent;
  }
  if (started.activeRunIds !== undefined) {
    payload.activeRunIds = started.activeRunIds;
  }
  if (started.conflictingRunId !== undefined) {
    payload.conflictingRunId = started.conflictingRunId;
  }
  if (started.conflictingCheckout !== undefined) {
    payload.conflictingCheckout = started.conflictingCheckout;
  }
  return stringify(payload);
}

function formatRunStartFailedJson(
  started: Extract<StartRunResult, { ok: false }>,
): string {
  const payload: Record<string, unknown> = {
    ok: false,
    outcome: "failed",
    reason: started.reason,
  };
  if (started.code !== undefined) payload.code = started.code;
  if (started.freeBytes !== undefined) payload.freeBytes = started.freeBytes;
  if (started.minFreeBytes !== undefined) {
    payload.minFreeBytes = started.minFreeBytes;
  }
  if (started.stderr !== undefined) payload.stderr = started.stderr;
  return stringify(payload);
}

function formatStartFailureJson(
  started: Extract<StartRunResult, { ok: false }>,
): string {
  if (isBusyCode(started.code)) {
    return formatRunBusyJson(started);
  }
  return formatRunStartFailedJson(started);
}

const STAGE_MCP_FAILURE_CODES = new Set([
  "needs_auth",
  "insufficient_scope",
  "connect_failed",
  "oauth_backend_unsupported",
  "mcp_tool_allowlist_unsupported",
]);

function baseRunCompletionPayload(
  result: PipelineRunResult,
): Record<string, unknown> {
  const payload: Record<string, unknown> =
    result.outcome === "succeeded"
      ? {
          ok: true,
          outcome: "succeeded",
          runId: result.runId,
          runDir: result.runDir,
        }
      : result.outcome === "waiting"
        ? {
            ok: false,
            outcome: "waiting",
            runId: result.runId,
            runDir: result.runDir,
          }
        : result.outcome === "cancelled"
          ? {
              ok: false,
              outcome: "cancelled",
              runId: result.runId,
              runDir: result.runDir,
            }
          : {
              ok: false,
              outcome: "failed",
              runId: result.runId,
              runDir: result.runDir,
            };
  if (
    (result.outcome === "failed" || result.outcome === "cancelled") &&
    result.reason !== undefined
  ) {
    payload.reason = result.reason;
    if (result.outcome === "failed" && STAGE_MCP_FAILURE_CODES.has(result.reason)) {
      payload.code = result.reason;
    }
  }
  if (Array.isArray(result.findings) && result.findings.length > 0) {
    payload.findings = result.findings.map((finding) => ({
      severity: finding.severity,
      code: finding.code,
      file: finding.path,
      message: finding.message,
      category: finding.category,
    }));
  }
  return payload;
}

async function formatRunCompletionJsonWithCost(
  result: PipelineRunResult,
  store: Pick<RunStore, "readRun"> | undefined,
  owner: OwnerScope,
): Promise<string> {
  const totalCostUsd =
    (await tryReadTotalCostUsd(store, owner, result.runId)) ?? result.totalCostUsd;
  return stringify({
    ...baseRunCompletionPayload(result),
    ...(totalCostUsd !== undefined ? { total_cost_usd: totalCostUsd } : {}),
  });
}

type PublishedArtifactRef = { key: string; version: number; kind: string; title: string };

/** The `published_artifacts` a Host's `GET /api/runs/<id>` already put on each stage. */
function publishedFromDetail(detail: unknown): Map<string, PublishedArtifactRef[]> {
  const grouped = new Map<string, PublishedArtifactRef[]>();
  const stages = (detail as { stages?: unknown } | undefined)?.stages;
  if (!Array.isArray(stages)) return grouped;
  for (const stage of stages as Array<{ stage_id?: unknown; published_artifacts?: unknown }>) {
    if (typeof stage.stage_id === "string" && Array.isArray(stage.published_artifacts)) {
      grouped.set(stage.stage_id, stage.published_artifacts as PublishedArtifactRef[]);
    }
  }
  return grouped;
}

/**
 * Adds each stage's published artifacts: from the local SQLite store when the CLI opened one,
 * otherwise from `detail` as the running Host returned it.
 */
export async function withPublishedArtifacts<T extends { stage_id: string }>(
  store: Pick<RunStore, "readRun"> | undefined,
  runId: string,
  stages: T[],
  detail?: unknown,
): Promise<Array<T & { published_artifacts?: PublishedArtifactRef[] }>> {
  const db = store ? sqliteConnectionFromStore(store as RunStore) : undefined;
  if (!db) {
    if (detail === undefined) return stages;
    const fromHost = publishedFromDetail(detail);
    return stages.map((stage) => {
      const published = fromHost.get(stage.stage_id);
      return published && published.length > 0 ? { ...stage, published_artifacts: published } : stage;
    });
  }
  let grouped: Awaited<ReturnType<typeof publishedArtifactsForRun>>;
  try {
    grouped = await publishedArtifactsForRun(sqlitePublishStores(db), LOCAL_OWNER, runId);
  } catch {
    return stages;
  }
  return stages.map((stage) => {
    const published = grouped.get(stage.stage_id);
    if (published === undefined || published.length === 0) return stage;
    return { ...stage, published_artifacts: published };
  });
}

async function formatRunCompletionJsonWithStages(
  result: PipelineRunResult,
  store: Pick<RunStore, "readRun">,
  owner: OwnerScope,
): Promise<string> {
  const detail = await store.readRun(owner, result.runId);
  const projection = projectRun(detail);
  return stringify({
    ...baseRunCompletionPayload(result),
    ...(detail.total_cost_usd !== undefined ? { total_cost_usd: detail.total_cost_usd } : {}),
    stages: await withPublishedArtifacts(store, result.runId, projection.stages, detail),
  });
}

function writeStartFailureHuman(
  started: Extract<StartRunResult, { ok: false }>,
  io: CliRunReportIo,
): void {
  const code = started.code ?? "error";
  io.error(`${code}: ${started.reason}`);
  if (started.conflictingRunId !== undefined) {
    io.error(`conflictingRunId: ${started.conflictingRunId}`);
  }
  if (started.conflictingCheckout !== undefined) {
    io.error(`conflictingCheckout: ${started.conflictingCheckout}`);
  }
}

function consoleRunUrl(runId: string): string {
  return `${hostBaseUrl()}/#/runs/${encodeURIComponent(runId)}`;
}

function writeCompletionHuman(
  result: PipelineRunResult,
  io: CliRunReportIo,
  totalCostUsd: number | undefined,
): void {
  const write = (line: string) =>
    result.outcome === "succeeded" ? io.log(line) : io.error(line);
  switch (result.outcome) {
    case "waiting":
      write(
        result.waitingStageId
          ? `Pipeline waiting on ${result.waitingStageId}.`
          : "Pipeline waiting.",
      );
      {
        const question = questionLine(result.waitingSummary);
        if (question) write(question);
      }
      break;
    case "failed":
      write(`Pipeline failed: ${result.reason}`);
      break;
    case "cancelled":
      write(`Pipeline cancelled${result.reason ? `: ${result.reason}` : ""}`);
      break;
    case "succeeded":
      write("Pipeline succeeded.");
      break;
  }
  write(`Run ${result.runId}`);
  write(`sf runs show --run ${result.runId}`);
  if (result.outcome === "waiting" && result.waitingStageId) {
    if (result.waitingKind === "feedback_loop_decision") {
      const loop = result.feedbackLoopId ? ` --loop ${result.feedbackLoopId}` : "";
      write(
        `sf runs feedback-decide --run ${result.runId} --stage ${result.waitingStageId}${loop} --decision extend|continue|abandon`,
      );
    } else {
      write(
        `sf runs answer --run ${result.runId} --stage ${result.waitingStageId}`,
      );
    }
  }
  if (result.outcome === "failed" && result.failedStageId) {
    write(
      `sf runs retry --run ${result.runId} --stage ${result.failedStageId}`,
    );
  }
  write(consoleRunUrl(result.runId));
  write(`Run folder: ${result.runDir}`);
  if (totalCostUsd !== undefined) {
    io.error(`Cost: ${formatUsd(totalCostUsd)}`);
  }
}

function exitCodeForRunOutcome(outcome: PipelineRunResult["outcome"]): number {
  switch (outcome) {
    case "succeeded":
      return 0;
    case "waiting":
      return 2;
    case "failed":
    case "cancelled":
      return 1;
  }
}

export async function reportCliRun(
  event: CliRunReportEvent,
  options: {
    json?: boolean;
    io: CliRunReportIo;
    store?: Pick<RunStore, "readRun">;
    includeStages?: boolean;
  },
): Promise<number> {
  if (event.kind === "start-failure") {
    if (options.json) {
      options.io.log(formatStartFailureJson(event.started));
    } else {
      writeStartFailureHuman(event.started, options.io);
    }
    return 1;
  }
  if (options.json) {
    if (options.includeStages) {
      if (!options.store) {
        options.io.error(
          "error: --include stages requires an internal run store (report bug)",
        );
        return 1;
      }
      try {
        options.io.log(
          await formatRunCompletionJsonWithStages(event.result, options.store, LOCAL_OWNER),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        options.io.error(
          `failed to read run for --include stages: ${message}`,
        );
        return 1;
      }
    } else {
      options.io.log(await formatRunCompletionJsonWithCost(event.result, options.store, LOCAL_OWNER));
    }
  } else {
    const totalCostUsd =
      (await tryReadTotalCostUsd(options.store, LOCAL_OWNER, event.result.runId)) ??
      event.result.totalCostUsd;
    writeCompletionHuman(event.result, options.io, totalCostUsd);
  }
  return exitCodeForRunOutcome(event.result.outcome);
}

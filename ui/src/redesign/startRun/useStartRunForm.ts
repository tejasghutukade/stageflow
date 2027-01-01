import { useCallback, useEffect, useMemo, useState } from "react";
import {
  fetchCatalogValidate,
  fetchPipelines,
  fetchTasks,
  startRunWithDetails,
  type PipelineListing,
  type StartRunResult,
  type TaskListing,
  type StageSnapshot,
} from "../../api";
import { stageMayAsk } from "../../catalogJoin";
import type { CatalogSnapshot } from "../../catalog/source";
import { waitingRunsAmongView } from "../../catalog/views";
import { loadProviderAuthReadiness } from "../../providers/readiness";
import type { MiniStage } from "../../components/MiniTrack";
import { catalogProjects, defaultStartPair, pairGapMessage, startCliLine } from "./projectPair";

export type PipelineValidationState =
  | "idle"
  | "checking"
  | "valid"
  | "invalid"
  | "unknown";

export type UseStartRunFormOptions = {
  open: boolean;
  snapshot: CatalogSnapshot;
  catalogError: string | null;
  initialTaskPath?: string;
  initialPipelinePath?: string;
  initialProjectRoot?: string;
  onStarted: (runId: string) => void;
};

function selectedCatalogRow<T extends { path: string; project_root?: string }>(
  rows: readonly T[],
  path: string,
  projectRoot: string | undefined,
): T | null {
  if (!path) return null;
  return (
    rows.find((row) => row.path === path && row.project_root === projectRoot) ??
    null
  );
}

export function useStartRunForm({
  open,
  snapshot,
  catalogError,
  initialTaskPath,
  initialPipelinePath,
  initialProjectRoot,
  onStarted,
}: UseStartRunFormOptions) {
  const [tasks, setTasks] = useState<TaskListing[]>([]);
  const [pipelines, setPipelines] = useState<PipelineListing[]>([]);
  const [task, setTaskPath] = useState("");
  const [taskRoot, setTaskRoot] = useState<string | undefined>(undefined);
  const [pipeline, setPipelinePath] = useState("");
  const [pipelineRoot, setPipelineRoot] = useState<string | undefined>(undefined);
  const [taskQuery, setTaskQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState(false);
  const [startFailure, setStartFailure] = useState<Extract<
    StartRunResult,
    { ok: false }
  > | null>(null);
  const [authGateMessage, setAuthGateMessage] = useState<string | null>(null);
  const [providerReady, setProviderReady] = useState<boolean | null>(null);
  const [providerSetByHost, setProviderSetByHost] = useState(false);
  const [pipelineValidation, setPipelineValidation] =
    useState<PipelineValidationState>("idle");
  const [pipelineValidationDetail, setPipelineValidationDetail] = useState<
    string | null
  >(null);
  const [catalogLoading, setCatalogLoading] = useState(false);

  const health = snapshot.health;

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setCatalogLoading(true);
    void (async () => {
      void loadProviderAuthReadiness().then(
        (readiness) => {
          if (cancelled) return;
          setProviderReady(readiness.ready);
          setProviderSetByHost(readiness.setByHost === true);
          setAuthGateMessage(
            readiness.ready
              ? null
              : (readiness.message ?? "Connect providers before starting a run."),
          );
        },
        (err: unknown) => {
          if (cancelled) return;
          setProviderReady(false);
          setProviderSetByHost(false);
          setAuthGateMessage(
            `Could not check providers: ${err instanceof Error ? err.message : String(err)}`,
          );
        },
      );
      try {
        const [t, p] = await Promise.all([fetchTasks(), fetchPipelines()]);
        if (cancelled) return;
        setTasks(t.tasks);
        setPipelines(p.pipelines);
        const { task: preferredTask, pipeline: preferredPipeline } = defaultStartPair(
          t.tasks,
          p.pipelines,
          { taskPath: initialTaskPath, pipelinePath: initialPipelinePath, projectRoot: initialProjectRoot },
        );
        setTaskPath(preferredTask?.path ?? "");
        setTaskRoot(preferredTask?.project_root);
        setPipelinePath(preferredPipeline?.path ?? "");
        setPipelineRoot(preferredPipeline?.project_root);
        setError(null);
        setStartFailure(null);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!cancelled) setCatalogLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open, initialTaskPath, initialPipelinePath, initialProjectRoot]);

  const selectedTask = selectedCatalogRow(tasks, task, taskRoot);
  const selectedPipeline = selectedCatalogRow(pipelines, pipeline, pipelineRoot);

  // Picking from another project drops the other half, so a mismatched pair is never selected.
  const setTask = useCallback((path: string, projectRoot?: string) => {
    setTaskPath(path);
    setTaskRoot(projectRoot);
    if (projectRoot !== pipelineRoot) {
      setPipelinePath("");
      setPipelineRoot(undefined);
    }
    setStartFailure(null);
  }, [pipelineRoot]);

  const setPipeline = useCallback((path: string, projectRoot?: string) => {
    setPipelinePath(path);
    setPipelineRoot(projectRoot);
    if (projectRoot !== taskRoot) {
      setTaskPath("");
      setTaskRoot(undefined);
    }
    setStartFailure(null);
  }, [taskRoot]);

  const filteredTasks = useMemo(() => {
    const q = taskQuery.trim().toLowerCase();
    if (!q) return tasks;
    return tasks.filter(
      (t) =>
        t.id.toLowerCase().includes(q) ||
        t.goal.toLowerCase().includes(q) ||
        t.path.toLowerCase().includes(q),
    );
  }, [tasks, taskQuery]);

  const previewStages: MiniStage[] = useMemo(() => {
    if (!selectedPipeline) return [];
    return selectedPipeline.stages.map((s) => ({
      id: s.id,
      status: (stageMayAsk(s.gate_kinds)
        ? "waiting_for_input"
        : "pending") as StageSnapshot["status"],
    }));
  }, [selectedPipeline]);

  const queuedCount =
    health != null && typeof health.queuedCount === "number"
      ? health.queuedCount
      : 0;
  const queue = startQueueDecision({
    slotsAvailable: health == null ? null : health.slotsAvailable,
    queuedCount,
    maxQueued: maxQueuedRuns(health),
  });
  const heldWaiting =
    health != null
      ? waitingRunsAmongView(snapshot, health.activeRunIds).length
      : 0;

  const displayError =
    error ?? (health == null && catalogError ? catalogError : null);

  const projects = useMemo(() => catalogProjects(tasks, pipelines), [tasks, pipelines]);
  const severalProjects = projects.size > 1;

  const cliLine =
    selectedTask && selectedPipeline
      ? startCliLine(selectedTask.path, selectedPipeline.path, selectedPipeline.project_root, severalProjects)
      : "sf run --task <task> --pipeline <pipeline>";

  useEffect(() => {
    if (!open || !pipeline) {
      setPipelineValidation("idle");
      setPipelineValidationDetail(null);
      return;
    }
    let cancelled = false;
    setPipelineValidation("checking");
    setPipelineValidationDetail(null);
    void fetchCatalogValidate({
      pipeline,
      strict: true,
      ...(selectedPipeline?.project_root
        ? { project_root: selectedPipeline.project_root }
        : {}),
    })
      .then((result) => {
        if (cancelled) return;
        if (result.ok) {
          setPipelineValidation("valid");
        } else {
          setPipelineValidation("invalid");
          const first = result.findings.find((f) => f.severity === "error");
          setPipelineValidationDetail(
            first?.message ?? `${result.summary.errors} validation error(s)`,
          );
        }
      })
      .catch(() => {
        if (!cancelled) {
          setPipelineValidation("unknown");
          setPipelineValidationDetail("Checked on start");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, pipeline, selectedPipeline?.project_root]);

  const submit = useCallback(async () => {
    if (!task || !pipeline) {
      setError("Pick a task and a pipeline.");
      return;
    }
    setStarting(true);
    setError(null);
    setStartFailure(null);
    setAuthGateMessage(null);
    try {
      const readiness = await loadProviderAuthReadiness();
      setProviderReady(readiness.ready);
      if (!readiness.ready) {
        setAuthGateMessage(
          readiness.message ??
            "Connect providers before starting a run.",
        );
        setStarting(false);
        return;
      }
    } catch (err) {
      setAuthGateMessage(err instanceof Error ? err.message : String(err));
      setStarting(false);
      return;
    }
    const result = await startRunWithDetails(task, pipeline, pipelineRoot);
    setStarting(false);
    if (result.ok) {
      onStarted(result.runId);
      return;
    }
    setStartFailure(result);
  }, [task, pipeline, pipelineRoot, onStarted]);

  return {
    tasks,
    pipelines,
    task,
    setTask,
    pipeline,
    setPipeline,
    taskQuery,
    setTaskQuery,
    filteredTasks,
    selectedTask,
    selectedPipeline,
    /** Names by project root; empty unless there are several projects. */
    projectNames: severalProjects ? projects : new Map<string, string>(),
    pairGap: pairGapMessage(tasks, pipelines, selectedTask, selectedPipeline),
    previewStages,
    queueFull: queue.queueFull,
    queueLabel: queue.queueLabel,
    heldWaiting,
    health,
    displayError,
    starting,
    startFailure,
    authGateMessage,
    providerReady,
    providerSetByHost,
    pipelineValidation,
    pipelineValidationDetail,
    catalogLoading,
    cliLine,
    submit,
    canStart:
      Boolean(task && pipeline) &&
      !queue.queueFull &&
      !starting &&
      providerReady !== false &&
      pipelineValidation !== "invalid",
  };
}

/** Matches the host default when `/api/health` does not echo `config.maxQueued`. */
export const DEFAULT_MAX_QUEUED_RUNS = 32;

export function maxQueuedRuns(
  health: { config?: { maxQueued?: number } } | null,
): number {
  const maxQueued = health?.config?.maxQueued;
  if (typeof maxQueued === "number" && Number.isFinite(maxQueued) && maxQueued >= 0) {
    return maxQueued;
  }
  return DEFAULT_MAX_QUEUED_RUNS;
}

/**
 * Slots full still starts a run when the server would queue it.
 * Start stays disabled only when that queue is already full.
 */
export function startQueueDecision(input: {
  /** Null or absent when the Host reports no slot figures. */
  slotsAvailable: number | null | undefined;
  queuedCount: number;
  maxQueued: number;
}): { queueFull: boolean; queueLabel: string | null } {
  if (typeof input.slotsAvailable !== "number" || input.slotsAvailable > 0) {
    return { queueFull: false, queueLabel: null };
  }
  if (input.maxQueued > 0 && input.queuedCount < input.maxQueued) {
    return {
      queueFull: false,
      queueLabel: `will queue (position ${input.queuedCount + 1})`,
    };
  }
  return { queueFull: true, queueLabel: null };
}

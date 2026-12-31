import { useCallback, useEffect, useRef, useState } from "react";
import {
  fetchPipelines,
  fetchRun,
  fetchStageVerification,
  recoverManualStage,
  rerun,
  stopManualRecovery,
  type PipelineListing,
  type RunDetail,
  type StageVerificationHistory,
} from "../../api";
import { useRunCatalog, useRunCatalogHandle } from "../../catalog/useRunCatalog";
import { EnvelopeDrawer } from "../../components/EnvelopeDrawer";
import { FeedbackDecidePanel } from "../../components/FeedbackDecidePanel";
import { VerificationHistory } from "../../components/VerificationHistory";
import type { DetailView } from "../../routes";
import { useRunCancel, useRunDelete } from "../../runLifecycle/useRunLifecycle";
import {
  useStageAbandon,
  useStageResume,
  useStageRetry,
} from "../../stageAction";
import {
  resolveRunWorkspace,
  runDetailShouldPoll,
  stageCloneLabel,
} from "../../workspace/resolveRunWorkspace";
import { retryBlockedByAnswerGate } from "../../redesign/runs/runInspectorFields";
import { resolveStreamRoute } from "../../workspace/resolveStreamRoute";
import {
  RunDetailCenterTabs,
  type RunDetailCenterTab,
} from "../../redesign/runs/RunDetailCenterTabs";
import { RunArtifactsPanel } from "../../redesign/runs/RunArtifactsPanel";
import { RunDetailGateSection } from "../../redesign/runs/RunDetailGateSection";
import { RunEnvelopePanel } from "../../redesign/runs/RunEnvelopePanel";
import { RunEventsPanel } from "../../redesign/runs/RunEventsPanel";
import {
  RunDetailHeader,
  type RunDetailViewMode,
} from "../../redesign/runs/RunDetailHeader";
import { RunDetailLoadingShell } from "../../redesign/runs/RunDetailLoadingShell";
import { RunStageInspector } from "../../redesign/runs/RunStageInspector";
import { RunDetailGraphBand } from "../../redesign/runs/RunDetailGraphBand";
import { RunDetailListBand } from "../../redesign/runs/RunDetailListBand";
import { RunTimelineGantt } from "../../redesign/runs/RunTimelineGantt";
import { RunDetailTranscriptBody } from "../../redesign/runs/RunDetailTranscriptBody";
import { RunDetailTranscriptTurns } from "../../redesign/runs/RunDetailTranscriptTurns";
import { buildRunTrackView } from "../../runs/buildRunTrackView";
import { StageRunEvalBanner } from "../../redesign/evals/StageRunEvalBanner";
import { RunCatalogSnapshotDialog } from "../../redesign/runs/RunCatalogSnapshotDialog";
import { RunDetailPaneDivider } from "./RunDetailPaneDivider";
import { useRunDetailWorkSplit } from "./runDetailPaneSplit";
import { ScopeGate } from "../../ScopeGate";
import { useMay } from "../../access";

export function RunDetailPageRedesign({
  runId,
  view,
  onBack,
  onReran,
  onOpenStream,
  onOpenArtifact,
  onOpenEnvelope,
}: {
  runId: string;
  view: DetailView;
  onBack: () => void;
  onReran: (runId: string) => void;
  onOpenStream: (stageId?: string) => void;
  onOpenArtifact: (path: string) => void;
  onOpenEnvelope: (stageId: string) => void;
}) {
  const mayDrive = useMay("drive");
  const { snapshot } = useRunCatalog();
  const health = snapshot.health;
  const catalog = useRunCatalogHandle();
  const [run, setRun] = useState<RunDetail | null>(null);
  const [pipelines, setPipelines] = useState<PipelineListing[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<RunDetailViewMode>("timeline");
  const [centerTab, setCenterTab] = useState<RunDetailCenterTab>("transcript");
  const [verification, setVerification] = useState<StageVerificationHistory | null>(null);
  const [verificationError, setVerificationError] = useState<string | null>(null);
  const [manualRecoveryBusy, setManualRecoveryBusy] = useState(false);
  const [manualRecoveryError, setManualRecoveryError] = useState<string | null>(null);
  const [userPickedStageId, setUserPickedStageId] = useState<string | null>(
    () => (view.kind === "stream" && view.stageId ? view.stageId : null),
  );
  const previousStageIdRef = useRef<string | null>(null);
  const [drawerStageId, setDrawerStageId] = useState<string | null>(null);
  const [dismissedWaitKey, setDismissedWaitKey] = useState<string | null>(null);
  const [rerunning, setRerunning] = useState(false);
  const [catalogSnapshotOpen, setCatalogSnapshotOpen] = useState(false);
  const closeCatalogSnapshot = useCallback(() => setCatalogSnapshotOpen(false), []);
  const wasWaitingArtifact = useRef(false);
  const paneRef = useRef<HTMLDivElement>(null);
  const {
    workHeight,
    splitDragging,
    setSplitDragging,
    splitGestureRef,
    applyWorkHeight,
    expandWork,
    splitMin,
    splitMax,
  } = useRunDetailWorkSplit(paneRef);
  const onOpenStreamRef = useRef(onOpenStream);
  onOpenStreamRef.current = onOpenStream;
  const streamViewStageId = view.kind === "stream" ? view.stageId : undefined;

  const load = useCallback(async () => {
    try {
      const data = await fetchRun(runId);
      setRun(data);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [runId]);

  const onStageActionSuccess = useCallback(async () => {
    await load();
    catalog.refresh();
  }, [load, catalog]);

  const {
    retryingStageIds,
    error: retryError,
    retry,
    clearError: clearRetryError,
  } = useStageRetry(runId, onStageActionSuccess);

  const retryAndSelect = useCallback(
    (stageId: string) => {
      setUserPickedStageId(stageId);
      onOpenStream(stageId);
      retry(stageId);
    },
    [onOpenStream, retry],
  );

  const {
    resumingStageIds,
    error: resumeError,
    resume,
    clearError: clearResumeError,
  } = useStageResume(runId, onStageActionSuccess);

  const resumeAndSelect = useCallback(
    (stageId: string) => {
      setUserPickedStageId(stageId);
      onOpenStream(stageId);
      resume(stageId);
    },
    [onOpenStream, resume],
  );

  const {
    abandoningStageId,
    error: abandonError,
    abandon,
    clearError: clearAbandonError,
  } = useStageAbandon(runId, onStageActionSuccess);

  const onDeleted = useCallback(async () => {
    catalog.refresh();
    onBack();
  }, [catalog, onBack]);

  const {
    cancelling,
    error: cancelError,
    cancel,
    clearError: clearCancelError,
  } = useRunCancel(runId, onStageActionSuccess);

  const {
    deleting,
    error: deleteError,
    deleteRun: removeRun,
    clearError: clearDeleteError,
  } = useRunDelete(runId, run?.status, onDeleted);

  const actionBusy = {
    retryingStageIds,
    abandoningStageId,
    resumingStageIds,
  };

  useEffect(() => {
    setUserPickedStageId(streamViewStageId ?? null);
    previousStageIdRef.current = null;
    setDrawerStageId(null);
    setCatalogSnapshotOpen(false);
    setDismissedWaitKey(null);
    setRun(null);
    setError(null);
    setVerification(null);
    setVerificationError(null);
    setManualRecoveryBusy(false);
    setManualRecoveryError(null);
    wasWaitingArtifact.current = false;
    setViewMode("timeline");
    setCenterTab("transcript");
  }, [runId]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (view.kind !== "stream") return;
    setUserPickedStageId(streamViewStageId ?? null);
  }, [view.kind, streamViewStageId]);

  useEffect(() => {
    let cancelled = false;
    void fetchPipelines()
      .then((data) => {
        if (!cancelled) setPipelines(data.pipelines);
      })
      .catch(() => {
        if (!cancelled) setPipelines([]);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const live = runDetailShouldPoll(run, {
    retrying: retryingStageIds.size > 0,
    abandoning: abandoningStageId !== null,
  });

  useEffect(() => {
    if (!live) return;
    const id = window.setInterval(() => void load(), 1000);
    return () => window.clearInterval(id);
  }, [load, live]);

  const plannedStageIds =
    pipelines?.find((p) => p.id === run?.pipeline_id)?.stages.map((s) => s.id) ??
    [];

  const workspace = run
    ? resolveRunWorkspace(
        view,
        run,
        {
          previousStageId: userPickedStageId ?? previousStageIdRef.current,
          userPicked: userPickedStageId !== null,
          drawerStageId,
          dismissedWaitKey,
          wasWaitingArtifact: wasWaitingArtifact.current,
        },
        plannedStageIds,
      )
    : null;

  if (workspace) previousStageIdRef.current = workspace.selectedStageId;

  useEffect(() => {
    if (!workspace) return;
    if (workspace.kind === "artifact" && workspace.selectedPath) {
      setCenterTab("artifacts");
    } else if (workspace.kind === "envelope") {
      setCenterTab("envelope");
    }
  }, [workspace?.kind, workspace?.selectedPath]);

  // A gate is taller than the default lower pane, which would leave an opened file no room.
  const gateOpenOnFile =
    centerTab === "artifacts" && workspace?.selectedStage?.status === "waiting_for_input";
  useEffect(() => {
    if (gateOpenOnFile) expandWork();
  }, [gateOpenOnFile, workspace?.selectedPath, expandWork]);

  const verificationStageId = workspace?.selectedStageId;
  const verificationAttemptCount = workspace?.selectedStage?.attempt_count;
  useEffect(() => {
    if (!verificationStageId) {
      setVerification(null);
      setVerificationError(null);
      return;
    }
    let cancelled = false;
    setVerification(null);
    setVerificationError(null);
    void fetchStageVerification(runId, verificationStageId)
      .then((history) => {
        if (!cancelled) setVerification(history);
      })
      .catch((err) => {
        if (!cancelled) {
          setVerificationError(err instanceof Error ? err.message : String(err));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [runId, verificationStageId, verificationAttemptCount]);

  useEffect(() => {
    const command = resolveStreamRoute({
      view,
      streamViewStageId,
      run,
      plannedStageIds,
      selectedStageId: workspace?.selectedStageId ?? null,
      syncStreamRoute: workspace?.syncStreamRoute ?? false,
      userPickedStageId,
      dismissedWaitKey,
    });
    if (command.action === "openStream") {
      onOpenStreamRef.current(command.stageId);
    }
  }, [
    view,
    streamViewStageId,
    run,
    plannedStageIds,
    workspace?.selectedStageId,
    workspace?.syncStreamRoute,
    userPickedStageId,
    dismissedWaitKey,
  ]);

  const stage = workspace?.selectedStage ?? null;
  const now = Date.now();
  const timelineStages = run?.stages ?? [];

  const selectStage = useCallback(
    (stageId: string) => {
      setUserPickedStageId(stageId);
      onOpenStream(stageId);
    },
    [onOpenStream],
  );

  async function onRerunClick() {
    setRerunning(true);
    setError(null);
    clearRetryError();
    clearAbandonError();
    clearResumeError();
    clearCancelError();
    clearDeleteError();
    try {
      const result = await rerun(runId);
      onReran(result.runId);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRerunning(false);
    }
  }

  const recoverStage = useCallback(
    async (stageId: string, guidance: string) => {
      setManualRecoveryBusy(true);
      setManualRecoveryError(null);
      try {
        await recoverManualStage(runId, stageId, guidance);
        await onStageActionSuccess();
      } catch (err) {
        setManualRecoveryError(err instanceof Error ? err.message : String(err));
      } finally {
        setManualRecoveryBusy(false);
      }
    },
    [onStageActionSuccess, runId],
  );

  const stopStageRecovery = useCallback(
    async (stageId: string) => {
      if (!window.confirm("Stop manual recovery? This stage will remain failed in this run.")) {
        return;
      }
      setManualRecoveryBusy(true);
      setManualRecoveryError(null);
      try {
        await stopManualRecovery(runId, stageId);
        await onStageActionSuccess();
      } catch (err) {
        setManualRecoveryError(err instanceof Error ? err.message : String(err));
      } finally {
        setManualRecoveryBusy(false);
      }
    },
    [onStageActionSuccess, runId],
  );

  const inboundSummary = workspace?.inboundEnvelope?.summary ?? null;
  const artifactInitialPath =
    workspace?.kind === "artifact" ? workspace.selectedPath : null;
  const hasGraphBand =
    (workspace?.trackStages.length ?? 0) > 0 ||
    (run?.pipeline_track?.nodes?.length ?? 0) > 0;

  const banner =
    retryError ??
    resumeError ??
    abandonError ??
    cancelError ??
    deleteError ??
    manualRecoveryError;

  if (error && !run) {
    return (
      <div className="flex min-h-full min-w-0 flex-1 flex-col px-6 py-4">
        <div className="banner banner--error">{error}</div>
      </div>
    );
  }

  if (!run || !workspace) {
    return <RunDetailLoadingShell runId={runId} onBack={onBack} />;
  }

  let mainView;
  if (viewMode === "timeline") {
    mainView = (
      <RunTimelineGantt
        run={run}
        stages={timelineStages}
        selectedStageId={workspace.selectedStageId}
        onSelectStage={selectStage}
        now={now}
      />
    );
  } else if (viewMode === "graph" && hasGraphBand) {
    mainView = (
      <RunDetailGraphBand
        run={run}
        trackStages={workspace.trackStages}
        spatialLayout={workspace.spatialLayout}
        selectedStageId={workspace.selectedStageId}
        onSelectStage={selectStage}
      />
    );
  } else if (viewMode === "list") {
    const trackView = buildRunTrackView(run, workspace.trackStages, workspace.selectedStageId);
    mainView = (
      <RunDetailListBand
        detailListRows={trackView.detailListRows}
        listHeader={trackView.listHeader}
        selectedStageId={workspace.selectedStageId}
        onSelect={selectStage}
        retryingStageIds={retryingStageIds}
        onRetryStage={retryAndSelect}
        abandoningStageId={abandoningStageId}
        onAbandonStage={abandon}
      />
    );
  } else {
    mainView = (
      <p className="px-6 py-3 text-[13px] text-[var(--sf-text-2)]">
        No stages have started yet.
      </p>
    );
  }

  let center;
  if (workspace.selectedStageId && stage) {
    const streamStageLabel =
      workspace.trackStages.find((s) => s.id === stage.stage_id)?.label ??
      stage.stage_id;
    center = (
      <div className="flex min-h-0 flex-1 flex-col">
        <RunDetailCenterTabs
          tab={centerTab}
          onTabChange={setCenterTab}
          stage={stage}
          stageLabel={streamStageLabel}
          eventCount={stage.events.length}
          artifactCount={(stage.artifacts?.length ?? 0) + (stage.published_artifacts?.length ?? 0)}
        />
        {centerTab === "transcript" ? (
          <RunDetailTranscriptBody
            autoScroll={workspace.liveStream}
            scrollKey={stage.events.length}
          >
            <RunDetailTranscriptTurns
              events={stage.events}
              inboundEnvelope={workspace.inboundEnvelope}
              stageLabel={streamStageLabel}
            />
            {verification || verificationError ? (
              <div className="border-t border-t-[#ffffff12] pt-2">
                <VerificationHistory
                  history={verification}
                  error={verificationError}
                  recovering={manualRecoveryBusy}
                  onRecover={mayDrive ? (guidance) => void recoverStage(stage.stage_id, guidance) : undefined}
                  onStop={mayDrive ? () => void stopStageRecovery(stage.stage_id) : undefined}
                />
              </div>
            ) : null}
          </RunDetailTranscriptBody>
        ) : null}
        {centerTab === "events" ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            <RunEventsPanel
              events={stage.events}
              stageId={stage.stage_id}
              live={workspace.liveStream}
            />
          </div>
        ) : null}
        {centerTab === "envelope" ? (
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            <RunEnvelopePanel
              run={run}
              stage={stage}
              inboundEnvelope={workspace.inboundEnvelope}
              inboundFromStageId={workspace.inboundFromStageId}
              outboundEnvelope={workspace.outboundEnvelope}
              outboundToStageId={workspace.outboundToStageId}
              onArtifactClick={(path) => {
                setCenterTab("artifacts");
                onOpenArtifact(path);
              }}
            />
          </div>
        ) : null}
        {centerTab === "artifacts" ? (
          <div className="flex min-h-0 flex-[1_1_10rem] flex-col overflow-y-auto">
            <RunArtifactsPanel
              runId={runId}
              run={run}
              stage={stage}
              initialPath={artifactInitialPath}
              readOnly={workspace.artifactReadOnly}
            />
          </div>
        ) : null}
        {stage.status === "waiting_for_input" ||
        (workspace.showFeedbackDecide && workspace.feedbackDecide) ? (
          /* Beside an open file the gate gives up height first, down to its pinned buttons. */
          <div
            className={`px-6 empty:hidden ${
              centerTab === "artifacts"
                ? `shrink-[999] overflow-y-auto ${stage.status === "waiting_for_input" ? "min-h-40" : "min-h-0"}`
                : "shrink-0 pb-3"
            }`}
          >
            <RunDetailGateSection
              run={run}
              stage={stage}
              health={health}
              onAnswered={() => void onStageActionSuccess()}
              onOpenArtifact={(path) => {
                setCenterTab("artifacts");
                onOpenArtifact(path);
              }}
            />
            {workspace.showFeedbackDecide && workspace.feedbackDecide ? (
              <ScopeGate need="drive">
                <FeedbackDecidePanel
                  runId={runId}
                  decide={workspace.feedbackDecide}
                  onSuccess={onStageActionSuccess}
                />
              </ScopeGate>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  } else if (artifactInitialPath) {
    center = (
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        <RunArtifactsPanel
          runId={runId}
          run={run}
          stage={null}
          initialPath={artifactInitialPath}
          readOnly
        />
      </div>
    );
  } else {
    center = (
      <p className="px-6 py-4 text-[13px] text-[var(--sf-text-2)]">
        Select a stage to view the transcript.
      </p>
    );
  }

  return (
    <div className="flex h-screen min-h-0 flex-col overflow-hidden">
      <RunDetailHeader
        run={run}
        onBack={onBack}
        viewMode={viewMode}
        onViewModeChange={setViewMode}
        selectedStage={stage}
        selectedStageLabel={stage ? stageCloneLabel(run, stage.stage_id) : undefined}
        retryBlocked={retryBlockedByAnswerGate(run)}
        onCancel={() => {
          clearCancelError();
          cancel();
        }}
        onDelete={() => {
          clearDeleteError();
          removeRun();
        }}
        onRerun={() => void onRerunClick()}
        onOpenCatalogSnapshot={() => setCatalogSnapshotOpen(true)}
        shortcutsDisabled={catalogSnapshotOpen}
        onRetryStage={stage ? () => retryAndSelect(stage.stage_id) : undefined}
        onResumeStage={stage ? () => resumeAndSelect(stage.stage_id) : undefined}
        onAbandonStage={stage ? () => abandon(stage.stage_id) : undefined}
        cancelling={cancelling}
        deleting={deleting}
        rerunning={rerunning}
        retrying={stage ? retryingStageIds.has(stage.stage_id) : false}
        resuming={stage ? resumingStageIds.has(stage.stage_id) : false}
        abandoning={abandoningStageId === stage?.stage_id}
        actionError={banner}
        now={now}
      />
      <StageRunEvalBanner runId={runId} />
      <div
        ref={paneRef}
        className={`pane flex min-h-0 flex-1 flex-col overflow-hidden${
          splitDragging ? " is-resizing" : ""
        }`}
      >
        <div
          className={`flex min-h-0 flex-1 flex-col overflow-hidden${
            viewMode === "list" || viewMode === "timeline" || viewMode === "graph" ?
              ""
            : " border-b border-b-[#ffffff12] pt-3 pb-2"
          }`}
        >
          {mainView}
        </div>
        <RunDetailPaneDivider
          workHeight={workHeight}
          splitMin={splitMin}
          splitMax={splitMax}
          splitDragging={splitDragging}
          setSplitDragging={setSplitDragging}
          splitGestureRef={splitGestureRef}
          applyWorkHeight={applyWorkHeight}
        />
        <div
          className="flex min-h-0 w-full shrink-0 overflow-hidden"
          style={{ height: workHeight }}
        >
          <div className="flex min-h-0 min-w-0 flex-1 flex-col border-r border-r-[#ffffff12]">
            {center}
          </div>
          <RunStageInspector
            run={run}
            stage={stage}
            health={health}
            inboundSummary={inboundSummary}
            inboundFromStageId={workspace?.inboundFromStageId}
            actionBusy={actionBusy}
            onRetry={retryAndSelect}
            onResume={resumeAndSelect}
            onAbandon={abandon}
            onOpenArtifact={(path) => {
              setCenterTab("artifacts");
              onOpenArtifact(path);
            }}
            onOpenEnvelope={onOpenEnvelope}
            artifactPath={stage?.artifacts?.[0] ?? null}
          />
        </div>
      </div>
      {workspace.drawer ? (
        <EnvelopeDrawer
          isOpen
          onClose={() => setDrawerStageId(null)}
          fromStageId={workspace.drawer.fromStageId}
          toStageId={workspace.drawer.toStageId}
          envelope={workspace.drawer.envelope}
          onOpenFullRecord={() => {
            const fromStageId = workspace.drawer?.fromStageId;
            setDrawerStageId(null);
            if (fromStageId) onOpenEnvelope(fromStageId);
          }}
          onArtifactClick={(path) => {
            setDrawerStageId(null);
            onOpenArtifact(path);
          }}
        />
      ) : null}
      {catalogSnapshotOpen ? (
        <RunCatalogSnapshotDialog key={run.run_id} run={run} onClose={closeCatalogSnapshot} />
      ) : null}
    </div>
  );
}

import { isNeedTerminalState, predecessorEdges } from "./pipelineNeeds.js";
import type { RunPipelineDagSnapshot } from "../runstore/port.js";
import { instancesOfDefinition } from "../runstore/pipelineDagSnapshot.js";
import type { StageEnvelope } from "../types/envelope.js";
import type {
  PipelineNeedEdge,
  ResolvedPipelineDag,
  ResolvedPipelineStageNode,
} from "../types/pipeline.js";
import { evaluateRouteIf, type RouteIfEval } from "./routeIfEval.js";

export type StageScheduleState =
  | "pending"
  | "active"
  | "waiting"
  | "succeeded"
  | "failed"
  | "skipped";

export type FunctionRouteSelections = ReadonlyMap<string, readonly string[]>;

function definitionInstances(
  dag: ResolvedPipelineDag,
  catalogId: string,
): string[] {
  const snapshot = dag as RunPipelineDagSnapshot;
  if (Array.isArray(snapshot.stage_ids)) {
    return instancesOfDefinition(snapshot, catalogId);
  }
  return dag.nodes.some((n) => n.id === catalogId) ? [catalogId] : [];
}

export function expandJoinParent(
  dag: ResolvedPipelineDag,
  catalogParentId: string,
): string[] {
  const minted = definitionInstances(dag, catalogParentId).filter(
    (id) => id !== catalogParentId,
  );
  return minted.length > 0 ? minted : [catalogParentId];
}

function expandJoinParents(
  dag: ResolvedPipelineDag,
  edges: PipelineNeedEdge[],
): string[] {
  const ids: string[] = [];
  for (const edge of edges) {
    ids.push(...expandJoinParent(dag, edge.id));
  }
  return ids;
}

function joinParentDisposition(
  dag: ResolvedPipelineDag,
  edges: PipelineNeedEdge[],
  states: Map<string, StageScheduleState>,
):
  | { allTerminal: false }
  | {
      allTerminal: true;
      hasFailed: boolean;
      hasSucceeded: boolean;
      hasSkipped: boolean;
    }
  | undefined {
  const instances = expandJoinParents(dag, edges);
  if (instances.length === 0) return undefined;
  let hasFailed = false;
  let hasSucceeded = false;
  let hasSkipped = false;
  for (const id of instances) {
    const state = states.get(id);
    if (!isNeedTerminalState(state)) {
      return { allTerminal: false };
    }
    if (state === "failed") hasFailed = true;
    if (state === "succeeded") hasSucceeded = true;
    if (state === "skipped") hasSkipped = true;
  }
  return { allTerminal: true, hasFailed, hasSucceeded, hasSkipped };
}

export function inboundEdgeFired(
  edge: PipelineNeedEdge,
  parentId: string,
  states: Map<string, StageScheduleState>,
  envelopes: Map<string, StageEnvelope>,
): boolean {
  if (edge.if === undefined) return true;
  if (states.get(parentId) !== "succeeded") return false;
  return evaluateRouteIf(edge.if, envelopes.get(parentId)?.payload) === "fire";
}

function inboundEdgeMissed(
  edge: PipelineNeedEdge,
  parentId: string,
  envelopes: Map<string, StageEnvelope>,
): boolean {
  if (edge.if === undefined) return false;
  return evaluateRouteIf(edge.if, envelopes.get(parentId)?.payload) === "miss";
}

function everySucceededInboundEdgeFired(
  dag: ResolvedPipelineDag,
  edges: PipelineNeedEdge[],
  states: Map<string, StageScheduleState>,
  envelopes: Map<string, StageEnvelope>,
): boolean {
  for (const edge of edges) {
    for (const id of expandJoinParent(dag, edge.id)) {
      if (!inboundEdgeFired(edge, id, states, envelopes)) return false;
    }
  }
  return true;
}

function anySucceededInboundEdgeMissed(
  dag: ResolvedPipelineDag,
  edges: PipelineNeedEdge[],
  envelopes: Map<string, StageEnvelope>,
): boolean {
  for (const edge of edges) {
    for (const id of expandJoinParent(dag, edge.id)) {
      if (inboundEdgeMissed(edge, id, envelopes)) return true;
    }
  }
  return false;
}

function routeSelectionPending(
  dag: ResolvedPipelineDag,
  node: ResolvedPipelineStageNode,
  states: Map<string, StageScheduleState>,
  selections: FunctionRouteSelections | undefined,
): boolean {
  if (selections === undefined) return false;
  for (const edge of predecessorEdges(node)) {
    for (const parentId of expandJoinParent(dag, edge.id)) {
      if (states.get(parentId) !== "succeeded") continue;
      const parent = dag.nodes.find((item) => item.id === parentId);
      if (parent?.routeFunction === undefined) continue;
      if (!selections.has(parentId)) return true;
    }
  }
  return false;
}

function functionSelectionExcludesJoin(
  dag: ResolvedPipelineDag,
  node: ResolvedPipelineStageNode,
  states: Map<string, StageScheduleState>,
  envelopes: Map<string, StageEnvelope>,
  selections: FunctionRouteSelections | undefined,
): boolean {
  if (selections === undefined) return false;
  const joinIds = new Set<string>();
  if (node.definition_id !== undefined && node.definition_id !== node.id) {
    joinIds.add(node.definition_id);
  } else {
    joinIds.add(node.id);
  }
  for (const edge of predecessorEdges(node)) {
    for (const parentId of expandJoinParent(dag, edge.id)) {
      if (states.get(parentId) !== "succeeded") continue;
      const parent = dag.nodes.find((item) => item.id === parentId);
      if (parent?.routeFunction === undefined) continue;
      if (!selections.has(parentId)) continue;
      if (edge.if !== undefined) {
        const verdict = evaluateRouteIf(edge.if, envelopes.get(parentId)?.payload);
        if (verdict !== "fire") continue;
      }
      const selected = selections.get(parentId) ?? [];
      if (!selected.some((id) => joinIds.has(id))) return true;
    }
  }
  return false;
}

function multiParentJoinAllowsRun(
  dag: ResolvedPipelineDag,
  node: ResolvedPipelineStageNode,
  states: Map<string, StageScheduleState>,
  envelopes: Map<string, StageEnvelope>,
  selections?: FunctionRouteSelections,
): boolean {
  const edges = predecessorEdges(node);
  if (expandJoinParents(dag, edges).length < 2) return false;
  const disposition = joinParentDisposition(dag, edges, states);
  if (disposition === undefined || !disposition.allTerminal) return false;
  if (disposition.hasFailed) return false;
  if (!disposition.hasSucceeded) return false;
  if (functionSelectionExcludesJoin(dag, node, states, envelopes, selections)) return false;
  if (!disposition.hasSkipped) {
    return everySucceededInboundEdgeFired(dag, edges, states, envelopes);
  }
  return true;
}

/**
 * A multi-parent join whose parents are all terminal, none failed, and
 * either every parent skipped, or every parent succeeded but an inbound
 * `if` missed. Those joins cannot run, so the scheduler force-skips them.
 * A failed parent is not stalled: the join stays pending. A still-running
 * parent is not stalled either.
 */
function isStalledMultiParentJoin(
  dag: ResolvedPipelineDag,
  node: ResolvedPipelineStageNode,
  states: Map<string, StageScheduleState>,
  envelopes: Map<string, StageEnvelope>,
  selections?: FunctionRouteSelections,
): boolean {
  const edges = predecessorEdges(node);
  if (edges.length <= 1) return false;
  const disposition = joinParentDisposition(dag, edges, states);
  if (disposition === undefined || !disposition.allTerminal) return false;
  if (disposition.hasFailed) return false;
  if (!disposition.hasSucceeded) return true;
  if (functionSelectionExcludesJoin(dag, node, states, envelopes, selections)) return true;
  if (disposition.hasSkipped) return false;
  return anySucceededInboundEdgeMissed(dag, edges, envelopes);
}

export function joinAllowsRun(
  dag: ResolvedPipelineDag,
  stageId: string,
  states: Map<string, StageScheduleState>,
  envelopes: Map<string, StageEnvelope>,
  selections?: FunctionRouteSelections,
): boolean {
  const node = dag.nodes.find((n) => n.id === stageId);
  if (!node) return false;
  const edges = predecessorEdges(node);
  if (edges.length === 0) return true;
  if (routeSelectionPending(dag, node, states, selections)) return false;
  if (expandJoinParents(dag, edges).length >= 2) {
    return multiParentJoinAllowsRun(dag, node, states, envelopes, selections);
  }
  const edge = edges[0]!;
  const parentNeedId =
    typeof node.needs === "string" && node.needs ? node.needs : edge.id;
  const parentId = expandJoinParent(dag, parentNeedId)[0]!;
  if (states.get(parentId) !== "succeeded") return false;
  if (edge.if !== undefined && !inboundEdgeFired(edge, parentId, states, envelopes)) {
    return false;
  }
  if (functionSelectionExcludesJoin(dag, node, states, envelopes, selections)) return false;
  return true;
}

export type InboundAfterSuccess = RouteIfEval | "ungated";

export function classifyInboundAfterSuccess(
  node: Pick<ResolvedPipelineStageNode, "needs" | "needsEdges">,
  parentId: string,
  payload: Record<string, unknown> | undefined,
): InboundAfterSuccess {
  const inbound = predecessorEdges(node).find((edge) => edge.id === parentId);
  if (inbound?.if === undefined) return "ungated";
  return evaluateRouteIf(inbound.if, payload);
}

export function isEagerSingleParentIfSkip(
  node: Pick<ResolvedPipelineStageNode, "needs" | "needsEdges">,
  parentId: string,
  payload: Record<string, unknown> | undefined,
): boolean {
  if (predecessorEdges(node).length !== 1) return false;
  return classifyInboundAfterSuccess(node, parentId, payload) === "miss";
}

/**
 * Finds pending multi-parent joins that cannot run once every parent is
 * terminal: all-skipped, or all-succeeded with an inbound `if` miss.
 * A failed parent is not a stalled skip — that join stays pending.
 */
export function pickStalledJoinSkips(
  dag: ResolvedPipelineDag,
  states: Map<string, StageScheduleState>,
  completedEnvelopes: Map<string, StageEnvelope> = new Map(),
  selections?: FunctionRouteSelections,
): string[] {
  const ids: string[] = [];
  for (const node of dag.nodes) {
    if (states.get(node.id) !== "pending") continue;
    if (isStalledMultiParentJoin(dag, node, states, completedEnvelopes, selections)) {
      ids.push(node.id);
    }
  }
  return ids;
}

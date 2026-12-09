import { predecessorEdges } from "../config/pipelineNeeds.js";
import { evaluateRouteIf } from "../config/routeIfEval.js";
import type { FunctionRouteRecord } from "../runstore/port.js";
import type { ResolvedPipelineDag } from "../types/pipeline.js";

export type FunctionRouteChild = {
  id: string;
  name: string;
  description?: string;
};

const ROUTE_FIELDS = new Set(["nextStageIds", "reason"]);

export function routingFailureText(
  stageId: string,
  decision: FunctionRouteRecord | undefined,
): string {
  const detail =
    decision?.status === "error"
      ? decision.message ?? decision.code ?? "routing failed"
      : "routing failed";
  return `routing failed for stage "${stageId}": ${detail}`;
}

export function judgeFunctionRoute(
  value: unknown,
  eligible: ReadonlySet<string>,
): FunctionRouteRecord {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return {
      status: "error",
      code: "invalid_output",
      message: "routing result must be an object",
    };
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ROUTE_FIELDS.has(key)) {
      return {
        status: "error",
        code: "invalid_output",
        message: `routing result has unexpected field "${key}"`,
      };
    }
  }
  const ids = record.nextStageIds;
  if (!Array.isArray(ids) || !ids.every((id) => typeof id === "string")) {
    return {
      status: "error",
      code: "invalid_output",
      message: "nextStageIds must be an array of strings",
    };
  }
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) {
      return {
        status: "error",
        code: "invalid_output",
        message: `duplicate stage id "${id}"`,
      };
    }
    seen.add(id);
    if (!eligible.has(id)) {
      return {
        status: "error",
        code: "invalid_output",
        message: `unknown stage id "${id}"`,
      };
    }
  }
  if (record.reason !== undefined && typeof record.reason !== "string") {
    return {
      status: "error",
      code: "invalid_output",
      message: "reason must be a string",
    };
  }
  return {
    status: "selected",
    nextStageIds: ids,
    ...(typeof record.reason === "string" ? { reason: record.reason } : {}),
  };
}

export function eligibleRouteChildren(
  dag: ResolvedPipelineDag,
  stageId: string,
  payload: Record<string, unknown> | undefined,
): FunctionRouteChild[] {
  const seen = new Set<string>();
  const children: FunctionRouteChild[] = [];
  for (const childId of dag.childrenOf[stageId] ?? []) {
    const child = dag.nodes.find((node) => node.id === childId);
    if (!child) continue;
    const definitionId = child.definition_id ?? child.id;
    if (definitionId !== child.id) continue;
    if (seen.has(definitionId)) continue;
    const edge = predecessorEdges(child).find((item) => item.id === stageId);
    if (edge !== undefined && !edge.on.includes("succeeded")) continue;
    if (edge?.if !== undefined && evaluateRouteIf(edge.if, payload) !== "fire") continue;
    seen.add(definitionId);
    children.push({ id: definitionId, name: definitionId });
  }
  return children;
}

export function functionSelectionReleases(
  dag: ResolvedPipelineDag,
  childId: string,
  selected: ReadonlySet<string>,
): boolean {
  const child = dag.nodes.find((node) => node.id === childId);
  const definitionId = child?.definition_id ?? childId;
  return selected.has(definitionId);
}

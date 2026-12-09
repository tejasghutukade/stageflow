import { predecessorEdges } from "../../src/config/pipelineNeeds.js";
import { evaluateRouteIf, type RouteIfEval } from "../../src/config/routeIfEval.js";
import type { EnginePipeline } from "../../src/engine/decide.js";
import type { RouteIfPredicate } from "../../src/types/pipeline.js";
import { okEnvelope } from "../helpers/envelopes.js";
import type { ScriptedRoute } from "./script.js";
import type { Scenario } from "./scenarios.js";

type Leaf = { field: string; op: string; value: unknown };
type Want = "fire" | "miss";

function leavesOf(predicate: RouteIfPredicate): Leaf[] {
  if ("all" in predicate && predicate.all !== undefined) return predicate.all.flatMap(leavesOf);
  if ("any" in predicate && predicate.any !== undefined) return predicate.any.flatMap(leavesOf);
  if ("not" in predicate && predicate.not !== undefined) return leavesOf(predicate.not);
  if ("op" in predicate && predicate.op !== undefined && typeof predicate.field === "string") {
    return [{ field: predicate.field, op: predicate.op, value: predicate.value }];
  }
  return [];
}

/** Values to try per field, of the types the predicates compare it with, so schema-typed output stays valid. */
function candidatesFor(leaves: Leaf[]): Map<string, unknown[]> {
  const byField = new Map<string, unknown[]>();
  for (const leaf of leaves) {
    const out = byField.get(leaf.field) ?? [];
    const values = Array.isArray(leaf.value) ? leaf.value : [leaf.value];
    for (const value of values) {
      out.push(value);
      if (typeof value === "number") out.push(value - 1, value + 1);
      if (typeof value === "boolean") out.push(!value);
      if (typeof value === "string") out.push("__other__");
    }
    byField.set(leaf.field, out);
  }
  for (const [field, values] of byField) {
    const seen = new Set<string>();
    byField.set(
      field,
      values.filter((value) => {
        const key = JSON.stringify(value);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      }),
    );
  }
  return byField;
}

function setPath(target: Record<string, unknown>, field: string, value: unknown): void {
  const segments = field.split(".");
  let cursor = target;
  for (const segment of segments.slice(0, -1)) {
    const next = cursor[segment];
    if (typeof next === "object" && next !== null && !Array.isArray(next)) {
      cursor = next as Record<string, unknown>;
    } else {
      const created: Record<string, unknown> = {};
      cursor[segment] = created;
      cursor = created;
    }
  }
  cursor[segments[segments.length - 1]!] = value;
}

/** A payload whose every predicate gets its wanted verdict, found with the real evaluator. */
export function payloadFor(
  predicates: ReadonlyArray<{ predicate: RouteIfPredicate; want: Want }>,
): Record<string, unknown> | undefined {
  const leaves = predicates.flatMap(({ predicate }) => leavesOf(predicate));
  const fields = [...new Set(leaves.map((leaf) => leaf.field))].sort();
  const candidates = candidatesFor(leaves);
  const total = fields.reduce((count, field) => count * (candidates.get(field)?.length ?? 1), 1);
  if (total > 50_000) return undefined;
  for (let index = 0; index < total; index += 1) {
    const payload: Record<string, unknown> = {};
    let rest = index;
    for (const field of fields) {
      const values = candidates.get(field) ?? [];
      setPath(payload, field, values[rest % values.length]);
      rest = Math.floor(rest / values.length);
    }
    const verdicts: RouteIfEval[] = predicates.map(({ predicate }) => evaluateRouteIf(predicate, payload));
    if (verdicts.every((verdict, i) => verdict === predicates[i]!.want)) return payload;
  }
  return undefined;
}

type GatedParent = { id: string; predicates: Array<{ child: string; predicate: RouteIfPredicate }> };

function gatedParents(pipeline: EnginePipeline): GatedParent[] {
  const { nodes, childrenOf } = pipeline.dag;
  const parents: GatedParent[] = [];
  for (const node of nodes) {
    const predicates: GatedParent["predicates"] = [];
    for (const childId of childrenOf[node.id] ?? []) {
      const child = nodes.find((candidate) => candidate.id === childId);
      const edge = child === undefined ? undefined : predecessorEdges(child).find((e) => e.id === node.id);
      if (child !== undefined && edge?.if !== undefined) predicates.push({ child: childId, predicate: edge.if });
    }
    if (predicates.length > 0) parents.push({ id: node.id, predicates });
  }
  return parents;
}

const succeedsWith = (stageId: string, payload: Record<string, unknown>) =>
  [{ status: "succeeded" as const, envelope: okEnvelope(stageId, { payload }) }];

/**
 * What a gated parent can send: every `if` fires, every `if` misses, each `if` alone
 * fires, and a payload without the fields (the `if` cannot be evaluated).
 */
function optionsFor(parent: GatedParent): Array<{ label: string; payload: Record<string, unknown> }> {
  const options: Array<{ label: string; payload: Record<string, unknown> }> = [];
  const add = (label: string, wants: Want[]) => {
    const payload = payloadFor(parent.predicates.map(({ predicate }, i) => ({ predicate, want: wants[i]! })));
    if (payload !== undefined && !options.some((o) => JSON.stringify(o.payload) === JSON.stringify(payload))) {
      options.push({ label, payload });
    }
  };
  add("every if fires", parent.predicates.map(() => "fire"));
  add("every if misses", parent.predicates.map(() => "miss"));
  if (parent.predicates.length > 1) {
    parent.predicates.forEach(({ child }, index) => {
      add(`only ${child} fires`, parent.predicates.map((_, i) => (i === index ? "fire" : "miss")));
    });
  }
  return options;
}

/**
 * A payload that satisfies every gated parent's `if` fields, so a stage that is
 * not under test still passes the current engine's output validation.
 */
export function basePayloads(pipeline: EnginePipeline): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const parent of gatedParents(pipeline)) out[parent.id] = optionsFor(parent)[0]?.payload ?? {};
  return out;
}

/** Scenarios for every `if` edge in the pipeline. Empty when it has none. */
export function routeIfScenarios(pipeline: EnginePipeline): Scenario[] {
  const parents = gatedParents(pipeline);
  if (parents.length === 0) return [];
  const scenarios: Scenario[] = [];
  const base = basePayloads(pipeline);
  const baseScript: Scenario["script"] = Object.fromEntries(
    Object.entries(base).map(([id, payload]) => [id, succeedsWith(id, payload)]),
  );
  const perParent = parents.map((parent) => ({ parent, options: optionsFor(parent) }));
  let combos: Array<{ label: string; script: Scenario["script"] }> = [{ label: "", script: {} }];
  for (const { parent, options } of perParent) {
    combos = combos.flatMap((combo) =>
      options.map((option) => ({
        label: combo.label === "" ? `${parent.id}: ${option.label}` : `${combo.label}, ${parent.id}: ${option.label}`,
        script: { ...combo.script, [parent.id]: succeedsWith(parent.id, option.payload) },
      })),
    );
    if (combos.length > 16) combos = combos.slice(0, 16);
  }
  for (const combo of combos) scenarios.push({ name: `if: ${combo.label}`, script: combo.script });
  for (const parent of parents) {
    scenarios.push({
      name: `if: ${parent.id} sends a payload without the if field`,
      script: { ...baseScript, [parent.id]: succeedsWith(parent.id, { unrelated: true }) },
      dropOutputSchemas: true,
    });
  }
  return scenarios;
}

/**
 * Scenarios for every stage with a routing function: each single child, all of them,
 * none, a port error, and two answers the judge rejects.
 */
export function functionRouteScenarios(pipeline: EnginePipeline): Scenario[] {
  const { nodes, childrenOf } = pipeline.dag;
  const scenarios: Scenario[] = [];
  for (const node of nodes) {
    if (node.routeFunction === undefined) continue;
    const children = [...new Set(childrenOf[node.id] ?? [])];
    const route = (name: string, entry: ScriptedRoute) =>
      scenarios.push({ name: `function route: ${node.id} ${name}`, script: {}, routes: { [node.id]: [entry] } });
    for (const child of children) route(`selects ${child}`, { status: "selected", nextStageIds: [child] });
    if (children.length > 1) route("selects every child", { status: "selected", nextStageIds: children });
    route("selects none", { status: "selected", nextStageIds: [] });
    route("errors", { status: "error", code: "exception", message: "routing function failed" });
    route("answers an unknown id", { status: "answer", value: { nextStageIds: ["not-a-child"] } });
    route("answers a string", { status: "answer", value: "left" });
  }
  return scenarios;
}

import type { EnginePipeline } from "./decide.js";

/**
 * The features present in the pipeline that this engine slice cannot run.
 * Empty means `decide` and `runEngine` can run it. Later issues remove items.
 * `clone_input_schema` is not a clone marker: every stage with `io.input.schema` has one.
 */
export function unsupportedEngineFeatures(pipeline: EnginePipeline): string[] {
  const { dag } = pipeline;
  const found = new Set<string>();

  for (const node of dag.nodes) {
    for (const edge of node.needsEdges) {
      if (edge.if !== undefined) found.add("conditional_edge");
    }
    if (node.completion !== undefined) found.add("verify");
    if (node.recovery !== undefined) found.add("on_verify_fail");
    if (node.feedback_loop !== undefined) found.add("feedback_loop");
    if (node.routeFunction !== undefined) found.add("function_route");
    if (node.fork !== undefined) found.add("fork");
    if (
      node.clone_cap !== undefined ||
      node.clone_mode !== undefined ||
      node.clone_array_field !== undefined ||
      (node.definition_id !== undefined && node.definition_id !== node.id)
    ) {
      found.add("clone");
    }
  }

  // `free_text` is only the permission to ask the operator a question; every
  // fixture stage declares it. The other kinds open gates the engine can't answer yet.
  for (const kinds of Object.values(dag.gate_kinds ?? {})) {
    if (kinds.some((kind) => kind !== "free_text")) found.add("gate");
  }

  return [...found].sort();
}

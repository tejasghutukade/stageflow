import { collectDownstreamStageIds } from "../runtime/dagTraversal.js";
import { feedbackRouteStageIds, postSourceStageIds } from "../runtime/feedbackLoopRoute.js";
import type { EnginePipeline } from "./decide.js";

/**
 * The features present in the pipeline that this engine slice cannot run.
 * Empty means `decide` and `runEngine` can run it. Later issues remove items.
 * `clone_input_schema` is not a clone marker: every stage with `io.input.schema` has one.
 */
function isCloneEmitter(node: EnginePipeline["dag"]["nodes"][number]): boolean {
  return node.clone_cap !== undefined || node.clone_mode !== undefined || node.clone_array_field !== undefined;
}

export function unsupportedEngineFeatures(pipeline: EnginePipeline): string[] {
  const { dag } = pipeline;
  const found = new Set<string>();

  for (const node of dag.nodes) {
    if (node.fork !== undefined) found.add("fork");
    if (isCloneEmitter(node) || (node.definition_id !== undefined && node.definition_id !== node.id)) {
      found.add("clone");
    }
  }

  // A feedback loop is supported unless its route or the stages after its source touch a
  // Clone Chain: an emitter or anything downstream of one (clone child, Join). #162 lifts this.
  const cloneChain = new Set<string>();
  for (const node of dag.nodes) {
    if (!isCloneEmitter(node)) continue;
    cloneChain.add(node.id);
    for (const id of collectDownstreamStageIds(dag, node.id)) cloneChain.add(id);
  }
  for (const node of dag.nodes) {
    const policy = node.feedback_loop;
    if (policy === undefined) continue;
    const route = node.ancestors.includes(policy.target) ? feedbackRouteStageIds(node, policy.target) : [node.id];
    if ([...route, ...postSourceStageIds(dag, node.id)].some((id) => cloneChain.has(id))) {
      found.add("feedback_loop_clone");
    }
  }

  // `free_text` is only the permission to ask the operator a question; every
  // fixture stage declares it. Gates of every kind are events, not an unsupported feature.

  return [...found].sort();
}

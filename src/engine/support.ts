import type { EnginePipeline } from "./decide.js";

/**
 * The features present in the pipeline that this engine slice cannot run.
 * Empty means `decide` and `runEngine` can run it. Later issues remove items.
 */
export function unsupportedEngineFeatures(pipeline: EnginePipeline): string[] {
  const found = new Set<string>();

  for (const node of pipeline.dag.nodes) {
    // `fork:` is rejected when a pipeline loads, so it can only come from a snapshot stored by a legacy run.
    if (node.fork !== undefined) found.add("fork");
  }

  // `free_text` is only the permission to ask the operator a question; every
  // fixture stage declares it. Gates of every kind are events, not an unsupported feature.

  return [...found].sort();
}

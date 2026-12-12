import { unsupportedEngineFeatures } from "../engine/support.js";
import type { EnginePipeline } from "../engine/decide.js";
import { logger } from "../logging/logger.js";

export type RunEngineKind = "current" | "next";

/** `SF_ENGINE=next` selects the next engine. Unset or any other value stays on the current engine. */
export function engineFromEnv(env: NodeJS.ProcessEnv = process.env): RunEngineKind {
  return env.SF_ENGINE?.trim() === "next" ? "next" : "current";
}

/**
 * A pipeline the next engine refuses (today only `fork`, from a legacy snapshot)
 * starts on the current engine even when `SF_ENGINE=next`.
 */
export function resolveRunEngine(
  pipeline: EnginePipeline,
  env: NodeJS.ProcessEnv = process.env,
): RunEngineKind {
  if (engineFromEnv(env) !== "next") return "current";
  const unsupported = unsupportedEngineFeatures(pipeline);
  if (unsupported.length === 0) return "next";
  logger.info(
    "engine.next_unsupported",
    `SF_ENGINE=next cannot run ${unsupported.join(", ")}; starting on the current engine`,
    { features: unsupported.join(",") },
  );
  return "current";
}

import type { Scenario } from "../lib/scenario.js";
import { canary } from "./canary.js";
import { dataScenarios } from "./data.js";
import { featureScenarios } from "./features.js";
import { hostScenarios } from "./host.js";
import { pipelineScenarios } from "./pipelines.js";

export const SCENARIOS: Scenario[] = [
  ...hostScenarios,
  canary,
  ...[...pipelineScenarios, ...dataScenarios, ...featureScenarios].sort((a, b) => a.tier - b.tier),
];

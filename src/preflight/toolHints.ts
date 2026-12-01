import type { PreflightItem } from "./pipelinePreflight.js";

const INSTALL_HINTS: Readonly<Record<string, string>> = {
  "agent-browser": "npm i -g agent-browser && agent-browser install",
};

/** One line telling the operator how to get a missing tool, when Stageflow knows how. */
export function missingToolMessage(tool: string): string | undefined {
  const install = INSTALL_HINTS[tool];
  return install === undefined ? undefined : `${tool} is not installed. Install it with: ${install}`;
}

export function missingToolSummary(checks: readonly PreflightItem[]): string | undefined {
  const lines = checks
    .filter((check) => check.kind === "toolchain" && check.status === "missing_tool" && check.tool !== undefined)
    .map((check) => missingToolMessage(check.tool!))
    .filter((line): line is string => line !== undefined);
  return lines.length === 0 ? undefined : lines.join("; ");
}

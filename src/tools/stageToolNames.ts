/** Names of the tools every stage session shares. The tools register under these names; consumers read them from here. */
export const EMIT_STAGE_ENVELOPE_TOOL_NAME = "emit_stage_envelope";
export const ASK_OPERATOR_TOOL_NAME = "ask_operator";
export const WRITE_STAGE_ARTIFACT_TOOL_NAME = "write_stage_artifact";
export const EDIT_STAGE_ARTIFACT_TOOL_NAME = "edit_stage_artifact";

/** The file and shell tools built into a stage session. A Host can limit them (`createHost({ builtinTools })`). */
export const STAGE_BUILTIN_TOOL_NAMES = ["read", "bash", "write", "edit", "grep", "find", "ls"] as const;
export type StageBuiltinToolName = (typeof STAGE_BUILTIN_TOOL_NAMES)[number];

/** The built-ins a stage gets: all of them unless limited, always in the standard order. */
export function stageBuiltinToolNames(allowed?: readonly StageBuiltinToolName[]): StageBuiltinToolName[] {
  return STAGE_BUILTIN_TOOL_NAMES.filter((name) => allowed === undefined || allowed.includes(name));
}

/** The edit tool under the same prefix as a backend's write tool (`mcp__stageflow__…` on Claude). */
export function editArtifactToolNameFor(writeToolName: string): string {
  return writeToolName.replace(WRITE_STAGE_ARTIFACT_TOOL_NAME, EDIT_STAGE_ARTIFACT_TOOL_NAME);
}
export { PUBLISH_ARTIFACT_TOOL_NAME } from "../genui/names.js";

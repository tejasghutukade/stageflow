/**
 * Custom Pi tool for writing factory stage artifact files under the run
 * workspace. Paths are relative to
 * `stages/<stageId>/attempts/<attempt>/artifacts/` and must resolve inside
 * that directory.
 *
 * Parameter schemas use `typebox` (Pi's `defineTool` TSchema), not
 * `@sinclair/typebox`. Unlike emit, this tool does not terminate the turn.
 */
import { WRITE_STAGE_ARTIFACT_TOOL_NAME } from "./stageToolNames.js";
import { Type } from "typebox";
import { acceptArtifactListedPath } from "../runtime/artifactPath.js";
import { resolveArtifactTarget } from "../runstore/workspaceLayout.js";
import { writeContainedArtifact } from "../runstore/writeContainedArtifact.js";

export type WriteStageArtifactOptions = {
  runWorkspaceDir: string;
  stageId: string;
  attempt: number;
};

function toolResult(
  text: string,
  details: { path: string; error: string },
  options?: { isError?: boolean },
) {
  return {
    content: [{ type: "text" as const, text }],
    details,
    ...(options?.isError ? { isError: true } : {}),
  };
}

export function createWriteStageArtifactTool(options: WriteStageArtifactOptions) {
  const { runWorkspaceDir, stageId, attempt } = options;

  return {
    name: WRITE_STAGE_ARTIFACT_TOOL_NAME,
    label: "Write stage artifact",
    description:
      "Write a factory artifact file under this stage attempt's artifacts directory in the run workspace. Pass a path relative to stages/<stageId>/attempts/<attempt>/artifacts/ (this attempt's full run-relative prefix is also accepted) and the file content. Returns the run-relative path to include in emit_stage_envelope artifacts.",
    parameters: Type.Object({
      path: Type.String({ minLength: 1 }),
      content: Type.String(),
    }),
    execute: async (_toolCallId: string, params: unknown) => {
      try {
        if (params === null || typeof params !== "object") {
          throw new Error("parameters must be an object");
        }
        const record = params as Record<string, unknown>;
        if (typeof record.path !== "string") {
          throw new Error("path must be a string");
        }
        if (typeof record.content !== "string") {
          throw new Error("content must be a string");
        }

        const accepted = acceptArtifactListedPath(record.path, {
          kind: "current_attempt",
          stageId,
          attempt,
        });
        if (!accepted) {
          throw new Error(
            "path must be relative to this attempt's artifacts directory (or start with stages/<stageId>/attempts/<attempt>/artifacts/)",
          );
        }
        const { absolutePath, runRelativePath, artifactsDir } = resolveArtifactTarget(
          runWorkspaceDir,
          stageId,
          attempt,
          accepted.relative,
        );
        await writeContainedArtifact(
          runWorkspaceDir,
          artifactsDir,
          absolutePath,
          record.content,
        );
        return toolResult(`Wrote artifact: ${runRelativePath}`, {
          path: runRelativePath,
          error: "",
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return toolResult(`Failed to write artifact: ${message}`, {
          path: "",
          error: message,
        }, { isError: true });
      }
    },
  };
}

/**
 * Custom tool for changing part of an artifact this stage attempt already wrote. Same path rules as
 * `write_stage_artifact`, same input and matching as Pi's `edit`.
 */
import { createEditToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { acceptArtifactListedPath } from "../runtime/artifactPath.js";
import { resolveArtifactTarget } from "../runstore/workspaceLayout.js";
import { readContainedArtifact, writeContainedArtifact } from "../runstore/writeContainedArtifact.js";
import { EDIT_STAGE_ARTIFACT_TOOL_NAME, WRITE_STAGE_ARTIFACT_TOOL_NAME } from "./stageToolNames.js";
import type { WriteStageArtifactOptions } from "./writeStageArtifact.js";

function toolResult(text: string, details: { path: string; error: string }, isError = false) {
  return {
    content: [{ type: "text" as const, text }],
    details,
    ...(isError ? { isError: true } : {}),
  };
}

export function createEditStageArtifactTool(options: WriteStageArtifactOptions) {
  const { runWorkspaceDir, stageId, attempt } = options;

  return {
    name: EDIT_STAGE_ARTIFACT_TOOL_NAME,
    label: "Edit stage artifact",
    description:
      "Change part of an artifact this stage attempt already wrote, by exact text replacement; the rest of the file stays as it is. Pass the same path as for write_stage_artifact, relative to stages/<stageId>/attempts/<attempt>/artifacts/. Every edits[].oldText must match a unique, non-overlapping region of the original file.",
    parameters: Type.Object({
      path: Type.String({ minLength: 1 }),
      edits: Type.Array(
        Type.Object({
          oldText: Type.String({ description: "Exact text to replace. It must be unique in the original file." }),
          newText: Type.String({ description: "Replacement text." }),
        }),
        { description: "One or more targeted replacements against the original file." },
      ),
    }),
    /** Pi's own repair of the shapes some models send (`edits` as a JSON string or a single object). */
    prepareArguments: createEditToolDefinition(runWorkspaceDir).prepareArguments!,
    execute: async (toolCallId: string, params: unknown) => {
      try {
        if (params === null || typeof params !== "object") {
          throw new Error("parameters must be an object");
        }
        const record = params as Record<string, unknown>;
        if (typeof record.path !== "string") {
          throw new Error("path must be a string");
        }
        const accepted = acceptArtifactListedPath(record.path, { kind: "current_attempt", stageId, attempt });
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
        const read = async () => {
          const content = await readContainedArtifact(runWorkspaceDir, artifactsDir, absolutePath);
          if (content === undefined) {
            throw new Error(
              `this attempt has no artifact ${accepted.relative}; write it with ${WRITE_STAGE_ARTIFACT_TOOL_NAME} first`,
            );
          }
          return content;
        };
        await read();
        // The operations ignore the path Pi resolves: only the contained artifact above is ever touched.
        const edit = createEditToolDefinition(artifactsDir, {
          operations: {
            access: async () => {},
            readFile: read,
            writeFile: (_path, content) => writeContainedArtifact(runWorkspaceDir, artifactsDir, absolutePath, content),
          },
        });
        await edit.execute(
          toolCallId,
          { path: accepted.relative, edits: record.edits as { oldText: string; newText: string }[] },
          undefined,
          undefined,
          undefined as never,
        );
        return toolResult(`Edited artifact: ${runRelativePath}`, { path: runRelativePath, error: "" });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return toolResult(`Failed to edit artifact: ${message}`, { path: "", error: message }, true);
      }
    },
  };
}

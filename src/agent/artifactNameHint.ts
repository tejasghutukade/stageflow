/**
 * The error a stage gets when it uses a built-in file tool on the name of one of its own artifacts. The built-in
 * tools work in another folder, so the plain "no such file" leaves the agent guessing.
 */
import path from "node:path";
import { acceptArtifactListedPath } from "../runtime/artifactPath.js";
import { findContainedArtifact } from "../runstore/writeContainedArtifact.js";
import { resolveArtifactTarget } from "../runstore/workspaceLayout.js";

export type ArtifactNameHintOptions = {
  runWorkspaceDir: string;
  stageId: string;
  attempt: number;
  /** The built-in tools' working folder, so an absolute path under it reads as the name it is. */
  cwd: string;
  writeToolName: string;
  editToolName: string;
  /** Whether the stage's `read` can reach the artifacts folder. A container cannot. */
  readable: boolean;
};

export function createArtifactNameHint(options: ArtifactNameHintOptions) {
  return async (requested: string): Promise<string | undefined> => {
    const relative = path.isAbsolute(requested) ? path.relative(options.cwd, requested) : path.normalize(requested);
    const accepted = acceptArtifactListedPath(relative, {
      kind: "current_attempt",
      stageId: options.stageId,
      attempt: options.attempt,
    });
    if (!accepted) return undefined;
    let absolutePath: string;
    try {
      const target = resolveArtifactTarget(
        options.runWorkspaceDir,
        options.stageId,
        options.attempt,
        accepted.relative,
      );
      absolutePath = target.absolutePath;
      const found = await findContainedArtifact(options.runWorkspaceDir, target.artifactsDir, absolutePath);
      if (found === undefined) return undefined;
    } catch {
      return undefined;
    }
    return [
      `No file ${requested} here. ${accepted.relative} is an artifact of this stage attempt, kept outside the folder the built-in tools work in.`,
      `Change it with ${options.editToolName} (path ${accepted.relative}), or replace it with ${options.writeToolName}.`,
      options.readable ? `To read it, use its full path ${absolutePath}.` : "",
    ]
      .filter(Boolean)
      .join(" ");
  };
}

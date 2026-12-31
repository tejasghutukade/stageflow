/**
 * Atomic write of one file under a stage attempt's artifacts directory.
 * Refuses symlinked or hard-linked targets and any path that resolves outside
 * the artifacts directory.
 */
import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, realpath, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  ensureRealArtifactsDir,
  isInsideDir,
  resolveContainedParent,
} from "./workspaceLayout.js";

async function assertSafeWriteTarget(targetPath: string): Promise<void> {
  try {
    const st = await lstat(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error("path escapes the stage artifacts directory");
    }
    if (st.nlink > 1) {
      throw new Error("refusing to overwrite hard-linked file");
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
  }
}

export async function writeContainedArtifact(
  runWorkspaceDir: string,
  artifactsDirectory: string,
  absolutePath: string,
  content: string,
): Promise<void> {
  const { realArtifacts } = await ensureRealArtifactsDir(
    runWorkspaceDir,
    artifactsDirectory,
  );
  const relativeToArtifacts = path.relative(artifactsDirectory, absolutePath);
  const parent = await resolveContainedParent(
    realArtifacts,
    relativeToArtifacts,
  );
  const baseName = path.basename(absolutePath);
  const targetPath = path.join(parent, baseName);
  await assertSafeWriteTarget(targetPath);

  const tmpName = `.sf-artifact-${randomBytes(8).toString("hex")}.tmp`;
  const tmpPath = path.join(parent, tmpName);
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, targetPath);
  } catch (err) {
    try {
      await unlink(tmpPath);
    } catch {
      // best-effort cleanup
    }
    throw err;
  }

  const realWritten = await realpath(targetPath);
  if (!isInsideDir(realWritten, realArtifacts)) {
    throw new Error("path escapes the stage artifacts directory");
  }
}

/**
 * The real path of one file of a stage attempt's artifacts directory, or undefined when there is none. Refuses a
 * directory or file reached through a link, and hard-linked files: the path must be exactly where it says it is in
 * the run folder.
 */
export async function findContainedArtifact(
  runWorkspaceDir: string,
  artifactsDirectory: string,
  absolutePath: string,
): Promise<string | undefined> {
  return (await locateContainedArtifact(runWorkspaceDir, artifactsDirectory, absolutePath))?.path;
}

/** `findContainedArtifact`, with the `lstat` that passed, so an opened handle can be checked against it. */
async function locateContainedArtifact(
  runWorkspaceDir: string,
  artifactsDirectory: string,
  absolutePath: string,
): Promise<{ path: string; stats: Stats } | undefined> {
  const escapes = () => new Error("path escapes the stage artifacts directory");
  const segments = [
    ...path.relative(runWorkspaceDir, artifactsDirectory).split(path.sep),
    ...path.relative(artifactsDirectory, absolutePath).split(path.sep),
  ];
  try {
    let current = await realpath(runWorkspaceDir);
    let stats: Stats | undefined;
    for (const [index, segment] of segments.entries()) {
      if (segment === "..") throw escapes();
      current = path.join(current, segment);
      const st = await lstat(current);
      if (st.isSymbolicLink()) throw escapes();
      if (index < segments.length - 1) continue;
      if (!st.isFile()) throw new Error("path is not a regular file");
      if (st.nlink > 1) throw new Error("refusing to edit a hard-linked file");
      stats = st;
    }
    return stats && { path: current, stats };
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
}

/** The bytes of the file `findContainedArtifact` finds, or undefined when there is none. */
export async function readContainedArtifact(
  runWorkspaceDir: string,
  artifactsDirectory: string,
  absolutePath: string,
): Promise<Buffer | undefined> {
  const found = await locateContainedArtifact(runWorkspaceDir, artifactsDirectory, absolutePath);
  if (found === undefined) return undefined;
  try {
    // O_NONBLOCK: a FIFO swapped in must not block the open before it is checked.
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const handle = await open(found.path, flags);
    try {
      // The path may have been swapped since the lstat, so check what was actually opened.
      const opened = await handle.stat();
      if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== found.stats.dev || opened.ino !== found.stats.ino) {
        throw new Error("refusing to read a file that changed while it was opened");
      }
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch (err) {
    if (isMissing(err)) return undefined;
    throw err;
  }
}

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

import { isUtf8 } from "node:buffer";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import type { RunStore } from "../runstore/port.js";
import { RunStoreService, runStoreFromInstance } from "../runstore/runStoreEffect.js";
import { classifyRealPathContainment } from "../runstore/workspaceLayout.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { ArtifactStorePort } from "../artifacts/storePort.js";
import { readRunPublishedFile } from "../artifacts/runFiles.js";

function existingError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

export function assertSafeRunId(runId: string): void {
  if (typeof runId !== "string" || runId.trim().length === 0) {
    throw new Error("runId must be a non-empty string");
  }
  if (
    runId.includes("..") ||
    runId.includes("/") ||
    runId.includes("\\") ||
    path.isAbsolute(runId)
  ) {
    throw new Error("runId must not contain path separators or ..");
  }
}

export const PATH_DENIED_MESSAGE = "Artifact path denied";

export type ContainedPathMessages = {
  relativeRequired: string;
  escapes: string;
  notFound: (relativePath: string) => string;
  denied?: string;
};

const ARTIFACT_MESSAGES: ContainedPathMessages = {
  relativeRequired: "path must be relative to the run workspace",
  escapes: "path escapes the run workspace",
  notFound: (relativePath) => `Artifact not found: ${relativePath}`,
  denied: PATH_DENIED_MESSAGE,
};

export const CHECKOUT_PATH_MESSAGES: ContainedPathMessages = {
  relativeRequired: "path must be relative to the checkout",
  escapes: "path escapes the checkout",
  notFound: (relativePath) => `Checkout file not found: ${relativePath}`,
  denied: PATH_DENIED_MESSAGE,
};

export function assertSafeRelativePath(
  relativePath: string,
  messages: ContainedPathMessages,
): string[] {
  if (typeof relativePath !== "string" || relativePath.trim().length === 0) {
    throw new Error("path must be a non-empty string");
  }
  if (path.isAbsolute(relativePath)) {
    throw new Error(messages.relativeRequired);
  }
  const segments = relativePath.split(/[/\\]/);
  if (segments.some((segment) => segment === "..")) {
    throw new Error("path must not contain .. segments");
  }
  if (
    segments.some((segment) => segment === ".pi-agent") ||
    path.basename(relativePath) === "auth.json"
  ) {
    throw new Error(messages.denied ?? PATH_DENIED_MESSAGE);
  }
  return segments;
}

export async function resolveContainedRelativePath(
  containerDir: string,
  relativePath: string,
  messages: ContainedPathMessages,
): Promise<string> {
  assertSafeRelativePath(relativePath, messages);
  const candidate = path.resolve(containerDir, relativePath);
  const containment = await classifyRealPathContainment(candidate, containerDir);
  if (containment.status === "missing") {
    throw new Error(messages.notFound(relativePath));
  }
  if (containment.status === "outside") {
    throw new Error(messages.escapes);
  }
  return containment.realPath;
}

export function artifactMediaType(relativePath: string): string | undefined {
  const ext = path.extname(relativePath).toLowerCase();
  switch (ext) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    default:
      return undefined;
  }
}

export type ClassifiedArtifactContent =
  | { kind: "image"; mimeType: string }
  | { kind: "utf8" }
  | { kind: "binary" };

export function classifyArtifactContent(
  relativePath: string,
  bytes: Buffer,
): ClassifiedArtifactContent {
  const mimeType = artifactMediaType(relativePath);
  if (mimeType !== undefined) {
    return { kind: "image", mimeType };
  }
  if (isUtf8(bytes)) {
    return { kind: "utf8" };
  }
  return { kind: "binary" };
}

/** The run is the owner's, and its workspace holds no file at this path. */
export class RunFileMissingError extends Error {}

function resolveRunArtifactFile(owner: OwnerScope, runId: string, relativePath: string) {
  return Effect.gen(function* () {
    yield* Effect.try({
      try: () => assertSafeRunId(runId),
      catch: existingError,
    });
    const runStore = yield* RunStoreService;
    yield* runStore.readRunMeta(owner, runId);
    const workspaceDir = yield* runStore.getWorkspaceDir(runId);
    return yield* Effect.tryPromise({
      try: () =>
        resolveContainedRelativePath(workspaceDir, relativePath, ARTIFACT_MESSAGES),
      catch: (cause) => {
        const error = existingError(cause);
        const missing = ARTIFACT_MESSAGES.notFound(relativePath);
        // ENOENT is the workspace itself being gone; its message would name a Host path.
        return error.message === missing || (error as NodeJS.ErrnoException).code === "ENOENT"
          ? new RunFileMissingError(missing)
          : error;
      },
    });
  });
}

export async function readRunArtifact(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  relativePath: string,
): Promise<string> {
  return runEffect(
    Effect.gen(function* () {
      const fileReal = yield* resolveRunArtifactFile(owner, runId, relativePath);
      return yield* Effect.tryPromise({
        try: () => readFile(fileReal, "utf8"),
        catch: existingError,
      });
    }).pipe(Effect.provide(runStoreFromInstance(store))),
  );
}

export async function readRunArtifactBytes(
  store: RunStore,
  owner: OwnerScope,
  runId: string,
  relativePath: string,
): Promise<Buffer> {
  return runEffect(
    Effect.gen(function* () {
      const fileReal = yield* resolveRunArtifactFile(owner, runId, relativePath);
      return yield* Effect.tryPromise({
        try: () => readFile(fileReal),
        catch: existingError,
      });
    }).pipe(Effect.provide(runStoreFromInstance(store))),
  );
}

/**
 * The run's file from its workspace, or, when it is gone from there, the published copy of that run's file.
 * The run is read as `owner` first, so another owner's run stays not found.
 */
export async function readRunArtifactOrPublished(
  store: RunStore,
  artifacts: ArtifactStorePort | undefined,
  owner: OwnerScope,
  runId: string,
  relativePath: string,
): Promise<Buffer> {
  try {
    return await readRunArtifactBytes(store, owner, runId, relativePath);
  } catch (error) {
    if (!(error instanceof RunFileMissingError) || artifacts === undefined) throw error;
    const copy = await readRunPublishedFile(artifacts, owner, runId, path.posix.normalize(relativePath));
    if (copy === undefined) throw error;
    return copy;
  }
}

/** The published files among `paths` that the run's workspace no longer holds. */
export async function missingRunFiles(store: RunStore, runId: string, paths: readonly string[]): Promise<string[]> {
  const workspaceDir = store.getWorkspaceDir(runId);
  const missing: string[] = [];
  for (const relative of paths) {
    try {
      await stat(path.join(workspaceDir, relative));
    } catch {
      missing.push(relative);
    }
  }
  return missing;
}

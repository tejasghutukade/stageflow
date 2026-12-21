import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import { TOOL_OUTPUT_ARTIFACT_DIR } from "../agent/toolOutputSpill.js";
import { WORKSPACE_CATALOG_ID } from "../project/workspaceCatalog.js";
import { acceptArtifactListedPath } from "../runtime/artifactPath.js";
import { indexedExpiresAt } from "../runstore/indexedExpiry.js";
import type { RunStore } from "../runstore/port.js";
import { attemptArtifactsDir } from "../runstore/workspaceLayout.js";
import {
  assertSafeRelativePath,
  PATH_DENIED_MESSAGE,
  resolveContainedRelativePath,
} from "../runread/readArtifact.js";
import type { StageEnvelope } from "../types/envelope.js";
import type { CatalogRoot } from "../config/resolveCatalogRoots.js";
import { contentTypeForKind, inferStaticKind } from "./kinds.js";
import { artifactSearchBodyKind, extractSearchBody, readBoundedSearchFile } from "./search.js";
import type { ArtifactStorePort, IndexedWriteRow } from "./storePort.js";
import {
  ArtifactKeyError,
  artifactIdFromRelative,
  artifactStorageKey,
  stageOwnerKey,
} from "./keys.js";
import { canonicalProjectWireId, catalogRootsForArtifacts } from "./projectScope.js";
import type { OwnerScope } from "../owner/ownerScope.js";

/** Files larger than this are indexed with content_hash null. */
export const ARTIFACT_HASH_MAX_BYTES = 64 * 1024 * 1024;

const ARTIFACT_MESSAGES = {
  relativeRequired: "path must be relative to the run workspace",
  escapes: "path escapes the run workspace",
  notFound: (relativePath: string) => `Artifact not found: ${relativePath}`,
  denied: PATH_DENIED_MESSAGE,
};

let hashMaxBytes = ARTIFACT_HASH_MAX_BYTES;

export function setArtifactHashMaxBytesForTests(bytes: number | undefined): void {
  hashMaxBytes = bytes ?? ARTIFACT_HASH_MAX_BYTES;
}

type PreparedArtifact = IndexedWriteRow;

function exclusionReason(relativePath: string): string | undefined {
  let segments: string[];
  try {
    segments = assertSafeRelativePath(relativePath, ARTIFACT_MESSAGES);
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  if (segments.some((segment) => segment === TOOL_OUTPUT_ARTIFACT_DIR)) return "tool-output";
  return undefined;
}

function capTitle(value: string): string {
  return value.length > 120 ? value.slice(0, 120) : value;
}

export function titlesForDeliverables(relativePaths: readonly string[]): string[] {
  const posix = relativePaths.map((relative) => relative.replace(/\\/g, "/"));
  const bases = posix.map((value) => path.posix.basename(value));
  const baseCount = new Map<string, number>();
  for (const base of bases) baseCount.set(base, (baseCount.get(base) ?? 0) + 1);
  const titled = posix.map((value, index) => {
    const base = bases[index] ?? value;
    if ((baseCount.get(base) ?? 0) <= 1) return capTitle(base);
    const parent = path.posix.basename(path.posix.dirname(value));
    if (parent.length > 0 && parent !== ".") return capTitle(`${parent}/${base}`);
    return capTitle(value);
  });
  const titleCount = new Map<string, number>();
  for (const title of titled) titleCount.set(title, (titleCount.get(title) ?? 0) + 1);
  return titled.map((title, index) =>
    (titleCount.get(title) ?? 0) <= 1 ? title : capTitle(posix[index] ?? title),
  );
}

function storedProjectValue(projectRoot: string | null, roots: readonly CatalogRoot[]): string {
  const trimmed = projectRoot?.trim() ?? "";
  if (trimmed.length > 0) return trimmed;
  return roots.find((root) => root.kind === "workspace")?.project_root ?? WORKSPACE_CATALOG_ID;
}

async function sizeAndHash(absolute: string): Promise<{ size: number; hash: string | null }> {
  const info = await stat(absolute);
  if (info.size > hashMaxBytes) return { size: info.size, hash: null };
  const digest = createHash("sha256");
  await pipeline(createReadStream(absolute), digest);
  return { size: info.size, hash: digest.digest("hex") };
}

export async function indexDeclaredDeliverables(input: {
  artifacts: ArtifactStorePort;
  store: RunStore;
  owner: OwnerScope;
  runId: string;
  stageId: string;
  attempt: number;
  envelope: StageEnvelope;
}): Promise<void> {
  const { owner } = input;
  const identity = await input.store.readRunIdentity(owner, input.runId);
  if (identity === undefined) return;
  if (input.envelope.status !== "success" || input.envelope.artifacts.length === 0) {
    await input.artifacts.clearIndexedAttempt(owner, {
      runId: input.runId,
      stageId: input.stageId,
      attempt: input.attempt,
    });
    return;
  }
  const run = {
    pipeline_id: identity.pipelineId,
    project_root: identity.projectRoot,
    status: identity.status,
    finished_at: identity.finishedAt,
  };
  let ownerKey: string;
  try {
    ownerKey = stageOwnerKey(run.pipeline_id, input.stageId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Artifact index skipped ${input.runId}/${input.stageId}: ${message}`);
    return;
  }
  const roots = await catalogRootsForArtifacts(input.store, owner);
  const project = canonicalProjectWireId(storedProjectValue(run.project_root, roots), roots);
  if (project.id.includes("::")) {
    console.error(
      `Artifact index skipped ${input.runId}/${input.stageId}: project id must not contain "::"`,
    );
    return;
  }
  const workspaceDir = input.store.getWorkspaceDir(input.runId);
  const artifactsDir = attemptArtifactsDir(workspaceDir, input.stageId, input.attempt);
  const now = new Date().toISOString();
  const expires = indexedExpiresAt(run.status, run.finished_at);
  const prepared: PreparedArtifact[] = [];

  for (const listed of input.envelope.artifacts) {
    try {
      const one = await prepareOne({
        listed,
        stageId: input.stageId,
        attempt: input.attempt,
        artifactsDir,
        ownerKey,
        projectId: project.id,
      });
      if (one) prepared.push(one);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`Artifact index skipped ${input.runId}/${input.stageId} ${listed}: ${message}`);
    }
  }

  const titles = titlesForDeliverables(prepared.map((row) => row.relative));
  prepared.forEach((row, index) => {
    row.title = titles[index] ?? row.title;
  });

  await input.artifacts.writeIndexedAttempt(owner, {
    runId: input.runId,
    stageId: input.stageId,
    attempt: input.attempt,
    rows: prepared,
    pipelineId: run.pipeline_id,
    projectId: project.id,
    now,
    expiresAt: expires,
  });
}

async function prepareOne(input: {
  listed: string;
  stageId: string;
  attempt: number;
  artifactsDir: string;
  ownerKey: string;
  projectId: string;
}): Promise<PreparedArtifact | undefined> {
  const accepted = acceptArtifactListedPath(input.listed, {
    kind: "current_attempt",
    stageId: input.stageId,
    attempt: input.attempt,
  });
  if (accepted === undefined) return undefined;
  const relative = accepted.relative.replace(/\\/g, "/");
  if (exclusionReason(relative) !== undefined) return undefined;
  let id: string;
  try {
    id = artifactIdFromRelative(relative);
  } catch (error) {
    if (error instanceof ArtifactKeyError) return undefined;
    throw error;
  }
  const absolute = await resolveContainedRelativePath(input.artifactsDir, relative, ARTIFACT_MESSAGES);
  const { size, hash } = await sizeAndHash(absolute);
  const kind = inferStaticKind(relative);
  let body = "";
  let bodyIncomplete = false;
  if (artifactSearchBodyKind(kind)) {
    try {
      body = extractSearchBody(kind, await readBoundedSearchFile(absolute));
    } catch (error) {
      bodyIncomplete = true;
      console.error(
        `artifact search: body read failed for ${relative}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  return {
    id,
    title: path.posix.basename(relative),
    relative,
    kind,
    contentType: contentTypeForKind(kind, relative),
    size,
    hash,
    key: artifactStorageKey(input.projectId, input.ownerKey, id),
    body,
    bodyIncomplete,
  };
}

/**
 * `store` with the artifacts each success envelope declares indexed as it is written, for a run store that does not
 * index them itself (any store but the SQLite one, which calls `indexDeclaredDeliverables` in `writeEnvelope`). The
 * Host wraps an injected run store with it, so every store gets the run's deliverables in the Artifacts list.
 */
export function withDeclaredArtifactIndex(store: RunStore, artifacts: () => ArtifactStorePort | undefined): RunStore {
  return new Proxy(store, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (prop !== "writeEnvelope" || typeof value !== "function") {
        return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      }
      const writeEnvelope = value as RunStore["writeEnvelope"];
      return async (...args: Parameters<RunStore["writeEnvelope"]>): Promise<void> => {
        await writeEnvelope.apply(target, args);
        const index = artifacts();
        if (index === undefined) return;
        const [owner, runId, stageId, envelope, options] = args;
        try {
          await indexDeclaredDeliverables({ owner, artifacts: index, store: target, runId, stageId, attempt: options?.attempt ?? 1, envelope });
        } catch (error) {
          // As on SQLite: a deliverable that cannot be indexed never fails the stage.
          console.error(`Artifact index failed for ${runId}/${stageId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      };
    },
  });
}

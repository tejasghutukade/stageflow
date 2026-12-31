import { getRequestOwner } from "../owner/context.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { isHtmlContentPath, STATIC_HTML_CONTENT_SECURITY_POLICY } from "../artifacts/content.js";
import { artifactMediaType, classifyArtifactContent, missingRunFiles, readRunArtifactOrPublished } from "../runread/readArtifact.js";
import { listRunPublishedFiles } from "../artifacts/runFiles.js";
import { getRunDiff, listCheckoutChanges, readCheckoutFileBytes } from "../runread/checkout.js";
import { readStageVerificationHistory } from "../runstore/verificationHistory.js";
import { projectWaitingGates } from "../runread/waitingGates.js";
import { hostArtifactStore } from "../runstore/createStore.js";
import type { ArtifactStorePort } from "../artifacts/storePort.js";
import { buildRunExportPayload, runDetailWithRedactedManifest } from "../runstore/exportRunPayload.js";
import { buildDebugBundle } from "../runstore/debugBundle.js";
import { publishedArtifactsForRun } from "../artifacts/sessionPublish.js";
import type { RunStore } from "../runstore/port.js";
import { readRunCatalogSnapshot } from "../runread/runCatalogSnapshot.js";
import { redactString } from "../logging/redact.js";
import { getNamedSecrets } from "../logging/namedSecrets.js";
import { mapStoreLookupError } from "./operatorResults.js";
import type { ListRunsFilter, RunStatus } from "../runstore/port.js";
import { runsGetCall, type Json, decodePathSegment } from "./routeSupport.js";

/** Lists a stage's published files that its workspace lost, so the run detail still names them. */
async function withLostStageFiles<T extends { stages?: Array<{ stage_id: string; artifacts?: string[] }> }>(
  store: RunStore,
  artifacts: ArtifactStorePort | undefined,
  runId: string,
  detail: T,
): Promise<T> {
  if (!artifacts || !Array.isArray(detail.stages)) return detail;
  try {
    const files = await listRunPublishedFiles(artifacts, getRequestOwner(), runId);
    if (files.length === 0) return detail;
    const lost = new Set(await missingRunFiles(store, runId, files.map((file) => file.path)));
    return {
      ...detail,
      stages: detail.stages.map((stage) => {
        const listed = stage.artifacts ?? [];
        const extra = files
          .filter((file) => file.stage_id === stage.stage_id && lost.has(file.path) && !listed.includes(file.path))
          .map((file) => file.path);
        return extra.length > 0 ? { ...stage, artifacts: [...listed, ...extra].sort() } : stage;
      }),
    };
  } catch {
    return detail;
  }
}

async function withPublishedStageArtifacts<T extends { stages?: Array<{ stage_id: string }> }>(
  store: RunStore,
  artifacts: ArtifactStorePort | undefined,
  runId: string,
  detail: T,
): Promise<T> {
  if (!artifacts || !Array.isArray(detail.stages)) return detail;
  try {
    const grouped = await publishedArtifactsForRun({ artifacts, runs: store }, getRequestOwner(), runId);
    if (grouped.size === 0) return detail;
    return {
      ...detail,
      stages: detail.stages.map((stage) => {
        const published = grouped.get(stage.stage_id);
        return published && published.length > 0 ? { ...stage, published_artifacts: published } : stage;
      }),
    };
  } catch {
    return detail;
  }
}

function textPlain(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

export async function handleRunReadRoutes(
  method: string,
  pathname: string,
  url: URL,
  deps: { store: RunStore; artifacts?: ArtifactStorePort; cwd: string },
  res: ServerResponse,
  json: Json,
): Promise<boolean> {
  const { store, cwd } = deps;
  if (method === "GET" && pathname === "/api/runs") {
    const filter: ListRunsFilter = {};
    const status = url.searchParams.get("status");
    const since = url.searchParams.get("since");
    const pipeline = url.searchParams.get("pipeline");
    const callerId = url.searchParams.get("caller_id");
    if (status !== null) filter.status = status as RunStatus;
    if (since !== null) filter.since = since;
    if (pipeline !== null) filter.pipeline = pipeline;
    if (callerId !== null) filter.caller_id = callerId;
    const origin = url.searchParams.get("origin");
    if (origin === "eval" || origin === "any") filter.origin = origin;
    json(res, 200, {
      runs: await runsGetCall(() =>
        store.listRuns(getRequestOwner(), filter),
      ),
    });
    return true;
  }

  if (method === "GET" && pathname === "/api/waiting") {
    const runId = url.searchParams.get("run") ?? undefined;
    const projectRoot = url.searchParams.get("project_root") ?? undefined;
    json(res, 200, {
      waiting: await runsGetCall(() =>
        projectWaitingGates(store, getRequestOwner(), { runId, projectRoot }),
      ),
    });
    return true;
  }

  const artifactMatch = pathname.match(/^\/api\/runs\/([^/]+)\/artifact$/);
  if (method === "GET" && artifactMatch) {
    const runId = decodePathSegment(artifactMatch[1] ?? "");
    const artifactPath = url.searchParams.get("path");
    if (artifactPath === null || artifactPath.trim().length === 0) {
      json(res, 400, { error: "path query parameter is required" });
      return true;
    }
    try {
      const mediaType = artifactMediaType(artifactPath);
      const bytes = await runsGetCall(() =>
        readRunArtifactOrPublished(store, deps.artifacts ?? hostArtifactStore(store), getRequestOwner(), runId, artifactPath),
      );
      if (mediaType !== undefined) {
        res.writeHead(200, {
          "Content-Type": mediaType,
          "Content-Length": bytes.length,
        });
        res.end(bytes);
      } else {
        const content = bytes.toString("utf8");
        if (isHtmlContentPath(artifactPath)) {
          res.writeHead(200, {
            "Content-Type": "text/plain; charset=utf-8",
            "Content-Length": Buffer.byteLength(content),
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": STATIC_HTML_CONTENT_SECURITY_POLICY,
          });
          res.end(content);
        } else {
          textPlain(res, 200, content);
        }
      }
    } catch (err) {
      const mapped = mapStoreLookupError(err, { policy: "artifact" });
      const status = mapped.kind === "denied" ? 403 : mapped.status;
      json(res, status, { error: mapped.error });
    }
    return true;
  }

  const changesMatch = pathname.match(/^\/api\/runs\/([^/]+)\/changes$/);
  if (method === "GET" && changesMatch) {
    const runId = decodePathSegment(changesMatch[1] ?? "");
    try {
      const result = await runsGetCall(() => listCheckoutChanges(store, getRequestOwner(), runId));
      if (!result.ok) {
        json(res, result.status, {
          error: result.error,
          code: result.code,
        });
        return true;
      }
      json(res, 200, {
        runId,
        changes: result.changes,
        truncated: result.truncated,
      });
    } catch (err) {
      const mapped = mapStoreLookupError(err, { policy: "run" });
      json(res, mapped.status, { error: mapped.error });
    }
    return true;
  }

  const diffMatch = pathname.match(/^\/api\/runs\/([^/]+)\/diff$/);
  if (method === "GET" && diffMatch) {
    const runId = decodePathSegment(diffMatch[1] ?? "");
    const modeParam = url.searchParams.get("mode");
    const mode =
      modeParam === "patch" || modeParam === "stat" ? modeParam : undefined;
    const filterPath = url.searchParams.get("path") ?? undefined;
    const maxBytesRaw = url.searchParams.get("maxBytes");
    const maxBytes =
      maxBytesRaw !== null && maxBytesRaw.trim() !== ""
        ? Number(maxBytesRaw)
        : undefined;
    try {
      const result = await runsGetCall(() => getRunDiff(store, getRequestOwner(), runId, {
        mode,
        path: filterPath ?? undefined,
        maxBytes:
          maxBytes !== undefined && Number.isFinite(maxBytes)
            ? maxBytes
            : undefined,
      }));
      if (!result.ok) {
        json(res, result.status, {
          error: result.error,
          code: result.code,
        });
        return true;
      }
      json(res, 200, {
        runId,
        mode: result.mode,
        base_sha: result.base_sha,
        base_source: result.base_source,
        content: result.content,
        truncated: result.truncated,
        untracked: result.untracked,
      });
    } catch (err) {
      const mapped = mapStoreLookupError(err, { policy: "run" });
      json(res, mapped.status, { error: mapped.error });
    }
    return true;
  }

  const checkoutFileMatch = pathname.match(/^\/api\/runs\/([^/]+)\/file$/);
  if (method === "GET" && checkoutFileMatch) {
    const runId = decodePathSegment(checkoutFileMatch[1] ?? "");
    const filePath = url.searchParams.get("path");
    if (filePath === null || filePath.trim().length === 0) {
      json(res, 400, { error: "path query parameter is required" });
      return true;
    }
    try {
      const result = await runsGetCall(() => readCheckoutFileBytes(store, getRequestOwner(), runId, filePath));
      if (!result.ok) {
        json(res, result.status, {
          error: result.error,
          code: result.code,
        });
        return true;
      }
      const mediaType = artifactMediaType(filePath);
      if (mediaType !== undefined) {
        res.writeHead(200, {
          "Content-Type": mediaType,
          "Content-Length": result.bytes.length,
        });
        res.end(result.bytes);
      } else {
        const classified = classifyArtifactContent(filePath, result.bytes);
        if (classified.kind !== "utf8") {
          json(res, 400, {
            error: "Checkout file is not valid UTF-8 text",
          });
          return true;
        }
        textPlain(res, 200, result.bytes.toString("utf8"));
      }
    } catch (err) {
      const mapped = mapStoreLookupError(err, { policy: "artifact" });
      const status = mapped.kind === "denied" ? 403 : mapped.status;
      json(res, status, { error: mapped.error });
    }
    return true;
  }

  const verificationMatch = pathname.match(
    /^\/api\/runs\/([^/]+)\/stages\/([^/]+)\/verification$/,
  );
  if (method === "GET" && verificationMatch) {
    const runId = decodePathSegment(verificationMatch[1] ?? "");
    const stageId = decodePathSegment(verificationMatch[2] ?? "");
    try {
      json(res, 200, await runsGetCall(() => readStageVerificationHistory(store, getRequestOwner(), runId, stageId)));
    } catch (err) {
      const mapped = mapStoreLookupError(err, { policy: "run" });
      json(res, mapped.status, { error: mapped.error });
    }
    return true;
  }

  const catalogSnapshotMatch = pathname.match(/^\/api\/runs\/([^/]+)\/catalog-snapshot$/);
  if (method === "GET" && catalogSnapshotMatch) {
    const runId = decodePathSegment(catalogSnapshotMatch[1] ?? "");
    try {
      const snapshot = await runsGetCall(() =>
        readRunCatalogSnapshot(store, getRequestOwner(), runId, { bootCwd: cwd }),
      );
      if (!snapshot.ok) {
        json(res, snapshot.status, { error: snapshot.error, code: snapshot.code });
        return true;
      }
      const namedSecrets = getNamedSecrets();
      json(res, 200, {
        ...snapshot,
        files: snapshot.files.map((file) => ({ ...file, content: redactString(file.content, { namedSecrets }) })),
      });
    } catch (err) {
      const mapped = mapStoreLookupError(err, { policy: "run" });
      json(res, mapped.status, { error: mapped.error });
    }
    return true;
  }

  const exportMatch = pathname.match(/^\/api\/runs\/([^/]+)\/export$/);
  if (method === "GET" && exportMatch) {
    const runId = decodePathSegment(exportMatch[1] ?? "");
    try {
      const detail = await runsGetCall(() => store.readRun(getRequestOwner(), runId));
      json(res, 200, buildRunExportPayload(detail));
    } catch (err) {
      const mapped = mapStoreLookupError(err, { policy: "run" });
      json(res, mapped.status, { error: mapped.error });
    }
    return true;
  }

  const debugBundleMatch = pathname.match(
    /^\/api\/runs\/([^/]+)\/debug-bundle$/,
  );
  if (method === "GET" && debugBundleMatch) {
    const runId = decodePathSegment(debugBundleMatch[1] ?? "");
    try {
      json(res, 200, await runsGetCall(() => buildDebugBundle(store, getRequestOwner(), runId)));
    } catch (err) {
      const mapped = mapStoreLookupError(err, { policy: "run" });
      json(res, mapped.status, { error: mapped.error });
    }
    return true;
  }

  if (method === "GET" && pathname.startsWith("/api/runs/")) {
    const rest = pathname.slice("/api/runs/".length);
    if (rest && !rest.includes("/")) {
      try {
        const detail = await runsGetCall(() => store.readRun(getRequestOwner(), decodePathSegment(rest)));
        const runId = decodePathSegment(rest);
        const artifacts = deps.artifacts ?? hostArtifactStore(store);
        const listed = await withLostStageFiles(store, artifacts, runId, runDetailWithRedactedManifest(detail));
        json(res, 200, await withPublishedStageArtifacts(store, artifacts, runId, listed));
      } catch (err) {
        const mapped = mapStoreLookupError(err, { policy: "run" });
        json(res, 404, { error: mapped.error });
      }
      return true;
    }
  }

  return false;
}

import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { BackupError, createBackup } from "../runstore/backup.js";
import { RestoreError, resolveBackupNameForRestore, stageRestoreForBoot } from "../runstore/restore.js";
import { iterateExportNdjson } from "../cli/exportAllCommand.js";
import { parseShutdownGraceMs } from "./shutdown.js";
import { globalStageflowHome } from "../project/globalHome.js";
import type { RunStore } from "../runstore/port.js";
import { handleArchiveRoutes, type ArchiveSlot } from "./archiveRoutes.js";
import { type ShutdownController } from "./shutdown.js";
import { writeAudit } from "../logging/audit.js";
import { callerIdFromRequestAuth, getRequestAuth } from "./requestAuthContext.js";
import { runsGetCall, readJsonBody, type Json } from "./routeSupport.js";
import type { Logger } from "../logging/logger.js";
import { getRequestOwner } from "../owner/context.js";

export async function handleHostDataRoutes(
  req: IncomingMessage,
  method: string,
  pathname: string,
  url: URL,
  deps: { store: RunStore; archiveSlot: ArchiveSlot; getShutdown?: () => ShutdownController | undefined; auditLog: Logger },
  res: ServerResponse,
  json: Json,
): Promise<boolean> {
  const { store, archiveSlot, getShutdown, auditLog } = deps;
  if (method === "POST" && pathname === "/api/backup") {
    const body = (await runsGetCall(() => readJsonBody(req))) as {
      out?: unknown;
      db_only?: unknown;
      no_credentials?: unknown;
      include_a2a_artifacts?: unknown;
    };
    const callerId = callerIdFromRequestAuth();
    try {
      const result = await runsGetCall(() => createBackup({
        store,
        homeDir: globalStageflowHome(),
        outPath: typeof body.out === "string" ? body.out : undefined,
        dbOnly: body.db_only === true,
        noCredentials: body.no_credentials === true,
        includeA2aArtifacts: body.include_a2a_artifacts === true,
      }));
      writeAudit(auditLog, {
        caller_id: callerId,
        surface: getRequestAuth()?.surface ?? "rest",
        action: "backup",
        outcome: "ok",
      });
      json(res, 200, result);
    } catch (err) {
      if (err instanceof BackupError) {
        writeAudit(auditLog, {
          caller_id: callerId,
          surface: getRequestAuth()?.surface ?? "rest",
          action: "backup",
          outcome: "error",
          error_code: err.code,
        });
        const status =
          err.code === "backup_insufficient_disk" ? 507 : 400;
        json(res, status, { error: err.message, code: err.code });
        return true;
      }
      throw err;
    }
    return true;
  }

  if (pathname === "/api/archive" || pathname.startsWith("/api/archive/")) {
    const callerId = callerIdFromRequestAuth();
    const audit = (outcome: "ok" | "error", errorCode?: string): void =>
      writeAudit(auditLog, {
        caller_id: callerId,
        surface: getRequestAuth()?.surface ?? "rest",
        action: "archive",
        outcome,
        ...(errorCode !== undefined ? { error_code: errorCode } : {}),
      });
    if (
      await runsGetCall(() =>
        handleArchiveRoutes(
          req,
          method,
          pathname,
          { store, homeDir: globalStageflowHome(), audit, slot: archiveSlot },
          res,
          json,
        ),
      )
    )
      return true;
  }

  if (method === "POST" && pathname === "/api/restore") {
    const body = (await runsGetCall(() => readJsonBody(req))) as {
      backup?: unknown;
      path?: unknown;
    };
    const backupName =
      typeof body.backup === "string"
        ? body.backup
        : typeof body.path === "string"
          ? body.path
          : undefined;
    if (backupName === undefined) {
      json(res, 400, {
        error: "body.backup (backup name under backups/) is required",
        code: "restore_not_found",
      });
      return true;
    }
    const callerId = callerIdFromRequestAuth();
    try {
      const archivePath = await runsGetCall(() => resolveBackupNameForRestore(
        path.basename(backupName),
        globalStageflowHome(),
      ));
      const graceMs = parseShutdownGraceMs();
      const staged = await runsGetCall(() => stageRestoreForBoot({
        archivePath,
        homeDir: globalStageflowHome(),
        graceMs,
      }));
      writeAudit(auditLog, {
        caller_id: callerId,
        surface: getRequestAuth()?.surface ?? "rest",
        action: "restore",
        outcome: "ok",
      });
      json(res, 202, {
        ok: true,
        staged: staged.stagedPath,
        drain_deadline: staged.marker.drain_deadline,
      });
      const shutdown = getShutdown?.();
      if (shutdown !== undefined) {
        void shutdown.beginDrain();
      }
    } catch (err) {
      if (err instanceof RestoreError || err instanceof BackupError) {
        const notFound = err.code === "backup_not_found";
        writeAudit(auditLog, {
          caller_id: callerId,
          surface: getRequestAuth()?.surface ?? "rest",
          action: "restore",
          outcome: "error",
          error_code: err.code,
        });
        json(res, notFound ? 404 : 400, {
          error: err.message,
          code: notFound ? "restore_not_found" : err.code,
        });
        return true;
      }
      throw err;
    }
    return true;
  }

  if (method === "GET" && pathname === "/api/export") {
    const filter: {
      status?: import("../runstore/port.js").RunStatus;
      since?: string;
      pipeline?: string;
      caller_id?: string;
    } = {};
    const status = url.searchParams.get("status");
    const since = url.searchParams.get("since");
    const pipeline = url.searchParams.get("pipeline");
    const callerId = url.searchParams.get("caller_id");
    if (status) filter.status = status as import("../runstore/port.js").RunStatus;
    if (since) filter.since = since;
    if (pipeline) filter.pipeline = pipeline;
    if (callerId) filter.caller_id = callerId;
    res.writeHead(200, {
      "Content-Type": "application/x-ndjson; charset=utf-8",
    });
    try {
      for await (const line of iterateExportNdjson({
        store,
        owner: getRequestOwner(),
        filter: Object.keys(filter).length > 0 ? filter : undefined,
      })) {
        if (req.aborted || res.writableEnded || res.destroyed) {
          break;
        }
        if (!res.write(line)) {
          await new Promise<void>((resolve) => res.once("drain", resolve));
        }
      }
      if (!res.writableEnded && !res.destroyed) {
        res.end();
      }
    } catch (err) {
      if (res.headersSent) {
        res.destroy(err instanceof Error ? err : new Error(String(err)));
      } else {
        throw err;
      }
    }
    return true;
  }

  return false;
}

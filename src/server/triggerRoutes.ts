import { createHash } from "node:crypto";
import { placed, placeTrigger } from "../config/hostPlacement.js";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import { callerMay, insufficientScopeBody } from "../owner/access.js";
import { getRequestOwner, runWithOwner } from "../owner/context.js";
import type { OwnerRoots } from "../agents/ownerRoots.js";
import {
  INBOUND_EVENT_STALE_AFTER_MS,
  type InboundEventStore,
} from "../inbound/inboundEventStore.js";
import { webhookDedupeKey } from "../inbound/webhookDedupeKey.js";
import { sleepWithSignal } from "../effect/time.js";
import { fireTrigger } from "../runtime/triggerRunner.js";
import { acceptWebhook } from "../runtime/webhookAccept.js";
import { mapStartFailure } from "./operatorResults.js";
import { writeAudit } from "../logging/audit.js";
import { defaultSecretStore } from "../channels/registry.js";
import type { SecretReader } from "../channels/secretStore.js";
import type { SecretWriter } from "../channels/connectionEdits.js";
import {
  applyTriggerSecret,
  eventWithStoreSecretRef,
  parseTriggerSecretBody,
  triggerSecretIsSet,
} from "../config/triggerSecretEdit.js";
import type { Logger } from "../logging/logger.js";
import {
  callerIdFromRequestAuth,
  getRequestAuth,
} from "./requestAuthContext.js";
import type { RunManager, StartRunResult } from "../runtime/runManager.js";
import type { RunStore } from "../runstore/port.js";
import {
  findCatalogTrigger,
  loadCatalogTriggers,
  triggerStoreId,
  type TriggerListItem,
} from "../config/triggerCatalog.js";
import { createTrigger, parseCreateTriggerBody } from "../config/createTrigger.js";
import {
  parsePatchTriggerBody,
  parsePutTriggerBody,
  updateTriggerDefinition,
  updateTriggerEnabled,
  projectRootFilterFromBody,
} from "../config/updateTrigger.js";
import {
  readTriggerAdapterStatus,
  type TriggerAdapterStatus,
} from "../config/triggerAdapterStatus.js";
import {
  CatalogPathError,
  catalogPathErrorBody,
  resolveWritableCatalogRoot,
} from "../config/catalogRelativePath.js";
import { resolveStageflowContext } from "../project/resolveStageflowContext.js";
import { catalogContextFromStageflow } from "../config/resolveCatalogContext.js";
import { getCatalogScanPaths } from "../config/browseCatalog.js";
import { coerceTaskFile } from "../config/loadTask.js";
import type { TaskFile } from "../types/task.js";
import { decodePathSegment, HttpBodyError } from "./routeSupport.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { CatalogDefinitionService } from "../catalog/definitionService.js";
import { syncCatalogRoots, writeCatalogRoot, writeCatalogTrigger } from "../catalog/syncCatalogRoots.js";
export type { TriggerListItem } from "../config/triggerCatalog.js";
export type { TriggerAdapterStatus } from "../config/triggerAdapterStatus.js";

async function runIdForDispatchKey(store: RunStore, owner: OwnerScope, dispatchKey: string | undefined): Promise<string | undefined> {
  if (dispatchKey === undefined) return undefined;
  const existing = await triggerCall(async () => store.findRunByDispatchKey?.(owner, dispatchKey));
  return existing?.runId;
}

/** How long a second delivery waits for an in-flight start before answering 202. */
const WEBHOOK_IN_PROGRESS_WAIT_MS = 15_000;

function firedBody(result: Extract<StartRunResult, { ok: true }>): Record<string, unknown> {
  return {
    fired: true,
    runId: result.runId,
    ...(result.queued === true
      ? {
          queued: true,
          queuePosition: result.queuePosition,
          ...(result.queuedCode !== undefined ? { queuedCode: result.queuedCode } : {}),
        }
      : {}),
  };
}

function triggerCall<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error =>
        cause instanceof CatalogPathError
          ? cause
          : cause instanceof Error
            ? cause
            : new Error(String(cause)),
    }),
  );
}

async function enrichTriggerListItem(
  item: TriggerListItem,
  store: RunStore,
  secrets: SecretReader,
): Promise<TriggerListItem & { adapter_status: TriggerAdapterStatus; secret_set: boolean }> {
  const adapter_status = await triggerCall(() => readTriggerAdapterStatus(item, store, getRequestOwner()));
  return { ...item, adapter_status, secret_set: await triggerSecretIsSet(item, secrets) };
}

function resolveListedTrigger(
  items: TriggerListItem[],
  id: string,
  projectRootWire?: string,
):
  | TriggerListItem
  | { error: string; status: 404 | 409; project_roots?: string[] } {
  if (projectRootWire) {
    const found = items.find(
      (item) => item.id === id && item.project_root === projectRootWire,
    );
    if (!found) {
      return { error: `Trigger not found: ${id}`, status: 404 };
    }
    return found;
  }
  const matches = items.filter((item) => item.id === id);
  if (matches.length === 0) {
    return { error: `Trigger not found: ${id}`, status: 404 };
  }
  if (matches.length > 1) {
    return {
      error: `Trigger id is ambiguous across catalog roots: ${id}`,
      status: 409,
      project_roots: [...new Set(matches.map((m) => m.project_root))].sort((a, b) =>
        a.localeCompare(b),
      ),
    };
  }
  return matches[0]!;
}

export type TriggerRoutesCtx = {
  cwd: string;
  manager: RunManager;
  store: RunStore;
  json: (res: ServerResponse, status: number, body: unknown) => void;
  readJsonBody: (req: IncomingMessage) => Promise<unknown>;
  readRawBody: (req: IncomingMessage) => Promise<Buffer>;
  auditLog: Logger;
  /** Secrets of the request's owner. A webhook reads those of the trigger's owner: give a store that follows the current owner. */
  secrets?: SecretReader & SecretWriter;
  inboundEvents?: InboundEventStore;
  /**
   * Who owns each project root. With it a webhook fires as the owner of the trigger's root, whoever the request
   * names, and a trigger in a shared catalog root (nobody's) is not fired by a webhook.
   */
  ownerRoots?: Pick<OwnerRoots, "ownerOf">;
  catalogDefinitions?: CatalogDefinitionService;
};

export async function handleTriggerRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: TriggerRoutesCtx,
): Promise<boolean> {
  const { cwd, manager, store, json, readJsonBody, readRawBody, auditLog } = ctx;
  const secrets = ctx.secrets ?? defaultSecretStore(getRequestOwner());
  const method = req.method ?? "GET";
  const pathname = new URL(req.url ?? "/", "http://localhost").pathname;

  // A webhook acts for the trigger's owner, not the request's, and its delivery should not wait for a sync.
  if ((pathname === "/api/triggers" || pathname.startsWith("/api/triggers/")) && !pathname.endsWith("/webhook")) {
    await triggerCall(() => syncCatalogRoots(ctx.catalogDefinitions, store, "triggers"));
  }

  if (method === "POST" && pathname === "/api/triggers") {
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    const writeRoot =
      body !== null &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      typeof (body as { project_root?: unknown }).project_root === "string"
        ? (body as { project_root: string }).project_root
        : undefined;
    let triggerWriteRoot: string;
    try {
      const { wireRoot: selected } = await triggerCall(() =>
        resolveWritableCatalogRoot({ store, bootCwd: cwd }, writeRoot),
      );
      triggerWriteRoot = selected.path;
    } catch (err) {
      if (err instanceof CatalogPathError) {
        json(res, err.code === "catalog_root_read_only" ? 403 : 400, catalogPathErrorBody(err));
        return true;
      }
      throw err;
    }
    const filled = await triggerCall(() => placed(store, triggerWriteRoot, body, placeTrigger));
    let parsed = parseCreateTriggerBody(filled.ok ? filled.body : body);
    if ("ok" in parsed) {
      json(res, parsed.status, { error: parsed.error });
      return true;
    }
    const secretReq = parseTriggerSecretBody(body, false);
    if ("ok" in secretReq) {
      json(res, secretReq.status, { error: secretReq.error });
      return true;
    }
    if (secretReq.secret !== undefined) {
      if (!callerMay("manage")) {
        json(res, 403, insufficientScopeBody("manage"));
        return true;
      }
      const withRef = eventWithStoreSecretRef(parsed.kind, parsed.event, parsed.id);
      if (!withRef.ok) {
        json(res, withRef.status, { error: withRef.error });
        return true;
      }
      parsed = { ...parsed, event: withRef.event };
    }
    const createInput = parsed;
    const stageflowCtx = await triggerCall(() => resolveStageflowContext(triggerWriteRoot));
    if (stageflowCtx.manifestStatus !== "ok") {
      json(res, 400, {
        error: "Project root not found; initialize stageflow.yaml",
      });
      return true;
    }
    const callerId = callerIdFromRequestAuth();
    const result = await triggerCall(() =>
      applyTriggerSecret(secrets, createInput.id, secretReq, () =>
        writeCatalogRoot(ctx.catalogDefinitions, stageflowCtx.projectRoot, () =>
          createTrigger(stageflowCtx.projectRoot, createInput),
        ),
      ),
    );
    if (!result.ok) {
      writeAudit(auditLog, {
        caller_id: callerId,
        surface: getRequestAuth()?.surface ?? "rest",
        action: "trigger_create",
        outcome: "error",
      });
      json(res, result.status, { error: result.error });
      return true;
    }
    writeAudit(auditLog, {
      caller_id: callerId,
      surface: getRequestAuth()?.surface ?? "rest",
      action: "trigger_create",
      outcome: "ok",
    });
    json(res, 201, {
      ...result.trigger,
      secret_set: await triggerSecretIsSet(result.trigger, secrets),
      ...(result.warnings !== undefined && result.warnings.length > 0 ? { warnings: result.warnings } : {}),
    });
    return true;
  }

  if (method === "GET" && pathname === "/api/triggers") {
    const items = await triggerCall(() => loadCatalogTriggers({ store, bootCwd: cwd }));
    const triggers = await Promise.all(items.map((item) => enrichTriggerListItem(item, store, secrets)));
    json(res, 200, { triggers });
    return true;
  }

  const fireMatch = pathname.match(/^\/api\/triggers\/([^/]+)\/fire$/);
  if (method === "POST" && fireMatch) {
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
    }
    const rawTask =
      body !== null && typeof body === "object" && !Array.isArray(body)
        ? (body as { task?: unknown }).task
        : undefined;
    let task: TaskFile | undefined;
    if (rawTask !== undefined) {
      task = coerceTaskFile(rawTask);
      if (task === undefined) {
        json(res, 400, { error: "Invalid task: id and goal are required strings" });
        return true;
      }
    }
    const id = decodePathSegment(fireMatch[1] ?? "");
    const url = new URL(req.url ?? "/", "http://localhost");
    const projectRootWire = url.searchParams.get("project_root") ?? undefined;
    const callerId = callerIdFromRequestAuth();
    const result = await triggerCall(() =>
      fireTrigger(id, store, manager, {
        cwd,
        task,
        ...(projectRootWire ? { project_root: projectRootWire } : {}),
        owner: getRequestOwner(),
      }),
    );
    if (!result.ok) {
      writeAudit(auditLog, {
        caller_id: callerId,
        surface: getRequestAuth()?.surface ?? "rest",
        action: "trigger_fire",
        outcome: "error",
        error_code: result.code,
      });
      json(res, result.status ?? 500, mapStartFailure(result));
      return true;
    }
    writeAudit(auditLog, {
      caller_id: callerId,
      surface: getRequestAuth()?.surface ?? "rest",
      action: "trigger_fire",
      target_run_id: result.runId,
      outcome: "ok",
    });
    json(res, 202, {
      runId: result.runId,
      ...(result.queued === true
        ? {
            queued: true,
            queuePosition: result.queuePosition,
            ...(result.queuedCode !== undefined
              ? { queuedCode: result.queuedCode }
              : {}),
          }
        : {}),
    });
    return true;
  }

  const webhookMatch = pathname.match(/^\/api\/triggers\/([^/]+)\/webhook$/);
  if (method === "POST" && webhookMatch) {
    const id = decodePathSegment(webhookMatch[1] ?? "");
    const callerId = callerIdFromRequestAuth();

    const url = new URL(req.url ?? "/", "http://localhost");
    const projectRootWire = url.searchParams.get("project_root") ?? undefined;
    // A named root is looked up among its owner's roots, so a delivery reaches the trigger whoever the request names.
    const namedRootOwner =
      projectRootWire && ctx.ownerRoots ? await triggerCall(() => ctx.ownerRoots!.ownerOf(path.resolve(cwd, projectRootWire))) : undefined;
    const located = await triggerCall(() =>
      findCatalogTrigger({
        store,
        bootCwd: cwd,
        triggerId: id,
        ...(namedRootOwner ? { owner: namedRootOwner } : {}),
        ...(projectRootWire ? { projectRootFilter: projectRootWire } : {}),
      }),
    );
    // The trigger fires as the owner of its root. A shared catalog root is nobody's: its triggers are fired by hand.
    const triggerOwner = !located.ok
      ? undefined
      : ctx.ownerRoots
        ? await triggerCall(() => ctx.ownerRoots!.ownerOf(located.match.project_root))
        : getRequestOwner();
    if (located.ok && triggerOwner === undefined) {
      json(res, 404, { error: `Trigger not found: ${id}` });
      return true;
    }
    if (!located.ok) {
      if (located.status === 409 && located.code === "ambiguous_trigger") {
        json(res, located.status, {
          error: located.reason,
          code: located.code,
          project_roots: located.project_roots,
        });
      } else if (located.status === 400 && located.code === "unknown_project_root") {
        json(res, located.status, {
          error: located.reason,
          code: located.code,
        });
      } else {
        json(res, located.status, { error: located.reason });
      }
      return true;
    }
    const owner = triggerOwner!;
    const rawBody = await readRawBody(req);
    const accepted = await runWithOwner(owner, () =>
      acceptWebhook({
        trigger: located.match.definition,
        rawBody,
        headers: req.headers,
        env: process.env,
        secrets: ctx.secrets ?? defaultSecretStore(owner),
      }),
    );
    if (accepted.kind === "not_configured") {
      json(res, 400, { error: "this trigger has no webhook signing configured" });
      return true;
    }
    if (accepted.kind === "bad_signature") {
      writeAudit(auditLog, {
        caller_id: callerId,
        surface: "webhook",
        action: "trigger_webhook",
        outcome: "error",
        error_code: "webhook.signature_invalid",
      });
      json(res, 401, { error: "Invalid webhook signature" });
      return true;
    }
    if (accepted.kind === "bad_json") {
      json(res, 400, { error: accepted.error });
      return true;
    }
    if (accepted.kind === "no_match") {
      json(res, 200, { fired: false });
      return true;
    }

    const dedupe = webhookDedupeKey(req.headers);
    if (dedupe && "error" in dedupe) {
      json(res, 400, { error: dedupe.error });
      return true;
    }
    const webhookSource = triggerStoreId(located.match.project_root, located.match.definition.id);
    const dispatchKey =
      dedupe === undefined
        ? undefined
        : `webhook:${createHash("sha256").update(`${webhookSource}\n${dedupe.key}`).digest("hex")}`;
    const inbound = ctx.inboundEvents;

    if (dedupe && inbound) {
      const claimDelivery = () =>
        inbound.claim(owner, {
          source: `webhook:${webhookSource}`,
          dedupeKey: dedupe.key,
          receivedAt: new Date().toISOString(),
          staleAfterMs: INBOUND_EVENT_STALE_AFTER_MS,
        });
      let claim = await triggerCall(claimDelivery);
      const waitUntil = Date.now() + WEBHOOK_IN_PROGRESS_WAIT_MS;
      while (claim.status === "in_progress" && Date.now() < waitUntil) {
        await sleepWithSignal(50);
        claim = await triggerCall(claimDelivery);
      }
      if (claim.status === "duplicate") {
        const runId = claim.result?.runId ?? (await runIdForDispatchKey(store, owner, dispatchKey));
        json(res, 200, { fired: false, duplicate: true, ...(runId !== undefined ? { runId } : {}) });
        return true;
      }
      if (claim.status === "in_progress") {
        json(res, 202, { fired: false, duplicate: true, in_progress: true });
        return true;
      }
      try {
        const prior = await runIdForDispatchKey(store, owner, dispatchKey);
        if (prior !== undefined) {
          await triggerCall(() => inbound.complete(owner, claim.eventId, { runId: prior }));
          json(res, 200, { fired: false, duplicate: true, runId: prior });
          return true;
        }
        const result = await triggerCall(() =>
          fireTrigger(id, store, manager, {
            cwd,
            task: accepted.task,
            project_root: located.match.project_root,
            owner,
            ...(dispatchKey !== undefined ? { dispatchKey } : {}),
          }),
        );
        if (!result.ok) {
          await triggerCall(() =>
            inbound.complete(owner, claim.eventId, {
              fired: false,
              error_code: result.code ?? "trigger.fire_failed",
            }),
          );
          writeAudit(auditLog, {
            caller_id: callerId,
            surface: "webhook",
            action: "trigger_webhook",
            outcome: "error",
            error_code: result.code,
          });
          json(res, result.status ?? 500, mapStartFailure(result));
          return true;
        }
        await triggerCall(() => inbound.complete(owner, claim.eventId, { runId: result.runId }));
        writeAudit(auditLog, {
          caller_id: callerId,
          surface: "webhook",
          action: "trigger_webhook",
          target_run_id: result.runId,
          outcome: "ok",
        });
        json(res, 201, firedBody(result));
        return true;
      } catch (err) {
        await inbound.complete(owner, claim.eventId, {
          fired: false,
          error_code: "trigger.fire_failed",
        });
        throw err;
      }
    }

    const duplicateRunId = await runIdForDispatchKey(store, owner, dispatchKey);
    if (duplicateRunId !== undefined) {
      json(res, 200, { fired: false, duplicate: true, runId: duplicateRunId });
      return true;
    }
    const result = await triggerCall(() =>
      fireTrigger(id, store, manager, {
        cwd,
        task: accepted.task,
        project_root: located.match.project_root,
        owner,
        ...(dispatchKey !== undefined ? { dispatchKey } : {}),
      }),
    );
    if (!result.ok) {
      writeAudit(auditLog, {
        caller_id: callerId,
        surface: "webhook",
        action: "trigger_webhook",
        outcome: "error",
        error_code: result.code,
      });
      json(res, result.status ?? 500, mapStartFailure(result));
      return true;
    }
    writeAudit(auditLog, {
      caller_id: callerId,
      surface: "webhook",
      action: "trigger_webhook",
      target_run_id: result.runId,
      outcome: "ok",
    });
    json(res, 201, firedBody(result));
    return true;
  }

  const statusMatch = pathname.match(/^\/api\/triggers\/([^/]+)\/status$/);
  if (method === "GET" && statusMatch) {
    const id = decodePathSegment(statusMatch[1] ?? "");
    const url = new URL(req.url ?? "/", "http://localhost");
    const projectRootWire = url.searchParams.get("project_root") ?? undefined;
    const items = await triggerCall(() => loadCatalogTriggers({ store, bootCwd: cwd }));
    const found = resolveListedTrigger(items, id, projectRootWire);
    if ("error" in found) {
      json(res, found.status, { error: found.error, ...(found.project_roots ? { project_roots: found.project_roots } : {}) });
      return true;
    }
    const adapter_status = await triggerCall(() => readTriggerAdapterStatus(found, store, getRequestOwner()));
    json(res, 200, adapter_status);
    return true;
  }

  const firesMatch = pathname.match(/^\/api\/triggers\/([^/]+)\/fires$/);
  if (method === "GET" && firesMatch) {
    const id = decodePathSegment(firesMatch[1] ?? "");
    const url = new URL(req.url ?? "/", "http://localhost");
    const projectRootWire = url.searchParams.get("project_root") ?? undefined;
    const items = await triggerCall(() => loadCatalogTriggers({ store, bootCwd: cwd }));
    const found = resolveListedTrigger(items, id, projectRootWire);
    if ("error" in found) {
      json(res, found.status, { error: found.error, ...(found.project_roots ? { project_roots: found.project_roots } : {}) });
      return true;
    }
    const fires = await triggerCall(() =>
      store.listTriggerFires(getRequestOwner(), triggerStoreId(found.project_root, found.id), 20),
    );
    json(res, 200, { fires });
    return true;
  }

  const putMatch = pathname.match(/^\/api\/triggers\/([^/]+)$/);
  if (method === "PUT" && putMatch) {
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    const id = decodePathSegment(putMatch[1] ?? "");
    let parsed = parsePutTriggerBody(body, id);
    if ("ok" in parsed) {
      json(res, parsed.status, { error: parsed.error });
      return true;
    }
    const secretReq = parseTriggerSecretBody(body, true);
    if ("ok" in secretReq) {
      json(res, secretReq.status, { error: secretReq.error });
      return true;
    }
    if (secretReq.secret !== undefined) {
      if (!callerMay("manage")) {
        json(res, 403, insufficientScopeBody("manage"));
        return true;
      }
      const withRef = eventWithStoreSecretRef(parsed.kind, parsed.event, id);
      if (!withRef.ok) {
        json(res, withRef.status, { error: withRef.error });
        return true;
      }
      parsed = { ...parsed, event: withRef.event };
    }
    const putInput = parsed;
    const projectRootFilter = projectRootFilterFromBody(body);
    const callerId = callerIdFromRequestAuth();
    const result = await triggerCall(() =>
      applyTriggerSecret(secrets, id, secretReq, () =>
        writeCatalogTrigger(ctx.catalogDefinitions, { store, bootCwd: cwd, triggerId: id, projectRootFilter }, () =>
          updateTriggerDefinition(cwd, store, getRequestOwner(), id, putInput, { projectRootFilter }),
        ),
      ),
    );
    if (!result.ok) {
      writeAudit(auditLog, {
        caller_id: callerId,
        surface: getRequestAuth()?.surface ?? "rest",
        action: "trigger_update",
        outcome: "error",
      });
      json(res, result.status, { error: result.error, ...("code" in result && result.code ? { code: result.code } : {}) });
      return true;
    }
    writeAudit(auditLog, {
      caller_id: callerId,
      surface: getRequestAuth()?.surface ?? "rest",
      action: "trigger_update",
      outcome: "ok",
    });
    const enriched = await enrichTriggerListItem(result.trigger, store, secrets);
    json(res, 200, enriched);
    return true;
  }

  const patchMatch = pathname.match(/^\/api\/triggers\/([^/]+)$/);
  if (method === "PATCH" && patchMatch) {
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    const parsed = parsePatchTriggerBody(body);
    if ("ok" in parsed) {
      json(res, parsed.status, { error: parsed.error });
      return true;
    }
    const id = decodePathSegment(patchMatch[1] ?? "");
    const projectRootFilter = projectRootFilterFromBody(body);
    const callerId = callerIdFromRequestAuth();
    const result = await triggerCall(() =>
      writeCatalogTrigger(ctx.catalogDefinitions, { store, bootCwd: cwd, triggerId: id, projectRootFilter }, () =>
        updateTriggerEnabled(cwd, store, getRequestOwner(), id, parsed.enabled, { projectRootFilter }),
      ),
    );
    if (!result.ok) {
      writeAudit(auditLog, {
        caller_id: callerId,
        surface: getRequestAuth()?.surface ?? "rest",
        action: "trigger_patch",
        outcome: "error",
      });
      json(res, result.status, { error: result.error, ...("code" in result && result.code ? { code: result.code } : {}) });
      return true;
    }
    writeAudit(auditLog, {
      caller_id: callerId,
      surface: getRequestAuth()?.surface ?? "rest",
      action: "trigger_patch",
      outcome: "ok",
    });
    const enriched = await enrichTriggerListItem(result.trigger, store, secrets);
    json(res, 200, enriched);
    return true;
  }

  const idMatch = pathname.match(/^\/api\/triggers\/([^/]+)$/);
  if (method === "GET" && idMatch) {
    const id = decodePathSegment(idMatch[1] ?? "");
    const url = new URL(req.url ?? "/", "http://localhost");
    const projectRootWire = url.searchParams.get("project_root") ?? undefined;
    const items = await triggerCall(() => loadCatalogTriggers({ store, bootCwd: cwd }));
    const found = resolveListedTrigger(items, id, projectRootWire);
    if ("error" in found) {
      json(res, found.status, { error: found.error, ...(found.project_roots ? { project_roots: found.project_roots } : {}) });
      return true;
    }
    json(res, 200, await enrichTriggerListItem(found, store, secrets));
    return true;
  }

  return false;
}

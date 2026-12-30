import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type { RunStore } from "../runstore/port.js";
import { RunStoreService, runStoreFromInstance } from "../runstore/runStoreEffect.js";
import { isTrustedLocalHttpRequest } from "./allowedHosts.js";
import { runsGetCall, readJsonBody, HttpBodyError, type Json } from "./routeSupport.js";
import { getRequestOwner } from "../owner/context.js";
import { isOwnerRootError, type OwnerRoots } from "../agents/ownerRoots.js";

export async function handleProjectRoutes(
  req: IncomingMessage,
  method: string,
  pathname: string,
  deps: {
    store: RunStore;
    ownerRoots?: OwnerRoots;
    /** Called once a root is registered: with functions kept in the store, its `functions/` files are written. */
    onRegistered?: (projectRoot: string) => Promise<void>;
  },
  res: ServerResponse,
  json: Json,
): Promise<boolean> {
  const { store } = deps;
  if (method === "POST" && pathname === "/api/projects") {
    if (!isTrustedLocalHttpRequest(req)) {
      json(res, 403, {
        error:
          "ensure_project is only allowed from trusted local clients (loopback peer and Host)",
        code: "ensure_project_not_allowed",
      });
      return true;
    }
    let body: unknown;
    try {
      body = await runsGetCall(() => readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    const projectRoot =
      body !== null &&
      typeof body === "object" &&
      !Array.isArray(body) &&
      typeof (body as { project_root?: unknown }).project_root === "string"
        ? (body as { project_root: string }).project_root.trim()
        : "";
    if (!projectRoot) {
      json(res, 400, { error: "project_root is required" });
      return true;
    }
    if (!path.isAbsolute(projectRoot)) {
      json(res, 400, {
        error: "project_root must be an absolute path",
      });
      return true;
    }
    try {
      const ownerRoots = deps.ownerRoots;
      const registered = ownerRoots
        ? await runsGetCall(() => ownerRoots.register(getRequestOwner(), projectRoot))
        : await runEffect(
            Effect.gen(function* () {
              const runStore = yield* RunStoreService;
              return yield* runStore.ensureProject(getRequestOwner(), projectRoot);
            }).pipe(Effect.provide(runStoreFromInstance(store))),
          );
      await deps.onRegistered?.(registered).catch(() => undefined);
      json(res, 200, { project_root: registered });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      json(res, 400, {
        error: message,
        code: isOwnerRootError(err) ? err.code : "invalid_project_root",
      });
    }
    return true;
  }

  if (method === "DELETE" && pathname === "/api/projects") {
    if (!isTrustedLocalHttpRequest(req)) {
      json(res, 403, {
        error: "Removing a project is only allowed from trusted local clients (loopback peer and Host)",
        code: "remove_project_not_allowed",
      });
      return true;
    }
    const projectRoot = (new URL(req.url ?? "/", "http://localhost").searchParams.get("project_root") ?? "").trim();
    if (!projectRoot) {
      json(res, 400, { error: "project_root is required", code: "invalid_project_root" });
      return true;
    }
    if (!path.isAbsolute(projectRoot)) {
      json(res, 400, { error: "project_root must be an absolute path", code: "invalid_project_root" });
      return true;
    }
    const owner = getRequestOwner();
    const ownerRoots = deps.ownerRoots;
    const removed = ownerRoots
      ? await runsGetCall(() => ownerRoots.unregister(owner, projectRoot))
      : await runEffect(
          Effect.gen(function* () {
            const runStore = yield* RunStoreService;
            return yield* runStore.removeProject(owner, projectRoot);
          }).pipe(Effect.provide(runStoreFromInstance(store))),
        );
    if (!removed) {
      json(res, 404, { error: "This owner has not registered that project_root", code: "project_not_registered" });
      return true;
    }
    json(res, 200, { project_root: projectRoot, removed: true });
    return true;
  }

  return false;
}

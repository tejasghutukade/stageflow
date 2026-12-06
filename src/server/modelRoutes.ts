import type { IncomingMessage, ServerResponse } from "node:http";
import type { RunStore } from "../runstore/port.js";
import type { ModelCatalog } from "../models/catalog.js";
import { buildModelsResponse } from "../models/response.js";
import { assertAllowedHttpAccess } from "./allowedHosts.js";
import { runsGetCall, type Json } from "./routeSupport.js";

export async function handleModelRoutes(
  req: IncomingMessage,
  method: string,
  pathname: string,
  url: URL,
  deps: { store: RunStore; cwd: string; modelCatalog: ModelCatalog },
  res: ServerResponse,
  json: Json,
): Promise<boolean> {
  const { store, cwd, modelCatalog } = deps;
  if ((method === "GET" && pathname === "/api/models") || (method === "POST" && pathname === "/api/models/refresh")) {
    if (method === "POST" && !assertAllowedHttpAccess({ entries: [] }, req, res, { requireOrigin: true })) return true;
    const filter = url.searchParams.get("project_root") ?? undefined;
    const { response, used } = await runsGetCall(() => buildModelsResponse({
      store,
      cwd,
      catalog: modelCatalog,
      projectRootFilter: filter,
      refresh: method === "POST",
    }));
    if (
      used.root_errors.some((e) => e.code === "unknown_project_root") &&
      used.items.length === 0
    ) {
      json(res, 400, {
        error: used.root_errors[0]!.message,
        code: "unknown_project_root",
        root_errors: used.root_errors,
      });
      return true;
    }
    json(res, 200, response);
    return true;
  }

  return false;
}

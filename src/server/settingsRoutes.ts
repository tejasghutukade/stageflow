import { getRequestOwner } from "../owner/context.js";
import { OVERVIEW_RANGES, buildOverview, isOverviewRange, overviewWindowMs } from "../runstore/overviewSummary.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { getCredentialSourceSettings, setCredentialSource } from "../agent/providerAuth.js";
import { mapProviderAuthError } from "../agent/providerInspect.js";
import { isConfinedOwner } from "../owner/context.js";
import type { Drafts } from "../drafts/drafts.js";
import { readOwnerWorkshopModel, readOwnerWorkshopPreference, writeOwnerWorkshopPreference } from "../workshop/ownerPreference.js";
import type { RunStore } from "../runstore/port.js";
import type { RunManager } from "../runtime/runManager.js";
import { INVALID_SLOT_COUNT_MESSAGE, INVALID_WORKSHOP_MODEL_MESSAGE, parseSlotCount, parseWorkshopModelSetting, readFactorySettings, writeFactorySettings } from "../runtime/settingsFile.js";
import type { ModelCatalog } from "../models/catalog.js";
import { resolveHostInfo } from "./hostInfo.js";
import { resolveHostProfile, type HostProfileResolver } from "./hostProfile.js";
import { capabilityDisabledBody, isCapabilityDisabledByHost, isCapabilityEnabled, resolveHostCapabilities, type HostCapabilityWiring } from "./hostCapabilities.js";
import { runsGetCall, readJsonBody, HttpBodyError, type Json } from "./routeSupport.js";
import { requestAccess } from "../owner/access.js";

const MAX_SLOT_COUNT = 64;

export async function handleSettingsRoutes(
  req: IncomingMessage,
  method: string,
  pathname: string,
  url: URL,
  deps: { store: RunStore; manager: RunManager; cwd: string; modelCatalog: ModelCatalog; capabilityWiring?: HostCapabilityWiring; hostProfile?: HostProfileResolver; drafts: () => Drafts },
  res: ServerResponse,
  json: Json,
): Promise<boolean> {
  const { store, manager, cwd, modelCatalog } = deps;
  const wiring = deps.capabilityWiring ?? {};
  if (method === "GET" && pathname === "/api/overview") {
    const rangeParam = url.searchParams.get("range") ?? "7d";
    if (!isOverviewRange(rangeParam)) {
      json(res, 400, {
        error: `range must be one of ${OVERVIEW_RANGES.join(", ")}`,
        code: "invalid_range",
      });
      return true;
    }
    const now = new Date();
    const since = new Date(now.getTime() - 2 * overviewWindowMs(rangeParam)).toISOString();
    json(res, 200, buildOverview(await runsGetCall(() => store.listRunOverviewRows(getRequestOwner(), since)), rangeParam, now));
    return true;
  }

  if (method === "GET" && pathname === "/api/host-info") {
    const { scope, actor } = requestAccess();
    json(res, 200, {
      ...resolveHostInfo(),
      ...(deps.hostProfile ? { profile: await resolveHostProfile(deps.hostProfile) } : {}),
      capabilities: resolveHostCapabilities(process.env, wiring),
      access: { scope, ...(actor ? { actor: { id: actor.id, ...(actor.name !== undefined ? { name: actor.name } : {}) } } : {}) },
    });
    return true;
  }

  if (method === "GET" && pathname === "/api/capabilities") {
    json(res, 200, { capabilities: resolveHostCapabilities(process.env, wiring) });
    return true;
  }

  if (method === "GET" && pathname === "/api/settings") {
    const health = manager.getHealth();
    const credential = getCredentialSourceSettings(cwd);
    const workshopModel =
      (await runsGetCall(() => readOwnerWorkshopPreference(deps.drafts()))) ?? readFactorySettings(cwd).workshopModel;
    const defaultModel = await runsGetCall(() => readOwnerWorkshopModel(modelCatalog, deps.drafts()));
    json(res, 200, {
      ...(isCapabilityDisabledByHost("host_settings") ? {} : { maxConcurrent: health.maxConcurrent }),
      ...credential,
      ...(workshopModel !== undefined ? { workshopModel } : {}),
      defaultModel,
    });
    return true;
  }

  if (method === "POST" && pathname === "/api/settings") {
    let body: unknown;
    try {
      body = await runsGetCall(() => readJsonBody(req));
    } catch (err) {
      if (err instanceof HttpBodyError && err.status === 413) throw err;
      json(res, 400, { error: "Invalid JSON body" });
      return true;
    }
    const record =
      body !== null && typeof body === "object" && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : {};
    const hasMax = Object.prototype.hasOwnProperty.call(
      record,
      "maxConcurrent",
    );
    const hasCredentialSource = Object.prototype.hasOwnProperty.call(
      record,
      "credentialSource",
    );
    const hasWorkshopModel = Object.prototype.hasOwnProperty.call(
      record,
      "workshopModel",
    );
    if (!hasMax && !hasCredentialSource && !hasWorkshopModel) {
      json(res, 400, {
        error:
          "maxConcurrent, credentialSource, or workshopModel is required",
      });
      return true;
    }

    if (hasCredentialSource && !isCapabilityEnabled("provider_setup")) {
      json(res, 403, capabilityDisabledBody("provider_setup"));
      return true;
    }

    let health = manager.getHealth();
    if (hasMax) {
      const n = parseSlotCount(record.maxConcurrent);
      if (n === undefined) {
        json(res, 400, { error: INVALID_SLOT_COUNT_MESSAGE, code: "invalid_settings" });
        return true;
      }
      if (n > MAX_SLOT_COUNT) {
        json(res, 400, { error: `maxConcurrent must be at most ${MAX_SLOT_COUNT}`, code: "invalid_settings" });
        return true;
      }
      health = manager.setMaxConcurrent(n);
    }

    let credential = getCredentialSourceSettings(cwd);
    if (hasCredentialSource) {
      try {
        credential = setCredentialSource(cwd, record.credentialSource);
      } catch (err) {
        const mapped = mapProviderAuthError(err);
        json(res, mapped.status, mapped.body);
        return true;
      }
    }

    let workshopModel =
      (await runsGetCall(() => readOwnerWorkshopPreference(deps.drafts()))) ?? readFactorySettings(cwd).workshopModel;
    if (hasWorkshopModel) {
      const parsed = parseWorkshopModelSetting(record.workshopModel);
      if (parsed === undefined) {
        json(res, 400, { error: INVALID_WORKSHOP_MODEL_MESSAGE });
        return true;
      }
      if (isConfinedOwner()) await runsGetCall(() => writeOwnerWorkshopPreference(deps.drafts(), parsed));
      else writeFactorySettings(cwd, { workshopModel: parsed });
      workshopModel = parsed;
    }

    json(res, 200, {
      ...health,
      ...credential,
      ...(workshopModel !== undefined ? { workshopModel } : {}),
      defaultModel: await runsGetCall(() => readOwnerWorkshopModel(modelCatalog, deps.drafts())),
    });
    return true;
  }

  return false;
}

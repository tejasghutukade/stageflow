import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { BootProviderResult } from "../agent/bootProviderConfig.js";
import {
  getAuthStatus,
  type ProviderAuthContext,
} from "../agent/providerAuth.js";
import { PACKAGE_VERSION, BUILD_SHA } from "../package-meta.js";
import { globalStageflowHome, stageflowHomeForDisplay } from "../project/globalHome.js";
import { a2aStatusView } from "../a2a/errorText.js";
import { redactHostConfig } from "../config/hostConfig.js";
import {
  resolveCatalogRoots,
  type CatalogRoot,
  type ResolveCatalogRootsOptions,
} from "../config/resolveCatalogRoots.js";
import type { StageflowHostBootstrap } from "./bootstrap.js";
import { parseSandboxOrigin, parseSandboxPublicOrigin } from "./sandboxPolicy.js";
import { json } from "./createHttpHost.js";
import {
  livezBody,
  probeGitVersion,
  readSchemaHealth,
  runReadyzChecks,
} from "../diagnostics/checks.js";
import { buildEgressHealth } from "../net/proxy.js";
import { getRequestOwner } from "../owner/context.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { RunStore } from "../runstore/port.js";
import { isCapabilityDisabledByHost } from "./hostCapabilities.js";
import { toolchainHealthMap } from "../preflight/toolchain.js";

export type CatalogRootApiRecord = {
  project_root: string;
  kind: CatalogRoot["kind"];
  label: string;
  read_only: boolean;
  available: boolean;
  unavailable_reason?: string;
};

export function catalogRootLabel(root: CatalogRoot): string {
  if (root.kind === "workspace") return "Workspace";
  if (root.kind === "seeded") return "Examples (read-only)";
  const base = path.basename(root.path.replace(/\\/g, "/"));
  return base || root.project_root;
}

export function mapCatalogRootForApi(root: CatalogRoot): CatalogRootApiRecord {
  return {
    project_root: root.project_root,
    kind: root.kind,
    label: catalogRootLabel(root),
    read_only: root.read_only,
    available: root.available !== false,
    ...(root.available === false && root.unavailable_reason
      ? { unavailable_reason: root.unavailable_reason }
      : {}),
  };
}

export async function listCatalogRootsForApi(
  options: ResolveCatalogRootsOptions,
): Promise<CatalogRootApiRecord[]> {
  const roots = await resolveCatalogRoots(options);
  return roots.map(mapCatalogRootForApi);
}

function bootProvidersSnapshot(
  providerBoot: BootProviderResult | undefined,
): { configured: string[]; failures: BootProviderResult["failures"] } {
  return providerBoot
    ? {
        configured: providerBoot.configured,
        failures: providerBoot.failures,
      }
    : { configured: [], failures: [] };
}

async function providersLiveSummary(
  cwd: string,
  authCtx: ProviderAuthContext | undefined,
): Promise<{ configured: string[]; note: string }> {
  const note =
    "Live auth inspect — prefer list_providers / sf providers status. boot_providers is Host boot env only and may be empty when CLI credentials are configured.";
  if (authCtx === undefined) {
    return { configured: [], note };
  }
  try {
    const status = await getAuthStatus(cwd, undefined, authCtx);
    const rows = Array.isArray(status) ? status : [status];
    return {
      configured: rows.filter((r) => r.configured).map((r) => r.providerId),
      note,
    };
  } catch {
    return { configured: [], note };
  }
}

/** Health fields about the Host's machine and its slots, dropped when `host_maintenance` is off. */
const HOST_FIGURES = [
  "disk",
  "artifact_store",
  "store_filesystem",
  "stageflow_home",
  "toolchain",
  "egress",
  "proxy",
  "config",
  "cache",
  "container",
  "activeCount",
  "maxConcurrent",
  "slotsAvailable",
  "queuedCount",
  "activeStageProcesses",
  "maxActiveStageProcesses",
];

async function ownRunIds(store: Pick<RunStore, "readRunMeta">, owner: OwnerScope, runIds: readonly string[]): Promise<string[]> {
  const own = await Promise.all(
    runIds.map((runId) =>
      store.readRunMeta(owner, runId).then(
        (meta) => meta.ownerScope === owner.id,
        () => false,
      ),
    ),
  );
  return runIds.filter((_, index) => own[index]);
}

/**
 * What the request's owner may see of a health payload, on `/api/health` and the MCP health tool: never another
 * owner's run ids, and no Host figures when `host_maintenance` is off.
 */
export async function ownerHealthView(
  payload: Record<string, unknown>,
  store: Pick<RunStore, "readRunMeta">,
): Promise<Record<string, unknown>> {
  const activeRunIds = await ownRunIds(store, getRequestOwner(), (payload.activeRunIds as string[] | undefined) ?? []);
  const view: Record<string, unknown> = { ...payload, activeRunIds };
  const capacity = payload.capacity as { global: Record<string, unknown> } | undefined;
  if (capacity) view.capacity = { ...capacity, global: { ...capacity.global, activeRunIds } };
  if (isCapabilityDisabledByHost("host_maintenance")) {
    for (const field of HOST_FIGURES) delete view[field];
    if (capacity) view.capacity = { global: { activeRunIds } };
  }
  return view;
}

export function handleLivez(
  _req: IncomingMessage,
  res: ServerResponse,
): void {
  json(res, 200, livezBody());
}

export async function handleReadyz(
  _req: IncomingMessage,
  res: ServerResponse,
  boot: StageflowHostBootstrap,
): Promise<void> {
  if (boot.serveBlocked !== undefined) {
    json(res, 503, {
      ready: false,
      code: boot.serveBlocked.code,
      error: boot.serveBlocked.reason,
      checks: {
        store_openable: false,
        home_writable: false,
        migrations_complete: false,
        git_present: false,
      },
    });
    return;
  }
  if (boot.store === undefined) {
    json(res, 503, {
      ready: false,
      error: "store unavailable",
      checks: {
        store_openable: false,
        home_writable: false,
        migrations_complete: false,
        git_present: false,
      },
    });
    return;
  }
  const result = await runReadyzChecks({
    store: boot.store,
    homeDir: globalStageflowHome(),
  });
  json(res, result.ready ? 200 : 503, result);
}

/** Work other than pipeline runs that is in progress or due, so a hosted platform does not stop the Host under it. */
export type HostActivity = {
  evals: number;
  agent_turns: number;
  author_turns: number;
  next_agent_schedule_at: string | null;
};

export async function buildRichHealthPayload(
  boot: StageflowHostBootstrap,
  activity?: () => Promise<HostActivity>,
): Promise<Record<string, unknown>> {
  if (boot.manager === undefined || boot.store === undefined) {
    throw new Error("buildRichHealthPayload requires store and manager");
  }
  const capacity = await boot.manager.getHealthWithDisk();
  const gitVersion = await probeGitVersion();
  const schema = readSchemaHealth(boot.store);
  const catalogRoots = await resolveCatalogRoots({
    store: boot.store,
    bootCwd: boot.cwd,
    workspace: boot.workspaceCatalogState,
  });
  const boot_providers = bootProvidersSnapshot(boot.providerBoot);
  const providers_live = await providersLiveSummary(
    boot.cwd,
    boot.providerAuthContext,
  );
  const payload: Record<string, unknown> = {
    ...capacity,
    sandbox_origin: parseSandboxOrigin(boot.sandboxOrigin ?? null),
    sandbox_origins: (boot.sandboxOrigins ?? []).flatMap((origin) => {
      const parsed = parseSandboxOrigin(origin) ?? parseSandboxPublicOrigin(origin);
      return parsed ? [parsed] : [];
    }),
    capacity: {
      global: {
        activeRunIds: capacity.activeRunIds,
        activeCount: capacity.activeCount,
        maxConcurrent: capacity.maxConcurrent,
        slotsAvailable: capacity.slotsAvailable,
      },
      per_project: boot.manager.getPerProjectCapacity(),
    },
    version: PACKAGE_VERSION,
    build_sha: BUILD_SHA,
    stageflow_home: stageflowHomeForDisplay(),
    schema,
    git_version: gitVersion ?? null,
    toolchain: toolchainHealthMap(),
    store_filesystem: boot.storeFilesystem ?? null,
    egress: buildEgressHealth(),
    catalog_roots: catalogRoots.map(mapCatalogRootForApi),
    boot_providers,
    providers_live,
    providers: boot_providers,
  };
  if (boot.hostConfig) {
    payload.config = redactHostConfig(boot.hostConfig);
  }
  if (boot.a2a?.status) {
    payload.a2a = a2aStatusView(boot.a2a.status);
  }
  if (activity) payload.activity = await activity();
  return payload;
}

export async function handleApiHealth(
  _req: IncomingMessage,
  res: ServerResponse,
  boot: StageflowHostBootstrap,
  activity?: () => Promise<HostActivity>,
): Promise<void> {
  json(res, 200, await ownerHealthView(await buildRichHealthPayload(boot, activity), boot.store!));
}

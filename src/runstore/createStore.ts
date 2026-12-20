import { existsSync, mkdirSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import {
  assertStageflowHomeWritable,
  globalStageflowHome,
} from "../project/globalHome.js";
import type { EnsureGlobalServiceResult } from "../server/ensureGlobalService.js";
import type { AgentStorePort } from "../agents/storePort.js";
import type { ArtifactHostServices } from "../artifacts/bindingQuery.js";
import type { SessionPublishStores } from "../artifacts/sessionPublish.js";
import type { ArtifactStorePort } from "../artifacts/storePort.js";
import type { RunEventStore } from "../engine/eventStore.js";
import type { RunStore, RunTerminalHook } from "./port.js";
import {
  flattenNestedGlobalStore,
  isGlobalStageflowHome,
  migrateLegacyStoreRoot,
  resolveStoreRoot,
} from "./paths.js";
import { SqliteAgentStore } from "./sqlite/agentStore.js";
import { sqliteArtifactStore } from "./sqlite/artifactStore.js";
import { SqliteRunStore } from "./sqlite/SqliteRunStore.js";
import { CURRENT_SCHEMA_VERSION } from "./sqlite/migrations/index.js";
import { StoreSchemaError, type StoreSchemaErrorCode } from "./sqlite/storeSchemaError.js";

export type RunStoreKind = "sqlite";

export type RunStoreOpenerMode = "assert" | "migrate";

export type RunStoreConfig = {
  /** Project / factory root. Store data lives under `<rootDir>/.stageflow`. */
  rootDir: string;
  /** Defaults to `SF_STORE` env or `"sqlite"`. */
  kind?: RunStoreKind | "disk";
  /** Default `assert`; Host and tests that need a fresh schema pass `migrate`. */
  openerMode?: RunStoreOpenerMode;
  /** Called the first time a run is stamped terminal. Must not affect the write. */
  onRunTerminal?: RunTerminalHook;
};

export const DISK_STORE_REJECTED =
  "SF_STORE=disk is no longer a live RunStore. SQLite is the only adapter. Disk-era .stageflow/runs trees import automatically when the SQLite store is empty.";

function resolveKind(kind?: string): "sqlite" {
  const raw = kind ?? process.env.SF_STORE?.trim().toLowerCase();
  if (raw === "disk") {
    console.error(DISK_STORE_REJECTED);
    throw new Error(DISK_STORE_REJECTED);
  }
  return "sqlite";
}

function resolveOpenerMode(config: RunStoreConfig): RunStoreOpenerMode {
  if (config.openerMode !== undefined) {
    return config.openerMode;
  }
  if (process.env.VITEST === "true") {
    return "migrate";
  }
  return "assert";
}

export function storeNeedsHostMigration(rootDir: string): boolean {
  const storeRoot = resolveStoreRoot(rootDir);
  const dbPath = path.join(storeRoot, "state.db");
  if (!existsSync(dbPath)) {
    return true;
  }
  const db = new Database(dbPath, { readonly: true });
  try {
    const version = db.pragma("user_version", { simple: true }) as number;
    return version < CURRENT_SCHEMA_VERSION;
  } finally {
    db.close();
  }
}

export async function createRunStoreAfterHostEnsure(
  config: RunStoreConfig,
  ensureService: () => Promise<EnsureGlobalServiceResult>,
): Promise<
  | { ok: true; store: RunStore }
  | {
      ok: false;
      message: string;
      reason?: Extract<EnsureGlobalServiceResult, { ok: false }>["reason"];
      code?: StoreSchemaErrorCode;
    }
> {
  if (storeNeedsHostMigration(config.rootDir)) {
    const ensured = await ensureService();
    if (!ensured.ok) {
      return { ok: false, message: ensured.message, reason: ensured.reason };
    }
  }
  try {
    return {
      ok: true,
      store: createRunStore({ ...config, openerMode: "assert" }),
    };
  } catch (err) {
    if (err instanceof StoreSchemaError) {
      return { ok: false, message: err.message, code: err.code };
    }
    throw err;
  }
}

/**
 * Composition-root factory: hands back the concrete SQLite connection alongside the `RunStore`,
 * for the one caller wiring a second, colocated store (A2A's tables) into the same `state.db`
 * file. Ordinary call sites use `createRunStore` below and never see this.
 */
export function createRunStoreWithConnection(
  config: RunStoreConfig,
): { store: RunStore; connection: Database.Database } {
  resolveKind(config.kind);
  const globalHome = isGlobalStageflowHome(config.rootDir);
  if (globalHome) {
    assertStageflowHomeWritable();
    const home = globalStageflowHome();
    mkdirSync(home, { recursive: true });
    flattenNestedGlobalStore(home);
  } else {
    migrateLegacyStoreRoot(config.rootDir);
  }
  const storeRoot = resolveStoreRoot(config.rootDir);
  mkdirSync(storeRoot, { recursive: true });
  const openerMode = resolveOpenerMode(config);
  const store = new SqliteRunStore(storeRoot, {
    openerMode,
    ...(config.onRunTerminal !== undefined
      ? { onRunTerminal: config.onRunTerminal }
      : {}),
  });
  return { store, connection: store.connection };
}

/**
 * Factory at the application edge. Call sites should receive the returned `RunStore`
 * and must not branch on backend kind.
 */
export function createRunStore(config: RunStoreConfig): RunStore {
  return createRunStoreWithConnection(config).store;
}

export type { RunStore };

/** The SQLite connection behind a RunStore, when it has one (tests may inject a fake store). */
export function sqliteConnectionFromStore(store: RunStore): Database.Database | undefined {
  const connection = (store as { connection?: unknown }).connection;
  if (connection !== null && typeof (connection as { prepare?: unknown } | undefined)?.prepare === "function") {
    return connection as Database.Database;
  }
  return undefined;
}

/** The event log a run store keeps beside its rows (the SQLite store's `runEvents`), when it has one. */
export function runEventStoreFromStore(store: RunStore): RunEventStore | undefined {
  const events = (store as { runEvents?: unknown }).runEvents;
  if (events !== null && typeof (events as { append?: unknown } | undefined)?.append === "function") {
    return events as RunEventStore;
  }
  return undefined;
}

/** The artifact store behind a RunStore, when it has a SQLite connection. */
export function artifactStoreFromStore(store: RunStore): ArtifactStorePort | undefined {
  const connection = sqliteConnectionFromStore(store);
  return connection === undefined ? undefined : sqliteArtifactStore(connection);
}

/**
 * The artifact store a caller uses: the Host's one (`services.store`), else the run store's SQLite one.
 * Undefined outside a Host on a run store with no artifact index.
 */
export function hostArtifactStore(store: RunStore, services?: Pick<ArtifactHostServices, "store">): ArtifactStorePort | undefined {
  return services?.store ?? artifactStoreFromStore(store);
}

/** The agent store a caller uses: the Host's one (`services.agents`), else the run store's SQLite one. */
export function hostAgentStore(store: RunStore, services?: Pick<ArtifactHostServices, "agents">): AgentStorePort | undefined {
  if (services?.agents !== undefined) return services.agents;
  const connection = sqliteConnectionFromStore(store);
  return connection === undefined ? undefined : new SqliteAgentStore(connection);
}

/**
 * What a publish reads and writes: the given artifact store, the run store's run identity, and the agent store
 * (`hostAgentStore`) when there is one.
 */
export function artifactPublishStores(
  store: RunStore,
  artifacts: ArtifactStorePort,
  services?: Pick<ArtifactHostServices, "agents">,
): SessionPublishStores {
  const agents = hostAgentStore(store, services);
  return {
    artifacts,
    runs: { readRunIdentity: (owner, runId) => store.readRunIdentity(owner, runId) },
    ...(agents !== undefined ? { agents } : {}),
  };
}

import { randomBytes } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { a2aWriteTargetPath, resolveA2aConfigPath } from "../a2a/configDiscovery.js";
import { requestOwnerOr } from "../owner/context.js";
import { LOCAL_OWNER, sameOwner, type OwnerScope } from "../owner/ownerScope.js";
import { globalStageflowHome } from "../project/globalHome.js";
import { storeRootFor } from "../runstore/paths.js";
import { ownerSecretsDirName } from "../secrets/fileSecretSource.js";
import { agentProjectKey } from "../agents/projectKey.js";
import { HostConfigStoreError, type HostConfigKey, type HostConfigStore } from "./hostConfigStore.js";

export const CONNECTIONS_FILE_NAME = "connections.yaml";

export type FileHostConfigStoreOptions = {
  /** The project whose `connections.yaml`, `a2a.yaml` and email accounts the store reads. */
  cwd: string;
  /** Where the Stageflow home and the file overrides are read from. */
  env?: NodeJS.ProcessEnv;
  /** The Stageflow home, in place of `env.STAGEFLOW_HOME`. */
  home?: string;
  /** Whose `a2a.yaml` and email accounts are the project's and the Host's own files. Default: the local owner. */
  hostOwner?: OwnerScope;
};

/** A larger `connections.yaml` is refused by its parser, so no more than this is read. */
const CONNECTIONS_READ_LIMIT = 262145;

const EMAIL_PREFIX = "email-accounts:";

function homeOf(options: FileHostConfigStoreOptions, env: NodeJS.ProcessEnv): string {
  return path.resolve(options.home ?? (env.STAGEFLOW_HOME?.trim() || globalStageflowHome()));
}

function ownerDir(home: string, owner: OwnerScope): string {
  return path.join(home, "owners", ownerSecretsDirName(owner));
}

/** The connections file of an owner other than the local owner: one for all its projects. */
export function ownerConnectionsFile(owner: OwnerScope, env: NodeJS.ProcessEnv = process.env): string {
  return path.join(ownerDir(homeOf({ cwd: "" }, env), owner), CONNECTIONS_FILE_NAME);
}

/**
 * The local owner's connections file: `STAGEFLOW_CONNECTIONS_FILE`, else the project's `connections.yaml` when it
 * exists, else `$STAGEFLOW_HOME/connections.yaml`.
 */
export function localConnectionsFile(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const override = env.STAGEFLOW_CONNECTIONS_FILE?.trim();
  if (override) return path.isAbsolute(override) ? path.resolve(override) : path.resolve(cwd, override);
  const project = path.join(path.resolve(cwd), CONNECTIONS_FILE_NAME);
  if (existsSync(project)) return project;
  const home = env.STAGEFLOW_HOME?.trim() || (env === process.env ? globalStageflowHome() : undefined);
  return home ? path.join(path.resolve(home), CONNECTIONS_FILE_NAME) : project;
}

/** The request's owner; with no request (a library caller, the CLI) the owner of this machine's files. */
export function requestOwnerOrLocal(): OwnerScope {
  return requestOwnerOr(LOCAL_OWNER);
}

/** The file each owner's console MCP servers are in. The local owner's is `$STAGEFLOW_HOME/mcp/.mcp.json`. */
export function mcpCatalogFile(home: string, owner: OwnerScope): string {
  const base = sameOwner(owner, LOCAL_OWNER) ? home : ownerDir(home, owner);
  return path.join(base, "mcp", ".mcp.json");
}

export function ownerA2aConfigFile(home: string, owner: OwnerScope): string {
  return path.join(ownerDir(home, owner), "a2a.yaml");
}

type Target = { read: string; write: () => string; key: HostConfigKey };

/**
 * The files a local Host has always kept, behind `HostConfigStore`. The comparison and the write of `put` are one
 * step within this process; another process writing the same file is not held back.
 */
export function createFileHostConfigStore(options: FileHostConfigStoreOptions): HostConfigStore {
  const env = options.env ?? process.env;
  const hostOwner = options.hostOwner ?? LOCAL_OWNER;

  const target = (owner: OwnerScope, key: HostConfigKey): Target => {
    const fixed = (file: string): Target => ({ read: file, write: () => file, key });
    const home = homeOf(options, env);
    if (key === "connections") {
      return fixed(sameOwner(owner, LOCAL_OWNER)
        ? localConnectionsFile(options.cwd, options.home ? { ...env, STAGEFLOW_HOME: options.home } : env)
        : path.join(ownerDir(home, owner), CONNECTIONS_FILE_NAME));
    }
    if (key === "mcp") return fixed(mcpCatalogFile(home, owner));
    if (key === "a2a") {
      if (!sameOwner(owner, hostOwner)) return fixed(ownerA2aConfigFile(home, owner));
      const found = resolveA2aConfigPath(options.cwd, env) ?? path.join(home, "a2a.yaml");
      return { read: found, write: () => a2aWriteTargetPath(options.cwd, env), key };
    }
    const projectKey = key.slice(EMAIL_PREFIX.length);
    if (!/^[A-Za-z0-9_-]+$/.test(projectKey)) throw new HostConfigStoreError("HOST_CONFIG_STORAGE_FAILED");
    if (!sameOwner(owner, hostOwner)) return fixed(path.join(ownerDir(home, owner), "email-accounts", `${projectKey}.json`));
    // These files are inside their project, so this store holds only its own project's.
    if (projectKey !== agentProjectKey(options.cwd)) throw new HostConfigStoreError("HOST_CONFIG_STORAGE_FAILED");
    return fixed(path.join(storeRootFor(options.cwd), "email-accounts.json"));
  };

  return {
    async get(owner, key) {
      return readText(target(owner, key).read, key);
    },
    async put(owner, key, text, { expected }) {
      const { read, write } = target(owner, key);
      // Synchronous from the comparison to the rename: nothing in this process runs between them.
      if (readText(read, key) !== expected) throw new HostConfigStoreError("HOST_CONFIG_CONFLICT");
      writeText(write(), text, key);
    },
    async delete(owner, key) {
      rmSync(target(owner, key).read, { force: true });
    },
  };
}

function readText(file: string, key: HostConfigKey): string | undefined {
  let descriptor: number;
  try {
    descriptor = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    if (!fstatSync(descriptor).isFile()) throw new HostConfigStoreError("HOST_CONFIG_STORAGE_FAILED");
    if (key !== "connections") return readFileSync(descriptor, "utf8");
    const bytes = Buffer.alloc(CONNECTIONS_READ_LIMIT);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(descriptor, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    return bytes.toString("utf8", 0, length);
  } finally {
    closeSync(descriptor);
  }
}

/** Replaces the file atomically, with the mode each file has always had. */
function writeText(file: string, text: string, key: HostConfigKey): void {
  const shared = key === "connections" || key === "a2a";
  mkdirSync(path.dirname(file), { recursive: true, ...(shared ? {} : { mode: 0o700 }) });
  const temporary = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(temporary, text, { mode: key === "connections" ? 0o644 : key === "a2a" ? 0o666 : 0o600, flag: "wx" });
    renameSync(temporary, file);
  } catch (error) {
    try {
      unlinkSync(temporary);
    } catch {
      /* never created */
    }
    // A bind-mounted file cannot be renamed over, so it is written in place.
    const code = (error as NodeJS.ErrnoException).code;
    if (key !== "connections" || (code !== "EBUSY" && code !== "EXDEV" && code !== "EPERM")) throw error;
    const descriptor = openSync(file, constants.O_WRONLY | constants.O_TRUNC);
    try {
      writeSync(descriptor, text);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
  }
}

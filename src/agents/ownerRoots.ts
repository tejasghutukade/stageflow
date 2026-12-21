import { defineErrorTag } from "../effect/errorTag.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { sameOwner } from "../owner/ownerScope.js";
import { workspaceCatalogPath } from "../project/workspaceCatalog.js";
import type { RunStore } from "../runstore/port.js";
import {
  defaultAgentProjectRoot,
  ensureProjectRootDirectory,
  realProjectRoot,
  type AgentRoot,
  type AgentRootsSource,
} from "./projectRoot.js";

/**
 * The project root an embedding Host names as an owner's default, for agents, functions and channels written with no
 * `project_root`. `undefined`: that owner has no default and must name a root.
 */
export type DefaultProjectRootFor = (owner: OwnerScope) => string | undefined | Promise<string | undefined>;

export type OwnerRootErrorCode = "project_root_required" | "project_root_not_owned" | "project_root_taken";

export class OwnerRootError extends Error {
  declare readonly _tag: "OwnerRootError";
  constructor(
    readonly code: OwnerRootErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "OwnerRootError";
  }
}

defineErrorTag(OwnerRootError, "OwnerRootError");

export function isOwnerRootError(error: unknown): error is OwnerRootError {
  return error instanceof OwnerRootError;
}

const MESSAGES: Record<OwnerRootErrorCode, string> = {
  project_root_required: "Name a project_root: this owner has no default project root on this Host",
  project_root_not_owned: "This project root belongs to another owner",
  project_root_taken: "This project root is registered by another owner",
};

export function ownerRootError(code: OwnerRootErrorCode): OwnerRootError {
  return new OwnerRootError(code, MESSAGES[code]);
}

/**
 * Which owner a project root's agent, function and channel files belong to. One per Host.
 *
 * - The Host owner's default root (`defaultAgentProjectRoot(cwd)`) and the workspace catalog belong to the Host owner.
 * - A root an owner registered (`POST /api/projects`) belongs to that owner, and no other owner may register it.
 *   A root two owners registered before this rule belongs to neither of the others: only the Host owner keeps a
 *   root it holds by default.
 * - Another owner's default root is the one the embedding Host names (`defaultProjectRoot`); it is registered for
 *   that owner the first time it is used. With none, that owner must name a root.
 * - The Host owner may also use a directory no owner registered, as a local Host always could.
 *
 * Registrations are read through `listRegisteredProjectsAllOwners`, cached for `cacheMs`, and forgotten on every
 * registration made through `register`.
 */
export class OwnerRoots {
  readonly hostOwner: OwnerScope;
  private readonly cwd: string;
  private readonly store: Pick<RunStore, "listRegisteredProjectsAllOwners" | "ensureProject">;
  private readonly namedDefault: DefaultProjectRootFor | undefined;
  private readonly cacheMs: number;
  private cached: { at: number; owners: Promise<Map<string, Set<string>>> } | undefined;

  constructor(options: {
    hostOwner: OwnerScope;
    cwd: string;
    store: Pick<RunStore, "listRegisteredProjectsAllOwners" | "ensureProject">;
    defaultProjectRoot?: DefaultProjectRootFor;
    /** How long a read of every owner's registrations is reused (default 1 s). */
    cacheMs?: number;
  }) {
    this.hostOwner = options.hostOwner;
    this.cwd = options.cwd;
    this.store = options.store;
    this.namedDefault = options.defaultProjectRoot;
    this.cacheMs = options.cacheMs ?? 1_000;
  }

  private isHost(owner: OwnerScope): boolean {
    return sameOwner(owner, this.hostOwner);
  }

  /** The Host owner's own roots: its default agent root and the workspace catalog. */
  private hostRoots(): Set<string> {
    return new Set([realProjectRoot(defaultAgentProjectRoot(this.cwd)), realProjectRoot(workspaceCatalogPath())]);
  }

  /** Forget the cached registrations, after a root was registered. */
  forget(): void {
    this.cached = undefined;
  }

  /** Real root path → ids of the owners that registered it. */
  private registrations(): Promise<Map<string, Set<string>>> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < this.cacheMs) return this.cached.owners;
    const owners = this.store.listRegisteredProjectsAllOwners().then((rows) => {
      const byRoot = new Map<string, Set<string>>();
      for (const { owner, row } of rows) {
        const key = realProjectRoot(row);
        const set = byRoot.get(key) ?? new Set<string>();
        set.add(owner.id);
        byRoot.set(key, set);
      }
      return byRoot;
    });
    this.cached = { at: now, owners };
    // A failed read is not reused.
    owners.catch(() => {
      if (this.cached?.owners === owners) this.cached = undefined;
    });
    return owners;
  }

  /** True when `owner` may keep agent, function and channel files in `projectRoot`. */
  async owns(owner: OwnerScope, projectRoot: string): Promise<boolean> {
    const root = realProjectRoot(projectRoot);
    if (this.hostRoots().has(root)) return this.isHost(owner);
    const registered = (await this.registrations()).get(root);
    if (registered === undefined || registered.size === 0) return this.isHost(owner);
    return registered.size === 1 && registered.has(owner.id);
  }

  /** Throws `project_root_not_owned` unless `owner` may use `projectRoot`. */
  async check(owner: OwnerScope, projectRoot: string): Promise<void> {
    if (!(await this.owns(owner, projectRoot))) throw ownerRootError("project_root_not_owned");
  }

  /** True when `owner` may register `projectRoot`: no other owner holds it. */
  async mayRegister(owner: OwnerScope, projectRoot: string): Promise<boolean> {
    const root = realProjectRoot(projectRoot);
    if (this.hostRoots().has(root)) return this.isHost(owner);
    const registered = (await this.registrations()).get(root);
    return registered === undefined || [...registered].every((id) => id === owner.id);
  }

  /** Registers `projectRoot` for `owner` (`RunStore.ensureProject`), or throws `project_root_taken`. */
  async register(owner: OwnerScope, projectRoot: string): Promise<string> {
    this.forget();
    if (!(await this.mayRegister(owner, projectRoot))) throw ownerRootError("project_root_taken");
    try {
      return await this.store.ensureProject(owner, projectRoot);
    } finally {
      this.forget();
    }
  }

  /**
   * Where `owner`'s agents, functions and channels go when no root is named: the Host owner's default agent root,
   * or the root the embedding Host names for that owner (registered on first use). Throws `project_root_required`
   * when there is none, and `project_root_taken` when the named root is another owner's.
   */
  async defaultRoot(owner: OwnerScope): Promise<string> {
    if (this.isHost(owner)) return defaultAgentProjectRoot(this.cwd);
    const named = await this.namedDefault?.(owner);
    if (named === undefined || named.trim() === "") throw ownerRootError("project_root_required");
    if (await this.owns(owner, named)) return realProjectRoot(named);
    ensureProjectRootDirectory(named);
    return this.register(owner, named);
  }

  /** `source`, leaving out every root its owner does not own. */
  ownedRoots(source: AgentRootsSource): AgentRootsSource {
    return async () => {
      const kept: AgentRoot[] = [];
      for (const root of await source()) {
        if (await this.owns(root.owner, root.projectRoot)) kept.push(root);
      }
      return kept;
    };
  }
}

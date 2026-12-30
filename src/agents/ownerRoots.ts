import { bindCatalogPolicy } from "../config/catalogPolicy.js";
import { defineErrorTag } from "../effect/errorTag.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { sameOwner } from "../owner/ownerScope.js";
import { workspaceCatalogPath } from "../project/workspaceCatalog.js";
import type { RunStore } from "../runstore/port.js";
import { defaultAgentProjectRoot, ensureProjectRootDirectory, realProjectRoot, type AgentRoot, type AgentRootsSource, isPathWithin, realpathOfNearest } from "./projectRoot.js";

/**
 * The project root an embedding Host names as an owner's default, for agents, functions and channels written with no
 * `project_root`. `undefined`: that owner has no default and must name a root.
 */
export type DefaultProjectRootFor = (owner: OwnerScope) => string | undefined | Promise<string | undefined>;

export type OwnerRootErrorCode = "project_root_required" | "project_root_not_owned" | "project_root_overlaps";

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
  project_root_not_owned: "This project root is not this owner's: it is another owner's or a shared catalog, where no agents, functions or channels are kept",
  // Says nothing of whose the other folder is, or what it is.
  project_root_overlaps: "This folder cannot be registered: it overlaps a folder that is not available to this owner. Choose a folder of your own",
};

export function ownerRootError(code: OwnerRootErrorCode): OwnerRootError {
  return new OwnerRootError(code, MESSAGES[code]);
}

/** What an owner may do with a project root's agent, function and channel files. */
export type RootAccess =
  /** Its files are this owner's: read, imported into its store, written and archived. */
  | "owner"
  /** A shared catalog root: pipelines run from it, and its functions run as catalog content, but nothing is written there and no agent or channel is read from it. */
  | "reader"
  /** Another owner's root: nothing of it is read or written for this owner. */
  | "none";

/**
 * Who a project root's agent, function and channel files belong to. One per Host:
 *
 * - The Host owner's default root (`defaultAgentProjectRoot(cwd)`) and the workspace catalog are the Host owner's.
 *   For every other owner they are shared catalog roots.
 * - A root exactly one owner registered (`POST /api/projects`) is that owner's.
 * - An owner other than the Host owner cannot register a folder that is, holds or sits inside another owner's
 *   folder: a registered root, a Host folder, or the default root the Host names another owner it has seen. The
 *   Host owner registers any folder, and by registering another owner's makes it a shared catalog.
 * - Registrations already stored that overlap that way give an owner other than the Host owner no write access.
 * - A root several owners registered is a shared catalog: read-only for every one of them. No owner keeps agents,
 *   functions or channels in it, and no agent or channel file there is read into anyone's store.
 * - Another owner's default root is the one the embedding Host names (`defaultProjectRoot`); it is registered for
 *   that owner the first time it is used, and refused when another owner already registered it.
 * - The Host owner may also use a directory no owner registered, as a local Host always could.
 * - A folder that holds, or sits inside, the workspace catalog or the Host owner's default root is never another
 *   owner's, apart from the default root the Host names for that owner inside them (and what is below it).
 *
 * The same rules decide which catalog roots an owner sees and may write (`resolveCatalogRoots`, through
 * `bindCatalogPolicy` on the Host's store).
 *
 * Registrations are read through `listRegisteredProjectsAllOwners`, cached for `cacheMs`, and forgotten on every
 * registration made through `register`.
 */
export class OwnerRoots {
  readonly hostOwner: OwnerScope;
  private readonly cwd: string;
  private readonly store: Pick<RunStore, "listRegisteredProjectsAllOwners" | "ensureProject" | "removeProject">;
  private readonly namedDefault: DefaultProjectRootFor | undefined;
  private readonly cacheMs: number;
  /** Owners other than the Host owner this Host has served, whose named default roots it therefore knows. */
  private readonly seen = new Map<string, OwnerScope>();
  private cachedNamed: { at: number; roots: Promise<Array<{ ownerId: string; root: string }>> } | undefined;
  private registering: Promise<unknown> = Promise.resolve();
  private cached: { at: number; owners: Promise<Map<string, Map<string, OwnerScope>>> } | undefined;

  constructor(options: {
    hostOwner: OwnerScope;
    cwd: string;
    store: Pick<RunStore, "listRegisteredProjectsAllOwners" | "ensureProject" | "removeProject">;
    defaultProjectRoot?: DefaultProjectRootFor;
    /** How long a read of every owner's registrations is reused (default 1 s). */
    cacheMs?: number;
  }) {
    this.hostOwner = options.hostOwner;
    this.cwd = options.cwd;
    this.store = options.store;
    this.namedDefault = options.defaultProjectRoot;
    this.cacheMs = options.cacheMs ?? 1_000;
    bindCatalogPolicy(options.store, this);
  }

  isHost(owner: OwnerScope): boolean {
    return sameOwner(owner, this.hostOwner);
  }

  /** The default root the embedding Host names for `owner`, if it names one. */
  async namedDefaultFor(owner: OwnerScope): Promise<string | undefined> {
    if (this.isHost(owner)) return undefined;
    if (!this.seen.has(owner.id)) {
      this.seen.set(owner.id, owner);
      this.cachedNamed = undefined;
    }
    return this.lookUpNamed(owner);
  }

  private async lookUpNamed(owner: OwnerScope): Promise<string | undefined> {
    const named = await this.namedDefault?.(owner);
    return named === undefined || named.trim() === "" ? undefined : named;
  }

  /** True when `projectRoot` holds, or sits inside, a folder that is the Host owner's. */
  private async reachesHostRoots(owner: OwnerScope, projectRoot: string): Promise<boolean> {
    const root = realpathOfNearest(projectRoot);
    const hostFolders = [workspaceCatalogPath(), defaultAgentProjectRoot(this.cwd)].map((folder) => realpathOfNearest(folder));
    if (hostFolders.some((folder) => isPathWithin(root, folder))) return true;
    const around = hostFolders.filter((folder) => isPathWithin(folder, root));
    if (around.length === 0) return false;
    // Inside a Host folder: only what the Host itself named for this owner, itself or below it.
    const named = await this.namedDefaultFor(owner);
    if (named === undefined) return true;
    const granted = realpathOfNearest(named);
    return !isPathWithin(granted, root) || around.some((folder) => isPathWithin(granted, folder));
  }

  /** The named default roots of every owner this Host knows: those it has served and those with a registration. */
  private namedRoots(): Promise<Array<{ ownerId: string; root: string }>> {
    const now = Date.now();
    if (this.cachedNamed && now - this.cachedNamed.at < this.cacheMs) return this.cachedNamed.roots;
    const roots = this.registrations().then(async (byRoot) => {
      const owners = new Map(this.seen);
      for (const registrants of byRoot.values()) {
        for (const owner of registrants.values()) if (!this.isHost(owner)) owners.set(owner.id, owner);
      }
      const found: Array<{ ownerId: string; root: string }> = [];
      for (const owner of owners.values()) {
        // One the Host cannot name right now is not known.
        const named = await this.lookUpNamed(owner).catch(() => undefined);
        if (named !== undefined) found.push({ ownerId: owner.id, root: realpathOfNearest(named) });
      }
      return found;
    });
    this.cachedNamed = { at: now, roots };
    roots.catch(() => {
      if (this.cachedNamed?.roots === roots) this.cachedNamed = undefined;
    });
    return roots;
  }

  /**
   * True when `projectRoot` is, holds or sits inside another owner's folder. A root inside the default the Host
   * names `owner` is the Host's choice: another named default, or the Host owner's registration around it, does not
   * count. `sameRegistration` also counts another owner's registration of the folder itself.
   */
  private async overlapsOthers(
    owner: OwnerScope,
    projectRoot: string,
    { sameRegistration, namedDefaults }: { sameRegistration: boolean; namedDefaults: boolean },
  ): Promise<boolean> {
    const root = realpathOfNearest(projectRoot);
    const named = await this.namedDefaultFor(owner);
    const granted = named !== undefined && isPathWithin(realpathOfNearest(named), root);
    for (const [registeredRoot, registrants] of await this.registrations()) {
      const other = realpathOfNearest(registeredRoot);
      const holds = isPathWithin(other, root);
      if (!holds && !isPathWithin(root, other)) continue;
      const others = [...registrants.values()].filter((registrant) => registrant.id !== owner.id);
      if (others.length === 0 || (!sameRegistration && other === root)) continue;
      if (granted && holds && other !== root && others.every((registrant) => this.isHost(registrant))) continue;
      return true;
    }
    if (!namedDefaults || granted) return false;
    return (await this.namedRoots()).some(
      (other) => other.ownerId !== owner.id && (isPathWithin(other.root, root) || isPathWithin(root, other.root)),
    );
  }

  /** The Host owner's own roots: its default agent root and the workspace catalog. */
  private hostRoots(): Set<string> {
    return new Set([realProjectRoot(defaultAgentProjectRoot(this.cwd)), realProjectRoot(workspaceCatalogPath())]);
  }

  /** Forget the cached registrations, after a root was registered. */
  forget(): void {
    this.cached = undefined;
    this.cachedNamed = undefined;
  }

  /** Real root path → the owners that registered it, by owner id. */
  private registrations(): Promise<Map<string, Map<string, OwnerScope>>> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < this.cacheMs) return this.cached.owners;
    const owners = this.store.listRegisteredProjectsAllOwners().then((rows) => {
      const byRoot = new Map<string, Map<string, OwnerScope>>();
      for (const { owner, row } of rows) {
        const key = realProjectRoot(row);
        const set = byRoot.get(key) ?? new Map<string, OwnerScope>();
        set.set(owner.id, owner);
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

  /** What `owner` may do with `projectRoot`'s agent, function and channel files. */
  async access(owner: OwnerScope, projectRoot: string): Promise<RootAccess> {
    const root = realProjectRoot(projectRoot);
    if (this.hostRoots().has(root)) return this.isHost(owner) ? "owner" : "reader";
    if (!this.isHost(owner) && (await this.reachesHostRoots(owner, root))) return "none";
    const registered = (await this.registrations()).get(root);
    if (registered === undefined || registered.size === 0) return this.isHost(owner) ? "owner" : "none";
    if (!registered.has(owner.id)) return "none";
    if (registered.size > 1) return "reader";
    if (this.isHost(owner)) return "owner";
    const overlapping = await this.overlapsOthers(owner, root, { sameRegistration: false, namedDefaults: true });
    return overlapping ? "reader" : "owner";
  }

  /** `access` for a root read from `owner`'s own registrations, which the cache may not have seen yet. */
  async accessOfRegistered(owner: OwnerScope, projectRoot: string): Promise<RootAccess> {
    const access = await this.access(owner, projectRoot);
    if (access !== "none") return access;
    this.forget();
    return this.access(owner, projectRoot);
  }

  /**
   * The one owner `projectRoot`'s files belong to: the Host owner for its own roots and for a root no owner
   * registered, the sole registrant otherwise. `undefined` for a shared catalog root, which is nobody's.
   */
  async ownerOf(projectRoot: string): Promise<OwnerScope | undefined> {
    const root = realProjectRoot(projectRoot);
    if (this.hostRoots().has(root)) return this.hostOwner;
    const registered = (await this.registrations()).get(root);
    if (registered === undefined || registered.size === 0) return this.hostOwner;
    const sole = registered.size === 1 ? [...registered.values()][0] : undefined;
    if (sole === undefined || this.isHost(sole)) return sole;
    return (await this.owns(sole, root)) ? sole : undefined;
  }

  /** Every owner that owns a root on this Host: the Host owner first, then each sole registrant of a root, once. */
  async owners(): Promise<OwnerScope[]> {
    const owners = new Map<string, OwnerScope>([[this.hostOwner.id, this.hostOwner]]);
    for (const [root, registered] of await this.registrations()) {
      if (registered.size !== 1 || this.hostRoots().has(root)) continue;
      const owner = [...registered.values()][0]!;
      if (!owners.has(owner.id)) owners.set(owner.id, owner);
    }
    return [...owners.values()];
  }

  /** True when `owner` may keep agent, function and channel files in `projectRoot`. */
  async owns(owner: OwnerScope, projectRoot: string): Promise<boolean> {
    return (await this.access(owner, projectRoot)) === "owner";
  }

  /** True when `owner` may run `projectRoot`'s functions as catalog content: its own root or a shared catalog root. */
  async mayRead(owner: OwnerScope, projectRoot: string): Promise<boolean> {
    return (await this.access(owner, projectRoot)) !== "none";
  }

  /** Throws `project_root_not_owned` unless `owner` may use `projectRoot`. */
  async check(owner: OwnerScope, projectRoot: string): Promise<void> {
    if (!(await this.owns(owner, projectRoot))) throw ownerRootError("project_root_not_owned");
  }

  /**
   * Registers `projectRoot` for `owner` (`RunStore.ensureProject`), to run pipelines from it. The Host owner may
   * register any folder. Another owner is refused with `project_root_overlaps` when the folder is, holds or sits
   * inside another owner's, unless it registered that folder before.
   */
  register(owner: OwnerScope, projectRoot: string): Promise<string> {
    return this.registerChecked(owner, projectRoot, { namedDefaults: true });
  }

  /** One at a time, so two owners cannot both pass the check for overlapping folders. */
  private registerChecked(owner: OwnerScope, projectRoot: string, check: { namedDefaults: boolean }): Promise<string> {
    const registered = this.registering.then(async () => {
      if (!this.isHost(owner)) await this.refuseOverlap(owner, projectRoot, check.namedDefaults);
      try {
        return await this.store.ensureProject(owner, projectRoot);
      } finally {
        this.forget();
      }
    });
    this.registering = registered.catch(() => undefined);
    return registered;
  }

  private async refuseOverlap(owner: OwnerScope, projectRoot: string, namedDefaults: boolean): Promise<void> {
    this.forget();
    const root = realpathOfNearest(projectRoot);
    const already = [...(await this.registrations())].some(
      ([registeredRoot, registrants]) => registrants.has(owner.id) && realpathOfNearest(registeredRoot) === root,
    );
    if (already) return;
    if (
      (await this.reachesHostRoots(owner, root)) ||
      (await this.overlapsOthers(owner, root, { sameRegistration: true, namedDefaults }))
    ) {
      throw ownerRootError("project_root_overlaps");
    }
  }

  /**
   * Removes `owner`'s registration of `projectRoot` (`RunStore.removeProject`). Who owns the root's files is read again
   * from the registrations left: a root that was shared becomes the sole remaining registrant's, and a root no owner
   * registers any more is nobody's but the Host owner's. Files on disk are not touched. False when `owner` had not
   * registered it.
   */
  async unregister(owner: OwnerScope, projectRoot: string): Promise<boolean> {
    try {
      return await this.store.removeProject(owner, projectRoot);
    } finally {
      this.forget();
    }
  }

  /**
   * Where `owner`'s agents, functions and channels go when no root is named: the Host owner's default agent root,
   * or the root the embedding Host names for that owner (registered on first use). Throws `project_root_required`
   * when there is none, and `project_root_not_owned` when another owner registered the named root.
   */
  async defaultRoot(owner: OwnerScope): Promise<string> {
    if (this.isHost(owner)) return defaultAgentProjectRoot(this.cwd);
    const named = await this.namedDefault?.(owner);
    if (named === undefined || named.trim() === "") throw ownerRootError("project_root_required");
    const access = await this.access(owner, named);
    if (access === "owner") return realProjectRoot(named);
    // Registering a root another owner holds would make it a shared catalog and take it from them.
    if (access !== "none" || (await this.registeredByAnyone(named))) throw ownerRootError("project_root_not_owned");
    ensureProjectRootDirectory(named);
    // What the Host names is checked against what is registered, not against its other names.
    const registered = await this.registerChecked(owner, named, { namedDefaults: false }).catch((error: unknown) => {
      if (isOwnerRootError(error)) throw ownerRootError("project_root_not_owned");
      throw error;
    });
    if (!(await this.owns(owner, registered))) throw ownerRootError("project_root_not_owned");
    return registered;
  }

  private async registeredByAnyone(projectRoot: string): Promise<boolean> {
    const root = realProjectRoot(projectRoot);
    if (this.hostRoots().has(root)) return true;
    return ((await this.registrations()).get(root)?.size ?? 0) > 0;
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

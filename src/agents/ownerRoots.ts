import path from "node:path";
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

/** How long the Host's `defaultProjectRoot` is waited for before its answer counts as unknown. */
const NAMED_DEFAULT_TIMEOUT_MS = 2_000;

/** Paths, then each folder above them. */
function selfAndAbove(folder: string): string[] {
  const chain = [folder];
  for (let at = folder; path.dirname(at) !== at; at = path.dirname(at)) chain.push(path.dirname(at));
  return chain;
}

/** One read of every owner's registrations, each folder resolved once. All later comparisons are of strings. */
type Registrations = {
  /** Canonical root → the owners that registered it, by owner id. */
  byRoot: Map<string, Map<string, OwnerScope>>;
  /** A folder → the registered roots at or below it. */
  under: Map<string, string[]>;
  /** A registration as stored, and its canonical form, → the canonical form. */
  canonical: Map<string, string>;
  /** The workspace catalog and the Host owner's default root. */
  hostFolders: string[];
  /** The named default roots known, by folder: who is named it, and who is named something below it. */
  named?: Promise<{ at: Map<string, Set<string>>; below: Map<string, Set<string>> }>;
};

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
  /** True when the Host, not the user, picks the folder and file names of what is created. */
  readonly hostPlacesFiles: boolean;
  private readonly cwd: string;
  private readonly store: Pick<RunStore, "listRegisteredProjectsAllOwners" | "ensureProject" | "removeProject">;
  private readonly namedDefault: DefaultProjectRootFor | undefined;
  private readonly cacheMs: number;
  private readonly namedTimeoutMs: number;
  /** Owners other than the Host owner this Host has served, whose named default roots it therefore knows. */
  private readonly seen = new Map<string, OwnerScope>();
  private registering: Promise<unknown> = Promise.resolve();
  private cached: { at: number; read: Promise<Registrations> } | undefined;
  /** The last call of `defaultProjectRoot` per owner, answered or not, reused for `cacheMs`. `null`: it failed. */
  private readonly named = new Map<string, { at: number; answer: Promise<string | null | undefined> }>();

  constructor(options: {
    hostOwner: OwnerScope;
    cwd: string;
    store: Pick<RunStore, "listRegisteredProjectsAllOwners" | "ensureProject" | "removeProject">;
    defaultProjectRoot?: DefaultProjectRootFor;
    /** How long a read of every owner's registrations is reused (default 1 s). */
    cacheMs?: number;
    /** How long `defaultProjectRoot` is waited for (default 2 s). */
    namedTimeoutMs?: number;
    hostPlacesFiles?: boolean;
  }) {
    this.hostOwner = options.hostOwner;
    this.hostPlacesFiles = options.hostPlacesFiles === true;
    this.cwd = options.cwd;
    this.store = options.store;
    this.namedDefault = options.defaultProjectRoot;
    this.cacheMs = options.cacheMs ?? 1_000;
    this.namedTimeoutMs = options.namedTimeoutMs ?? NAMED_DEFAULT_TIMEOUT_MS;
    bindCatalogPolicy(options.store, this);
  }

  isHost(owner: OwnerScope): boolean {
    return sameOwner(owner, this.hostOwner);
  }

  /** The default root the embedding Host names for `owner`, if it names one. */
  async namedDefaultFor(owner: OwnerScope): Promise<string | undefined> {
    return (await this.resolveNamed(owner)) ?? undefined;
  }

  /**
   * True when `owner` does not see the workspace catalog: the Host names it a default root, or the Host could not
   * say whether it does, which counts as if it did.
   */
  async hidesWorkspace(owner: OwnerScope): Promise<boolean> {
    return (await this.resolveNamed(owner)) !== undefined;
  }

  private async resolveNamed(owner: OwnerScope): Promise<string | null | undefined> {
    if (this.isHost(owner)) return undefined;
    if (!this.seen.has(owner.id)) {
      this.seen.set(owner.id, owner);
      void this.cached?.read.then((registrations) => delete registrations.named, () => undefined);
    }
    return this.askNamed(owner);
  }

  /** Never throws and never waits long: `null` when `defaultProjectRoot` fails or is late for one owner. */
  private askNamed(owner: OwnerScope): Promise<string | null | undefined> {
    if (!this.namedDefault) return Promise.resolve(undefined);
    let known = this.named.get(owner.id);
    if (!known || Date.now() - known.at >= this.cacheMs) {
      const answer: Promise<string | null | undefined> = Promise.resolve()
        .then(() => this.namedDefault?.(owner))
        .then(
          (named) => (named === undefined || named.trim() === "" ? undefined : named),
          (error: unknown) => {
            console.warn(`defaultProjectRoot failed for an owner: ${error instanceof Error ? error.message : String(error)}`);
            return null;
          },
        );
      known = { at: Date.now(), answer };
      this.named.set(owner.id, known);
    }
    const { answer } = known;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        console.warn("defaultProjectRoot did not answer in time for an owner");
        resolve(null);
      }, this.namedTimeoutMs);
      void answer.then((named) => {
        clearTimeout(timer);
        resolve(named);
      });
    });
  }

  /** Forget the cached registrations, after a root was registered. */
  forget(): void {
    this.cached = undefined;
  }

  private registrations(): Promise<Registrations> {
    const now = Date.now();
    if (this.cached && now - this.cached.at < this.cacheMs) return this.cached.read;
    const read = this.store.listRegisteredProjectsAllOwners().then((rows) => {
      const registrations: Registrations = {
        byRoot: new Map(),
        under: new Map(),
        canonical: new Map(),
        hostFolders: [workspaceCatalogPath(), defaultAgentProjectRoot(this.cwd)].map((folder) => realpathOfNearest(folder)),
      };
      const { byRoot, under, canonical } = registrations;
      for (const { owner, row } of rows) {
        let root = canonical.get(row);
        if (root === undefined) {
          root = realpathOfNearest(row);
          canonical.set(row, root);
          canonical.set(root, root);
        }
        let owners = byRoot.get(root);
        if (!owners) {
          owners = new Map();
          byRoot.set(root, owners);
          for (const folder of selfAndAbove(root)) {
            const below = under.get(folder);
            if (below) below.push(root);
            else under.set(folder, [root]);
          }
        }
        owners.set(owner.id, owner);
      }
      return registrations;
    });
    this.cached = { at: now, read };
    // A failed read is not reused.
    read.catch(() => {
      if (this.cached?.read === read) this.cached = undefined;
    });
    return read;
  }

  /** The named default roots of every owner this Host knows: those it has served and those with a registration. */
  private namedRoots(registrations: Registrations): NonNullable<Registrations["named"]> {
    registrations.named ??= (async () => {
      const owners = new Map(this.seen);
      for (const registrants of registrations.byRoot.values()) {
        for (const owner of registrants.values()) if (!this.isHost(owner)) owners.set(owner.id, owner);
      }
      const at = new Map<string, Set<string>>();
      const below = new Map<string, Set<string>>();
      const add = (map: Map<string, Set<string>>, folder: string, id: string) =>
        map.get(folder)?.add(id) ?? map.set(folder, new Set([id]));
      await Promise.all(
        [...owners.values()].map(async (owner) => {
          const named = await this.askNamed(owner);
          if (!named) return;
          const root = realpathOfNearest(named);
          add(at, root, owner.id);
          for (const folder of selfAndAbove(root)) add(below, folder, owner.id);
        }),
      );
      return { at, below };
    })();
    return registrations.named;
  }

  private canonical(registrations: Registrations, projectRoot: string): string {
    return registrations.canonical.get(projectRoot) ?? realpathOfNearest(projectRoot);
  }

  /** The default the Host names `owner`, canonical, when `root` is it or lies below it. */
  private async grantedBy(owner: OwnerScope, root: string): Promise<string | undefined> {
    const named = await this.namedDefaultFor(owner);
    if (named === undefined) return undefined;
    const canonical = realpathOfNearest(named);
    return isPathWithin(canonical, root) ? canonical : undefined;
  }

  /** True when `root` holds, or sits inside, a folder that is the Host owner's. */
  private async reachesHostRoots(registrations: Registrations, owner: OwnerScope, root: string): Promise<boolean> {
    const { hostFolders } = registrations;
    if (hostFolders.some((folder) => isPathWithin(root, folder))) return true;
    const around = hostFolders.filter((folder) => isPathWithin(folder, root));
    if (around.length === 0) return false;
    // Inside a Host folder: only what the Host itself named for this owner, itself or below it.
    const granted = await this.grantedBy(owner, root);
    return granted === undefined || around.some((folder) => isPathWithin(granted, folder));
  }

  /**
   * True when `root` is, holds or sits inside another owner's folder. A root inside the default the Host names
   * `owner` is the Host's choice: another named default, or the Host owner's registration around it, does not count.
   * `sameRegistration` also counts another owner's registration of the folder itself.
   */
  private async overlapsOthers(
    registrations: Registrations,
    owner: OwnerScope,
    root: string,
    { sameRegistration, namedDefaults }: { sameRegistration: boolean; namedDefaults: boolean },
  ): Promise<boolean> {
    const { byRoot, under } = registrations;
    const granted = (await this.grantedBy(owner, root)) !== undefined;
    const above = selfAndAbove(root);
    for (const other of above) {
      const registrants = byRoot.get(other);
      if (!registrants || (!sameRegistration && other === root)) continue;
      const others = [...registrants.values()].filter((registrant) => registrant.id !== owner.id);
      if (others.length === 0) continue;
      if (granted && other !== root && others.every((registrant) => this.isHost(registrant))) continue;
      return true;
    }
    for (const other of under.get(root) ?? []) {
      if (other !== root && [...byRoot.get(other)!.keys()].some((id) => id !== owner.id)) return true;
    }
    if (!namedDefaults || granted) return false;
    const named = await this.namedRoots(registrations);
    const another = (ids: Set<string> | undefined) => ids !== undefined && (ids.size > 1 || !ids.has(owner.id));
    return another(named.below.get(root)) || above.some((folder) => another(named.at.get(folder)));
  }

  /** True when `owner` may write `folder`: it is, or is inside, a root the owner owns. */
  async ownsFolder(owner: OwnerScope, folder: string): Promise<boolean> {
    if (this.isHost(owner)) return true;
    const named = await this.namedDefaultFor(owner);
    if (named !== undefined) await this.defaultRoot(owner).catch(() => undefined);
    const registrations = await this.registrations();
    for (const root of selfAndAbove(realpathOfNearest(folder))) {
      if (registrations.byRoot.get(root)?.has(owner.id) && (await this.owns(owner, root))) return true;
    }
    return false;
  }

  /** The roots `owner` owns, canonical. */
  async ownedFolders(owner: OwnerScope): Promise<string[]> {
    const named = await this.namedDefaultFor(owner);
    if (named !== undefined) await this.defaultRoot(owner).catch(() => undefined);
    const folders: string[] = [];
    for (const [root, registrants] of (await this.registrations()).byRoot) {
      if (registrants.has(owner.id) && (await this.owns(owner, root))) folders.push(root);
    }
    return folders;
  }

  /** What `owner` may do with `projectRoot`'s agent, function and channel files. */
  async access(owner: OwnerScope, projectRoot: string): Promise<RootAccess> {
    const registrations = await this.registrations();
    const root = this.canonical(registrations, projectRoot);
    if (registrations.hostFolders.includes(root)) return this.isHost(owner) ? "owner" : "reader";
    if (!this.isHost(owner) && (await this.reachesHostRoots(registrations, owner, root))) return "none";
    const registered = registrations.byRoot.get(root);
    if (registered === undefined) return this.isHost(owner) ? "owner" : "none";
    if (!registered.has(owner.id)) return "none";
    if (registered.size > 1) return "reader";
    if (this.isHost(owner)) return "owner";
    const overlapping = await this.overlapsOthers(registrations, owner, root, { sameRegistration: false, namedDefaults: true });
    return overlapping ? "reader" : "owner";
  }

  /** `access` for a root read from `owner`'s own registrations, which the cache may not have seen yet. */
  async accessOfRegistered(owner: OwnerScope, projectRoot: string): Promise<RootAccess> {
    const access = await this.access(owner, projectRoot);
    if (access !== "none") return access;
    const registrations = await this.registrations();
    if (registrations.byRoot.get(this.canonical(registrations, projectRoot))?.has(owner.id)) return access;
    this.forget();
    return this.access(owner, projectRoot);
  }

  /**
   * The one owner `projectRoot`'s files belong to: the Host owner for its own roots and for a root no owner
   * registered, the sole registrant otherwise. `undefined` for a shared catalog root, which is nobody's.
   */
  async ownerOf(projectRoot: string): Promise<OwnerScope | undefined> {
    const registrations = await this.registrations();
    const root = this.canonical(registrations, projectRoot);
    if (registrations.hostFolders.includes(root)) return this.hostOwner;
    const registered = registrations.byRoot.get(root);
    if (registered === undefined) return this.hostOwner;
    const sole = registered.size === 1 ? [...registered.values()][0] : undefined;
    if (sole === undefined || this.isHost(sole)) return sole;
    return (await this.owns(sole, root)) ? sole : undefined;
  }

  /** Every owner that owns a root on this Host: the Host owner first, then each sole registrant of a root, once. */
  async owners(): Promise<OwnerScope[]> {
    const owners = new Map<string, OwnerScope>([[this.hostOwner.id, this.hostOwner]]);
    const { byRoot, hostFolders } = await this.registrations();
    for (const [root, registered] of byRoot) {
      if (registered.size !== 1 || hostFolders.includes(root)) continue;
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
  private async registerChecked(owner: OwnerScope, projectRoot: string, check: { namedDefaults: boolean }): Promise<string> {
    // The Host's callback is asked before the queue, so a slow one does not hold up everyone else's registration.
    if (!this.isHost(owner) && check.namedDefaults) {
      await this.namedDefaultFor(owner);
      await this.namedRoots(await this.registrations());
    }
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
    const registrations = await this.registrations();
    const root = realpathOfNearest(projectRoot);
    if (registrations.byRoot.get(root)?.has(owner.id)) return;
    if (
      (await this.reachesHostRoots(registrations, owner, root)) ||
      (await this.overlapsOthers(registrations, owner, root, { sameRegistration: true, namedDefaults }))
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
    const named = await this.namedDefaultFor(owner);
    if (named === undefined) throw ownerRootError("project_root_required");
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
    const registrations = await this.registrations();
    const root = this.canonical(registrations, projectRoot);
    return registrations.hostFolders.includes(root) || registrations.byRoot.has(root);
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

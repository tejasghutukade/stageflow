import path from "node:path";
import { sameOwner, type OwnerScope } from "../owner/ownerScope.js";
import { ownerSecretsDirName } from "../secrets/fileSecretSource.js";
import type { SecretSource } from "../secrets/secretSource.js";
import type { ConsumerAuthorization } from "./authorization.js";
import { ConsumerIdentityRuntime, type IdentitySettingsStore } from "./runtime.js";
import type { IdentityStorePort } from "./storePort.js";

export type OwnerConsumerIdentitiesOptions = {
  hostOwner: OwnerScope;
  /** `$STAGEFLOW_HOME`. The Host owner's identity stays under `identity/`; another owner's is under `owners/<digest>/identity/`. */
  homeDir: string;
  secretSource: SecretSource;
  workspaceId?: string;
  allowLoopback?: boolean;
  /**
   * An embedding Host's identity database and settings, for every owner. Without them each owner's are files under
   * `homeDir`. With them nothing of identity but its secrets is on the Host's disk.
   */
  stores?: { store: IdentityStorePort; settings: IdentitySettingsStore };
};

/** Where `owner`'s managed consumer identity keeps its settings and database. */
export function ownerIdentityHome(homeDir: string, owner: OwnerScope, hostOwner: OwnerScope): string {
  return sameOwner(owner, hostOwner) ? homeDir : path.join(homeDir, "owners", ownerSecretsDirName(owner));
}

/**
 * Host-managed consumer identity, one per owner: each owner switches identity on, picks its engine and keeps its
 * order API settings, database and secrets apart from every other owner's. The Host owner's stays where it was. A
 * runtime is opened the first time its owner is asked for.
 */
export class OwnerConsumerIdentities {
  private readonly options: OwnerConsumerIdentitiesOptions;
  private readonly runtimes = new Map<string, ConsumerIdentityRuntime>();
  /** Settings being read from the settings store, per owner. */
  private readonly loading = new Map<string, Promise<void>>();

  constructor(options: OwnerConsumerIdentitiesOptions) {
    this.options = options;
  }

  /** `owner`'s identity runtime, loaded from its saved settings on first use. */
  forOwner(owner: OwnerScope): ConsumerIdentityRuntime {
    let runtime = this.runtimes.get(owner.id);
    if (runtime !== undefined) return runtime;
    runtime = new ConsumerIdentityRuntime({
      owner,
      homeDir: ownerIdentityHome(this.options.homeDir, owner, this.options.hostOwner),
      secretSource: this.options.secretSource,
      ...(this.options.workspaceId ? { workspaceId: this.options.workspaceId } : {}),
      allowLoopback: this.options.allowLoopback === true,
      ...(this.options.stores ? { store: this.options.stores.store, settingsStore: this.options.stores.settings } : {}),
    });
    this.runtimes.set(owner.id, runtime);
    const stores = this.options.stores;
    if (stores === undefined) {
      runtime.init();
    } else {
      // Off until its saved settings are read: `ready` waits for them, and the Host reads every owner's at start.
      const loaded = stores.settings.get(owner).then(
        (saved) => runtime.init(saved),
        () => undefined,
      );
      this.loading.set(owner.id, loaded);
    }
    return runtime;
  }

  /** Resolves once `owner`'s saved settings are in effect. */
  async ready(owner: OwnerScope): Promise<ConsumerIdentityRuntime> {
    const runtime = this.forOwner(owner);
    await this.loading.get(owner.id);
    return runtime;
  }

  /** `owner`'s consumer authorization, when it switched identity on. */
  current(owner: OwnerScope): ConsumerAuthorization | undefined {
    return this.forOwner(owner).current();
  }

  /** Open the Host owner's runtime at start, as before. */
  init(): void {
    this.forOwner(this.options.hostOwner);
  }

  /** Read the saved settings of every listed owner, so their identity is on from the first request. */
  async load(owners: OwnerScope[]): Promise<void> {
    await Promise.all([this.options.hostOwner, ...owners].map((owner) => this.ready(owner)));
  }

  close(): void {
    for (const runtime of this.runtimes.values()) runtime.close();
    this.runtimes.clear();
  }
}

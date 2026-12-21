import path from "node:path";
import { sameOwner, type OwnerScope } from "../owner/ownerScope.js";
import { ownerSecretsDirName } from "../secrets/fileSecretSource.js";
import type { SecretSource } from "../secrets/secretSource.js";
import type { ConsumerAuthorization } from "./authorization.js";
import { ConsumerIdentityRuntime } from "./runtime.js";

export type OwnerConsumerIdentitiesOptions = {
  hostOwner: OwnerScope;
  /** `$STAGEFLOW_HOME`. The Host owner's identity stays under `identity/`; another owner's is under `owners/<digest>/identity/`. */
  homeDir: string;
  secretSource: SecretSource;
  workspaceId?: string;
  allowLoopback?: boolean;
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
    });
    runtime.init();
    this.runtimes.set(owner.id, runtime);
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

  close(): void {
    for (const runtime of this.runtimes.values()) runtime.close();
    this.runtimes.clear();
  }
}

import path from "node:path";
import { requestOwnerOr } from "../owner/context.js";
import { sameOwner, type OwnerScope } from "../owner/ownerScope.js";
import type { SecretSource } from "../secrets/secretSource.js";
import type { ChannelHost } from "./host.js";
import { ownerConnectionsFile, readsHostConnections } from "./registry.js";
import { ChannelSecretStore } from "./secretStore.js";
import { startChannelService, type ChannelListing, type ChannelMeta, type ChannelService } from "./service.js";
import type { ConnectionHealth } from "./types.js";

export type OwnerChannelServicesOptions = {
  hostOwner: OwnerScope;
  /** The local owner's project directory: its `connections.yaml` (or `$STAGEFLOW_HOME/connections.yaml`) as before. */
  cwd: string;
  secretSource: SecretSource;
  /** Called after any owner's connections change, so private hosts that read the same configuration reload. */
  onReload?: (owner: OwnerScope) => void | Promise<void>;
  /** Called once when the Host owner's service stops. */
  onStop?: () => Promise<void>;
};

/**
 * One channel service per owner. The local owner keeps today's connections file and its environment's `env:`
 * references. Every other owner has its own connections file (`ownerConnectionsFile`), its own secrets, and no
 * `env:` references, so no owner can send with another owner's connections or the Host's tokens. Services start on
 * first use.
 *
 * As a `ChannelService` it acts for the current owner: the request's, else the Host owner. Code that runs outside a
 * request (stage runs, agent listeners) names the owner with `forOwner` or `hostFor`.
 */
export class OwnerChannelServices implements ChannelService {
  private readonly options: OwnerChannelServicesOptions;
  private readonly services = new Map<string, ChannelService>();
  private stopped = false;

  constructor(options: OwnerChannelServicesOptions) {
    this.options = options;
    this.forOwner(options.hostOwner);
  }

  get hostOwner(): OwnerScope {
    return this.options.hostOwner;
  }

  /** The channel service of `owner`, started on first use. */
  forOwner(owner: OwnerScope): ChannelService {
    let service = this.services.get(owner.id);
    if (service !== undefined) return service;
    const local = readsHostConnections(owner);
    service = startChannelService(local ? this.options.cwd : path.dirname(ownerConnectionsFile(owner)), {
      owner,
      secrets: new ChannelSecretStore(this.options.secretSource, owner),
      // Another owner's one file serves all its projects.
      ...(local ? {} : { ownerWide: true }),
      onReload: () => this.options.onReload?.(owner),
      ...(sameOwner(owner, this.options.hostOwner) ? { onStop: async () => { await this.options.onStop?.(); } } : {}),
    });
    this.services.set(owner.id, service);
    return service;
  }

  /** The channel host of `owner`; `open` it before reading its registry. */
  hostFor(owner: OwnerScope): ChannelHost | undefined {
    if (this.stopped) return undefined;
    return this.forOwner(owner).lazyHost();
  }

  private get current(): ChannelService {
    return this.forOwner(requestOwnerOr(this.options.hostOwner));
  }

  meta(): ChannelMeta {
    return this.current.meta();
  }

  list(): Promise<ChannelListing> {
    return this.current.list();
  }

  checkNow(id: string): Promise<ConnectionHealth | undefined> {
    return this.current.checkNow(id);
  }

  test(input: unknown): Promise<ConnectionHealth> {
    return this.current.test(input);
  }

  validateTarget(id: string, input: unknown): Promise<{ ok: true } | { ok: false; issues: string[] }> {
    return this.current.validateTarget(id, input);
  }

  create(input: unknown): Promise<{ id: string; health: ConnectionHealth }> {
    return this.current.create(input);
  }

  update(id: string, input: unknown): Promise<{ health?: ConnectionHealth }> {
    return this.current.update(id, input);
  }

  remove(id: string): Promise<void> {
    return this.current.remove(id);
  }

  /** The current owner's loaded host. */
  host(): Promise<ChannelHost | undefined> {
    return this.current.host();
  }

  lazyHost(): ChannelHost {
    return this.current.lazyHost();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    const services = [...this.services.values()];
    this.services.clear();
    await Promise.all(services.map((service) => service.stop()));
  }
}

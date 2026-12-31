import type { ChannelHost } from "../../channels/host.js";
import type { ContactInfo } from "../../channels/types.js";
import type { ConsumerAuthorization } from "../../identity/authorization.js";
import { runWithoutAccess } from "../../owner/access.js";
import { runWithOwner } from "../../owner/context.js";
import { sameOwner, type OwnerScope } from "../../owner/ownerScope.js";
import type { AgentChatController } from "../chatTurn.js";
import { agentRootKey, type AgentRoot, type AgentRootsSource } from "../projectRoot.js";
import type { AgentService } from "../service.js";
import { agentProjectKey } from "../store.js";
import type { AgentStorePort } from "../storePort.js";
import { channelInboundConnections } from "./channelConnections.js";
import { ReplyDelivery } from "./delivery.js";
import { AgentInboundRouter, type InboundConnections, type InboundResponse } from "./inbound.js";
import type { AgentInboundMessage } from "./port.js";
import { ChannelSupervisor } from "./supervisor.js";

type Headers = Record<string, string | undefined>;

/**
 * `service` with every call made as `owner`: listener, timer and retry work runs outside a request, and a callback
 * may be started by another owner's change, so the owner is named on each call rather than read from the caller.
 */
export function serviceAs<T extends object>(target: T, owner: OwnerScope): T {
  const wrapped = new WeakMap<object, unknown>();
  const wrap = <V extends object>(value: V): V =>
    new Proxy(value, {
      get(object, property, receiver) {
        const member = Reflect.get(object, property, receiver) as unknown;
        if (typeof member === "function") {
          return (...args: unknown[]) => runWithOwner(owner, () => (member as (...a: unknown[]) => unknown).apply(object, args));
        }
        if (member !== null && typeof member === "object") {
          let inner = wrapped.get(member) as object | undefined;
          if (inner === undefined) wrapped.set(member, (inner = wrap(member)));
          return inner;
        }
        return member;
      },
    });
  return wrap(target);
}

/** One owner's channel work: its reply delivery, its listeners, and an inbound router per root it serves. */
type OwnerUnit = {
  owner: OwnerScope;
  roots: string[];
  connections: InboundConnections;
  delivery: ReplyDelivery;
  routers: Map<string, AgentInboundRouter>;
  listeners: ChannelSupervisor | undefined;
};

export type OwnerCommunicationsOptions = {
  /** The (owner, root) pairs agents are served from: only roots their owner owns. */
  roots: AgentRootsSource;
  hostOwner: OwnerScope;
  service: AgentService;
  chat: Pick<AgentChatController, "send">;
  store: Pick<AgentStorePort, "getSession">;
  /** The channel host of an owner's connections. */
  channels: (owner: OwnerScope) => ChannelHost | undefined;
  /** Consumer identity of an owner, when that owner has it. */
  consumerAuthorization: (owner: OwnerScope) => ConsumerAuthorization | undefined;
  /** Hold streams open to AgentMail and iMessage. Only a running Host does this. */
  listen: boolean;
  /** How often the root list is read again (default 30 s). */
  intervalMs?: number;
  logError: (message: string) => void;
};

/**
 * Agents' channels for every owner of a Host: each owner's connections, inbound webhooks, held-open listeners and
 * reply delivery, over the agent roots that owner owns. A plain local Host has one owner, so one set, as before.
 */
export class OwnerCommunications {
  private readonly options: OwnerCommunicationsOptions;
  private readonly units = new Map<string, OwnerUnit>();
  private refreshing: Promise<void> | undefined;
  private timer: NodeJS.Timeout | undefined;
  private stopped = false;

  constructor(options: OwnerCommunicationsOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    await this.refresh();
    this.timer = setInterval(() => void this.refresh(), this.options.intervalMs ?? 30_000);
    this.timer.unref?.();
  }

  /** Read the root list again: serve new owners and roots, retire the ones no longer listed. */
  refresh(): Promise<void> {
    return (this.refreshing ??= this.doRefresh().finally(() => {
      this.refreshing = undefined;
    }));
  }

  private async doRefresh(): Promise<void> {
    if (this.stopped) return;
    let roots: AgentRoot[];
    try {
      roots = await this.options.roots();
    } catch (error) {
      this.options.logError(`agent channel roots could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    const byOwner = new Map<string, { owner: OwnerScope; roots: string[] }>();
    // The Host owner is always served, with no roots when none is listed, so its webhooks answer as before.
    byOwner.set(this.options.hostOwner.id, { owner: this.options.hostOwner, roots: [] });
    const seen = new Set<string>();
    for (const root of roots) {
      const key = agentRootKey(root);
      if (seen.has(key)) continue;
      seen.add(key);
      const entry = byOwner.get(root.owner.id) ?? { owner: root.owner, roots: [] };
      entry.roots.push(root.projectRoot);
      byOwner.set(root.owner.id, entry);
    }
    for (const [id, unit] of [...this.units]) {
      if (byOwner.has(id)) continue;
      this.units.delete(id);
      await this.stopUnit(unit);
    }
    for (const [id, { owner, roots: ownerRoots }] of byOwner) {
      const existing = this.units.get(id);
      if (existing) {
        const changed = existing.roots.join("\0") !== ownerRoots.join("\0");
        existing.roots = ownerRoots;
        this.syncRouters(existing);
        if (changed) void existing.listeners?.reconcile();
        continue;
      }
      const unit = this.makeUnit(owner, ownerRoots);
      this.units.set(id, unit);
      await runWithoutAccess(() => runWithOwner(owner, async () => {
        unit.listeners?.start();
        if (this.options.listen) await unit.delivery.start();
      })).catch((error: unknown) => this.options.logError(`agent channels failed to start for an owner: ${String(error)}`));
    }
  }

  private makeUnit(owner: OwnerScope, roots: string[]): OwnerUnit {
    const service = serviceAs(this.options.service, owner);
    const connections = channelInboundConnections(() => this.options.channels(owner));
    const unit: OwnerUnit = { owner, roots, connections, routers: new Map(), listeners: undefined, delivery: undefined! };
    const options = this.options;
    unit.delivery = new ReplyDelivery({
      service,
      projectRoot: (sessionId) => this.rootOfSession(unit, sessionId),
      get consumerAuthorization() { return options.consumerAuthorization(owner); },
      reply: (connectionId, to, text, key) => connections.reply(connectionId, to, text, key),
      log: options.logError,
    });
    this.syncRouters(unit);
    if (options.listen) {
      unit.listeners = new ChannelSupervisor({
        service,
        projectRoot: async () => unit.roots,
        resolve: async (id) => connections.resolve?.(id),
        deliver: (message) => this.deliver(owner, message),
        log: options.logError,
      });
    }
    return unit;
  }

  private syncRouters(unit: OwnerUnit): void {
    const wanted = new Set(unit.roots);
    for (const root of [...unit.routers.keys()]) if (!wanted.has(root)) unit.routers.delete(root);
    const options = this.options;
    for (const root of unit.roots) {
      if (unit.routers.has(root)) continue;
      unit.routers.set(
        root,
        new AgentInboundRouter({
          service: serviceAs(options.service, unit.owner),
          chat: options.chat,
          connections: unit.connections,
          projectRoot: root,
          get consumerAuthorization() { return options.consumerAuthorization(unit.owner); },
          logError: options.logError,
          delivery: unit.delivery,
        }),
      );
    }
  }

  private async rootOfSession(unit: OwnerUnit, sessionId: string): Promise<string | undefined> {
    const session = await runWithOwner(unit.owner, () => this.options.store.getSession(unit.owner, sessionId));
    if (!session || !("projectKey" in session)) return unit.roots[0];
    return unit.roots.find((root) => agentProjectKey(root) === session.projectKey);
  }

  private async stopUnit(unit: OwnerUnit): Promise<void> {
    unit.delivery.stop();
    await unit.listeners?.stop();
  }

  private unitFor(owner: OwnerScope): OwnerUnit | undefined {
    return this.units.get(owner.id);
  }

  /** The router of the owner's root whose enabled agent answers on `connectionId`; else the owner's first root's. */
  private async routerFor(owner: OwnerScope, connectionId: string, fresh = false): Promise<AgentInboundRouter | undefined> {
    const unit = this.unitFor(owner);
    // An owner or root listed since the last read is picked up on its first message.
    if (unit === undefined) return fresh ? undefined : (await this.refresh(), this.routerFor(owner, connectionId, true));
    const service = serviceAs(this.options.service, owner);
    for (const root of unit.roots) {
      const agents = await service.list(root).catch(() => []);
      if (agents.some((agent) => agent.enabled && agent.channelConnection === connectionId)) return unit.routers.get(root);
    }
    if (!fresh) {
      await this.refresh();
      return this.routerFor(owner, connectionId, true);
    }
    return unit.roots[0] !== undefined ? unit.routers.get(unit.roots[0]) : undefined;
  }

  /** A provider webhook for `owner`'s connection. Unknown owners and connections answer 404. */
  async handle(owner: OwnerScope, connectionId: string, headers: Headers, rawBody: string): Promise<InboundResponse> {
    const router = await this.routerFor(owner, connectionId);
    if (router === undefined) return { status: 404 };
    return runWithOwner(owner, () => router.handle(connectionId, headers, rawBody));
  }

  /** A message a listener of `owner` received. */
  async deliver(owner: OwnerScope, message: AgentInboundMessage): Promise<InboundResponse> {
    const router = await this.routerFor(owner, message.connectionId);
    if (router === undefined) return { status: 404 };
    return runWithoutAccess(() => runWithOwner(owner, () => router.deliver(message)));
  }

  /** Resume channel turns a restart cut off, in every owner's roots. */
  async resumeInterrupted(): Promise<number> {
    await this.refreshing;
    let resumed = 0;
    for (const unit of this.units.values()) {
      for (const router of unit.routers.values()) {
        resumed += await runWithoutAccess(() => runWithOwner(unit.owner, () => router.resumeInterrupted())).catch((error: unknown) => {
          this.options.logError(`agent resume failed: ${String(error)}`);
          return 0;
        });
      }
    }
    return resumed;
  }

  /** The reply delivery of `owner`: resend and mark delivered. */
  delivery(owner: OwnerScope): ReplyDelivery | undefined {
    return this.unitFor(owner)?.delivery;
  }

  /** The listeners of `owner`, when the Host listens. */
  listeners(owner: OwnerScope): ChannelSupervisor | undefined {
    return this.unitFor(owner)?.listeners;
  }

  /** The owners whose agent webhooks this Host serves. */
  owners(): OwnerScope[] {
    return [...this.units.values()].map((unit) => unit.owner);
  }

  /** The owner whose `ownerKey` a webhook URL names, reading the root list again when it is not known yet. */
  async ownerFor(match: (owner: OwnerScope) => boolean): Promise<OwnerScope | undefined> {
    const known = this.owners().find(match);
    if (known !== undefined) return known;
    await this.refresh();
    return this.owners().find(match);
  }

  /** How people reach `owner`'s connection, when the provider can tell. */
  async contact(owner: OwnerScope, connectionId: string): Promise<{ provider: string; contact: ContactInfo } | undefined> {
    const host = this.options.channels(owner);
    const provider = await (async () => {
      try {
        return (await (await host?.open())?.registry.resolve(connectionId, false))?.provider;
      } catch {
        return undefined;
      }
    })();
    if (provider === undefined) return undefined;
    return channelInboundConnections(() => host)
      .contact!(connectionId)
      .then((contact) => (contact ? { provider, contact } : undefined));
  }

  isHostOwner(owner: OwnerScope): boolean {
    return sameOwner(owner, this.options.hostOwner);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    await this.refreshing?.catch(() => undefined);
    const units = [...this.units.values()];
    this.units.clear();
    await Promise.all(units.map((unit) => this.stopUnit(unit)));
  }
}

import { existsSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { ownerA2aConfigFile } from "../config/fileHostConfigStore.js";
import { a2aConfigDocument, type A2aConfigDocument } from "./configDocument.js";
import { ChannelSecretStore } from "../channels/secretStore.js";
import { sameOwner, type OwnerScope } from "../owner/ownerScope.js";
import type { RunStore } from "../runstore/port.js";
import { ownerSecretsDirName } from "../secrets/fileSecretSource.js";
import type { SecretSource } from "../secrets/secretSource.js";
import { A2aManagement } from "./management.js";
import { createA2aHost, type A2aHost, type A2aRuntime } from "./server.js";

type HttpIncomingMessage = Parameters<A2aHost["handle"]>[0];

/** The URL path below which an owner other than the Host owner serves its A2A endpoint. */
export const OWNER_A2A_PREFIX = "/a2a-owners/";

/** The URL segment naming `owner`'s endpoint: a digest of the owner id, so the id is never in a URL. */
export function ownerA2aKey(owner: OwnerScope): string {
  return ownerSecretsDirName(owner);
}

/** Where `owner`'s endpoint is served: `/a2a-owners/<key>`. */
export function ownerA2aBasePath(owner: OwnerScope): string {
  return `${OWNER_A2A_PREFIX}${ownerA2aKey(owner)}`;
}

/** `owner`'s A2A configuration file: `$STAGEFLOW_HOME/owners/<key>/a2a.yaml`. */
export { ownerA2aConfigFile };

type Endpoint = { owner: OwnerScope; host: A2aHost; management: A2aManagement };

export type OwnerA2aEndpointsOptions = {
  hostOwner: OwnerScope;
  /** The Host owner's endpoint and management, as before: `/a2a`, `/.well-known/agent-card.json`. */
  hostEndpoint: { host: A2aHost; management: A2aManagement };
  homeDir: string;
  /** The Host's project directory. */
  rootDir: string;
  runtime: Omit<A2aRuntime, "ownerResolver">;
  store: RunStore;
  secretSource: SecretSource;
  env: NodeJS.ProcessEnv;
  /** Every owner that may have an endpoint (`OwnerRoots.owners`). Read again for a key not yet known. */
  owners: () => Promise<OwnerScope[]>;
};

/**
 * One A2A endpoint per owner. The Host owner's is the Host's own, unchanged. Every other owner has its own
 * configuration, callers and caller tokens (in its own secrets), served at `/a2a-owners/<key>/` (agent card at
 * `/a2a-owners/<key>/.well-known/agent-card.json`, JSON-RPC at `/a2a-owners/<key>/a2a`). A call to it runs as that
 * owner, whatever `resolveOwner` would say, and its `env` holds only `STAGEFLOW_PUBLIC_URL`, so a caller token can
 * never come from the Host's environment.
 */
export class OwnerA2aEndpoints {
  private readonly options: OwnerA2aEndpointsOptions;
  private readonly endpoints = new Map<string, Promise<Endpoint>>();

  constructor(options: OwnerA2aEndpointsOptions) {
    this.options = options;
  }

  /** Load the endpoint of every owner that has a configuration, so their retention sweeps run. */
  async start(): Promise<void> {
    for (const owner of await this.options.owners().catch(() => [] as OwnerScope[])) {
      if (sameOwner(owner, this.options.hostOwner)) continue;
      const text = await this.document(owner).read().catch((error: unknown) => {
        // The endpoint opens on its first request instead.
        console.error(`stageflow: A2A configuration of an owner could not be read at start (${ownerA2aKey(owner)}): ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      });
      if (text !== undefined) await this.endpoint(owner);
    }
  }

  private endpoint(owner: OwnerScope): Promise<Endpoint> {
    if (sameOwner(owner, this.options.hostOwner)) return Promise.resolve({ owner, ...this.options.hostEndpoint });
    let found = this.endpoints.get(owner.id);
    if (found === undefined) {
      found = this.open(owner);
      this.endpoints.set(owner.id, found);
      found.catch(() => this.endpoints.delete(owner.id));
    }
    return found;
  }

  private document(owner: OwnerScope): A2aConfigDocument {
    const file = ownerA2aConfigFile(this.options.homeDir, owner);
    return a2aConfigDocument({
      owner,
      hostOwner: this.options.hostOwner,
      rootDir: this.options.rootDir,
      home: this.options.homeDir,
      file: () => (existsSync(file) ? file : undefined),
    });
  }

  private async open(owner: OwnerScope): Promise<Endpoint> {
    const config = this.document(owner);
    const secrets = new ChannelSecretStore(this.options.secretSource, owner);
    const env: NodeJS.ProcessEnv = this.options.env.STAGEFLOW_PUBLIC_URL ? { STAGEFLOW_PUBLIC_URL: this.options.env.STAGEFLOW_PUBLIC_URL } : {};
    const host = await createA2aHost(
      { ...this.options.runtime, ownerResolver: () => owner },
      config,
      env,
      secrets,
      ownerA2aBasePath(owner),
    );
    const management = new A2aManagement({ host, secrets, store: this.options.store, owner, env, config });
    return { owner, host, management };
  }

  /** The A2A management of `owner` (the `/api/a2a` routes act for the request's owner). */
  async management(owner: OwnerScope): Promise<A2aManagement> {
    return (await this.endpoint(owner)).management;
  }

  /** The Host owner's endpoint status, for health and `/api/a2a/status`. */
  get hostStatus(): A2aHost["status"] {
    return this.options.hostEndpoint.host.status;
  }

  /** Serves `/a2a-owners/<key>/…`. False for any other path. */
  async handle(req: HttpIncomingMessage, res: ServerResponse, pathname: string): Promise<boolean> {
    if (!pathname.startsWith(OWNER_A2A_PREFIX)) return false;
    const rest = pathname.slice(OWNER_A2A_PREFIX.length);
    const slash = rest.indexOf("/");
    const key = slash === -1 ? rest : rest.slice(0, slash);
    const inner = slash === -1 ? "/" : rest.slice(slash);
    const owner = (await this.options.owners().catch(() => [] as OwnerScope[])).find(
      (candidate) => !sameOwner(candidate, this.options.hostOwner) && ownerA2aKey(candidate) === key,
    );
    const endpoint = owner ? await this.endpoint(owner).catch(() => undefined) : undefined;
    if (!endpoint || !(await endpoint.host.handle(req, res, inner))) {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "A2A unavailable" }));
    }
    return true;
  }

  abortWaits(): void {
    for (const found of this.endpoints.values()) void found.then((endpoint) => endpoint.host.abortWaits(), () => undefined);
  }

  async close(): Promise<void> {
    const endpoints = [...this.endpoints.values()];
    this.endpoints.clear();
    for (const found of endpoints) {
      const endpoint = await found.catch(() => undefined);
      endpoint?.host.close();
    }
  }
}

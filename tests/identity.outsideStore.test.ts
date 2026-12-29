import { describe, expect, it } from "vitest";
import { defineIdentityStoreConformance } from "stageflow/conformance";
import {
  createIdentityStore,
  LOCAL_OWNER,
  type AuditInsert,
  type BindingUpsert,
  type ConnectionRecord,
  type DisclosureUpsert,
  type GrantInsert,
  type IdentityRowReads,
  type IdentityRows,
  type IdentityStorePort,
  type IdentityTables,
  type OidcInsert,
  type PrincipalUpsert,
  type ReplayInsert,
  type SessionInsert,
  type StepUpInsert,
} from "stageflow/kernel";

// An identity store implemented outside Core. Import only the public `stageflow` entry points here:
// `hosted.pack.test.ts` copies this file next to the packed package, type-checks it and runs it there.

type Row = Record<string, any>;
type Table = "connections" | "principals" | "sessions" | "grants" | "replays" | "bindings" | "audits" | "disclosures" | "oidc" | "stepUps";
type Data = Record<Table, Row[]> & { seq: { next: number } };

const TABLES: Table[] = ["connections", "principals", "sessions", "grants", "replays", "bindings", "audits", "disclosures", "oidc", "stepUps"];

function emptyData(): Data {
  return { ...Object.fromEntries(TABLES.map((table) => [table, []])), seq: { next: 1 } } as unknown as Data;
}

/** A driver answers one to six turns of the event loop later, so statements of overlapping calls change places. */
let latency = 1;
async function roundTrip(): Promise<void> {
  latency = (latency * 16_807) % 2_147_483_647;
  for (let turn = latency % 6; turn >= 0; turn -= 1) await new Promise<void>((resolve) => setImmediate(resolve));
}

const matches = (row: Row, where: Row) => Object.entries(where).every(([key, value]) => row[key] === value);

/** Rows of one owner and workspace. Refuses a write in a read, any use after its transaction, and another scope. */
class AsyncRows implements IdentityRows {
  private open = true;
  private waiting = 0;

  constructor(private readonly data: Data, private readonly scope: string, private readonly writable: boolean) {}

  end(): void {
    this.open = false;
    if (this.waiting > 0) throw new Error("the rules left a statement running when the transaction ended");
  }

  private async statement<T>(owner: string, workspace: string, write: boolean, run: (data: Data) => T): Promise<T> {
    if (!this.open) throw new Error("the rules used rows after their transaction ended");
    if (write && !this.writable) throw new Error("the rules wrote inside a read");
    if (scopeKey(owner, workspace) !== this.scope) throw new Error("the rules left their owner or workspace");
    this.waiting += 1;
    try {
      await roundTrip();
      return run(this.data);
    } finally {
      this.waiting -= 1;
    }
  }

  private all(o: string, w: string, table: Table, where: Row = {}): Promise<Row[]> {
    return this.statement(o, w, false, (data) => data[table].filter((row) => matches(row, where)).map((row) => ({ ...row })));
  }
  private async one(o: string, w: string, table: Table, where: Row): Promise<any> {
    return (await this.all(o, w, table, where))[0];
  }
  private insert(o: string, w: string, table: Table, row: Row, unique: string[]): Promise<boolean> {
    return this.statement(o, w, true, (data) => {
      if (data[table].some((item) => unique.every((key) => item[key] === row[key]))) return false;
      data[table].push({ ...row, seq: data.seq.next++ });
      return true;
    });
  }
  private async insertNew(o: string, w: string, table: Table, row: Row, unique: string[]): Promise<void> {
    if (!await this.insert(o, w, table, row, unique)) throw new Error(`duplicate row in ${table}`);
  }
  private update(o: string, w: string, table: Table, where: Row, set: (row: Row) => Row): Promise<number> {
    return this.statement(o, w, true, (data) => {
      const found = data[table].filter((row) => matches(row, where));
      for (const row of found) Object.assign(row, set(row));
      return found.length;
    });
  }
  private remove(o: string, w: string, table: Table, gone: (row: Row) => boolean): Promise<Row[]> {
    return this.statement(o, w, true, (data) => {
      const removed = data[table].filter(gone);
      data[table] = data[table].filter((row) => !gone(row));
      return removed;
    });
  }

  getConnection(o: string, w: string, id: string) { return this.one(o, w, "connections", { id }); }
  async listConnections(o: string, w: string) { return (await this.all(o, w, "connections")).sort((a, b) => (a.id < b.id ? -1 : 1)) as Array<{ id: string; config: string; active: number }>; }
  insertConnection(o: string, w: string, { id, config, secret, active }: ConnectionRecord) { return this.insertNew(o, w, "connections", { id, config, secret, active }, ["id"]); }
  async updateConnection(o: string, w: string, id: string, config: string, active: number) { await this.update(o, w, "connections", { id }, () => ({ config, active })); }
  async updateConnectionSecret(o: string, w: string, id: string, secret: string) { await this.update(o, w, "connections", { id }, () => ({ secret })); }
  async deactivateConnection(o: string, w: string, id: string) { await this.update(o, w, "connections", { id }, () => ({ active: 0 })); }

  getPrincipalBySubject(o: string, w: string, connection: string, subject: string) { return this.one(o, w, "principals", { connection, subject }); }
  async listPrincipals(o: string, w: string) { return (await this.all(o, w, "principals")).sort((a, b) => (a.subject < b.subject ? -1 : 1)) as any; }
  async upsertPrincipal(o: string, w: string, { id, connection, subject, account, mappingSource: mapping_source, permission }: PrincipalUpsert) {
    const changed = await this.update(o, w, "principals", { connection, subject }, (row) => ({ account, mapping_source, permission, revision: row.revision + 1, active: 1 }));
    if (changed === 0) await this.insertNew(o, w, "principals", { id, connection, subject, account, mapping_source, permission, revision: 1, active: 1 }, ["id"]);
  }
  async updateLookupAccount(o: string, w: string, id: string, account: string) { await this.update(o, w, "principals", { id, active: 1 }, (row) => ({ account, mapping_source: "lookup", revision: row.revision + 1 })); }
  async deactivatePrincipal(o: string, w: string, id: string) { await this.update(o, w, "principals", { id }, () => ({ active: 0 })); }

  insertSession(o: string, w: string, row: SessionInsert) {
    return this.insertNew(o, w, "sessions", { id: row.id, principal: row.principal, agent: row.agent, expires: row.expires, principal_revision: row.principalRevision, parent_session: row.parentSession ?? null, evidence_at: row.evidenceAt, refresh_secret: null, active: 1 }, ["id"]);
  }
  async deactivateSession(o: string, w: string, id: string) { await this.update(o, w, "sessions", { id }, () => ({ active: 0 })); }
  async activeChildSessionIds(o: string, w: string, parent_session: string) { return (await this.all(o, w, "sessions", { parent_session, active: 1 })).map((row) => row.id as string); }
  async expiredSessionIds(o: string, w: string, now: number) { return (await this.all(o, w, "sessions")).filter((row) => row.expires <= now).map((row) => row.id as string); }
  async deleteBindingsForSession(o: string, w: string, session: string) { await this.remove(o, w, "bindings", (row) => row.session === session); }
  async deleteDisclosuresForSession(o: string, w: string, session: string) { await this.remove(o, w, "disclosures", (row) => row.session === session); }
  async deleteGrantsForSession(o: string, w: string, session: string) { await this.remove(o, w, "grants", (row) => row.session === session); }
  async deleteStepUpsForSession(o: string, w: string, session: string) { await this.remove(o, w, "stepUps", (row) => row.session === session); }
  async deleteSession(o: string, w: string, id: string) { await this.remove(o, w, "sessions", (row) => row.id === id); }
  setEvidence(o: string, w: string, id: string, at: number) { return this.update(o, w, "sessions", { id }, () => ({ evidence_at: at })); }
  async evidenceAt(o: string, w: string, id: string) { return ((await this.one(o, w, "sessions", { id }))?.evidence_at ?? null) as number | null; }
  setRefreshSecret(o: string, w: string, id: string, token: string | null) { return this.update(o, w, "sessions", { id }, () => ({ refresh_secret: token })); }
  sessionLink(o: string, w: string, id: string) { return this.one(o, w, "sessions", { id }); }
  async latestSession(o: string, w: string, principal: string, agent: string) {
    const latest = (await this.all(o, w, "sessions", { principal, agent })).sort((a, b) => b.seq - a.seq)[0];
    const grant = latest && await this.one(o, w, "grants", { session: latest.id });
    return grant ? { id: latest.id as string, expires: latest.expires as number, grant_active: grant.active as number } : undefined;
  }

  insertGrant(o: string, w: string, row: GrantInsert) {
    return this.insertNew(o, w, "grants", { id: row.id, session: row.session, actions: row.actions, resources: row.resources, expires: row.expires, active: 1, assurance: row.assurance, elevated_assurance: row.elevatedAssurance ?? null, elevated_until: row.elevatedUntil ?? null }, ["session"]);
  }
  async deactivateGrant(o: string, w: string, id: string) { await this.update(o, w, "grants", { id }, () => ({ active: 0 })); }
  async deactivateGrantsForSession(o: string, w: string, session: string) { await this.update(o, w, "grants", { session }, () => ({ active: 0 })); }
  grantSession(o: string, w: string, id: string) { return this.one(o, w, "grants", { id }); }
  grantById(o: string, w: string, id: string) { return this.one(o, w, "grants", { id }); }
  activeGrantBySession(o: string, w: string, session: string) { return this.one(o, w, "grants", { session, active: 1 }); }
  grantAssurance(o: string, w: string, session: string) { return this.one(o, w, "grants", { session }); }
  elevateGrant(o: string, w: string, session: string, assurance: string, until: number) { return this.update(o, w, "grants", { session, active: 1 }, () => ({ elevated_assurance: assurance, elevated_until: until })); }

  insertReplay(o: string, w: string, { connection, assertion, expires }: ReplayInsert) { return this.insert(o, w, "replays", { connection, assertion, expires }, ["connection", "assertion"]); }
  async deleteExpiredReplays(o: string, w: string, now: number) { await this.remove(o, w, "replays", (row) => row.expires <= now); }
  async upsertBinding(o: string, w: string, { conversation, session, agent, revision }: BindingUpsert) {
    if (await this.update(o, w, "bindings", { conversation }, () => ({ session, agent, revision })) === 0) await this.insertNew(o, w, "bindings", { conversation, session, agent, revision }, ["conversation"]);
  }
  binding(o: string, w: string, conversation: string, session: string, agent: string) { return this.one(o, w, "bindings", { conversation, session, agent }); }
  bindingFor(o: string, w: string, conversation: string) { return this.one(o, w, "bindings", { conversation }); }
  insertAudit(o: string, w: string, { id, principal, conversation, outcome, reason, at }: AuditInsert) { return this.insertNew(o, w, "audits", { id, principal, conversation, outcome, reason, at }, ["id"]); }
  async listAudit(o: string, w: string, limit: number) { return (await this.all(o, w, "audits")).sort((a, b) => b.at - a.at || b.seq - a.seq).slice(0, limit) as any; }
  async upsertDisclosure(o: string, w: string, { session, resource, version }: DisclosureUpsert) {
    if (await this.update(o, w, "disclosures", { session, resource }, () => ({ version })) === 0) await this.insertNew(o, w, "disclosures", { session, resource, version }, ["session", "resource"]);
  }
  async disclosures(o: string, w: string, session: string) { return (await this.all(o, w, "disclosures", { session })).map((row) => ({ resource: row.resource as string, version: row.version as string })); }

  async deleteExpiredOidc(o: string, w: string, now: number) { await this.remove(o, w, "oidc", (row) => row.expires <= now); }
  insertOidc(o: string, w: string, { state, connection, agent, verifier, nonce, redirect, expires }: OidcInsert) { return this.insertNew(o, w, "oidc", { state, connection, agent, verifier, nonce, redirect, expires }, ["state"]); }
  async consumeOidc(o: string, w: string, state: string, now: number) { return (await this.remove(o, w, "oidc", (row) => row.state === state && row.expires > now))[0] as any; }
  async deleteExpiredStepUp(o: string, w: string, now: number) { await this.remove(o, w, "stepUps", (row) => row.expires <= now); }
  insertStepUp(o: string, w: string, { tokenHash: token_hash, session, agent, account, principal, expires }: StepUpInsert) { return this.insertNew(o, w, "stepUps", { token_hash, session, agent, account, principal, expires, used: 0 }, ["token_hash"]); }
  stepUp(o: string, w: string, token_hash: string) { return this.one(o, w, "stepUps", { token_hash }); }
  consumeStepUp(o: string, w: string, token_hash: string) { return this.update(o, w, "stepUps", { token_hash, used: 0 }, () => ({ used: 1 })); }

  async resolve(o: string, w: string, id: string, agent: string, now: number) {
    const session = await this.one(o, w, "sessions", { id, agent, active: 1 });
    const principal = session && await this.one(o, w, "principals", { id: session.principal, revision: session.principal_revision, active: 1 });
    const connection = principal && await this.one(o, w, "connections", { id: principal.connection, active: 1 });
    const grant = connection && await this.one(o, w, "grants", { session: id, active: 1 });
    if (!grant || session.expires <= now || grant.expires <= now) return undefined;
    return { ...principal, session_expires: session.expires, grant_id: grant.id, actions: grant.actions, resources: grant.resources, grant_expires: grant.expires };
  }
  async servicePrincipals(o: string, w: string) {
    const connections = await this.all(o, w, "connections", { active: 1 });
    return (await this.all(o, w, "principals", { active: 1 })).filter((row) => row.subject.startsWith("service:")).flatMap((row) => {
      const connection = connections.find((item) => item.id === row.connection);
      return connection ? [{ connection: row.connection as string, subject: row.subject as string, permission: row.permission as string, config: connection.config as string }] : [];
    });
  }
  async protection(o: string, w: string, id: string) {
    const session = await this.one(o, w, "sessions", { id });
    const principal = session && await this.one(o, w, "principals", { id: session.principal });
    const connection = principal && await this.one(o, w, "connections", { id: principal.connection });
    return connection ? { evidenceAt: session.evidence_at as number | null, connectionId: connection.id as string, config: connection.config as string } : undefined;
  }
}

const scopeKey = (owner: string, workspace: string) => `${owner}\0${workspace}`;

/** Many owners and workspaces in one store, one lock for each pair, and drafts that replace the rows on commit. */
class AsyncTables implements IdentityTables {
  private readonly committed = new Map<string, Data>();
  private readonly locks = new Map<string, Promise<unknown>>();
  private running = 0;
  /** How many calls were running each time `close` was called. */
  readonly closedDuring: number[] = [];

  /** `attempts` > 1 rolls back that many times first, as a database does when it refuses to serialize. */
  constructor(private readonly attempts = 1) {}

  async claimWorkspace(): Promise<boolean> {
    await roundTrip();
    return true;
  }

  async read<T>(owner: string, workspace: string, fn: (rows: IdentityRowReads) => Promise<T>): Promise<T> {
    await roundTrip();
    const scope = scopeKey(owner, workspace);
    return await this.within(new AsyncRows(this.committed.get(scope) ?? emptyData(), scope, false), fn);
  }

  async transaction<T>(owner: string, workspace: string, fn: (rows: IdentityRows) => Promise<T>): Promise<T> {
    const scope = scopeKey(owner, workspace);
    const result = (this.locks.get(scope) ?? Promise.resolve()).then(async () => {
      for (let attempt = 1; attempt < this.attempts; attempt += 1) {
        await this.within(new AsyncRows(structuredClone(this.committed.get(scope) ?? emptyData()), scope, true), fn).catch(() => undefined);
      }
      const draft = structuredClone(this.committed.get(scope) ?? emptyData());
      const answer = await this.within(new AsyncRows(draft, scope, true), fn);
      await roundTrip();
      this.committed.set(scope, draft);
      return answer;
    });
    this.locks.set(scope, result.catch(() => undefined));
    return await result;
  }

  async close(): Promise<void> { this.closedDuring.push(this.running); }

  private async within<T>(rows: AsyncRows, fn: (rows: AsyncRows) => Promise<T>): Promise<T> {
    this.running += 1;
    try {
      return await fn(rows);
    } finally {
      this.running -= 1;
      rows.end();
    }
  }
}

describe("identity store implemented outside Core", () => {
  defineIdentityStoreConformance("async driver", (now) => createIdentityStore(new AsyncTables(), now));
  defineIdentityStoreConformance("async driver that retries", (now) => createIdentityStore(new AsyncTables(2), now));

  const service = (store: IdentityStorePort, id: string) =>
    store.registerService(LOCAL_OWNER, "ws", id, "acct", { scope: "own", agents: ["support"], actions: ["conversation:use"] });

  it("tells listeners once, after the commit, and only about changes that were kept", async () => {
    const store = createIdentityStore(new AsyncTables(3));
    const seen: Array<Promise<number>> = [];
    await store.onChange(LOCAL_OWNER, "ws", () => { seen.push(store.listAssignments(LOCAL_OWNER, "ws").then((rows) => rows.length)); });
    await service(store, "nightly");
    expect(await Promise.all(seen)).toEqual([1]);
    await expect(service(store, "nightly")).rejects.toMatchObject({ code: "identity.setup_required" });
    expect(seen).toHaveLength(1);
  });

  it("closes the tables once, after the calls already made", async () => {
    const tables = new AsyncTables();
    const store = createIdentityStore(tables);
    const calls = Promise.all([service(store, "a"), service(store, "b")]);
    await Promise.all([store.close(), store.close()]);
    await calls;
    expect(tables.closedDuring).toEqual([0]);
  });
});

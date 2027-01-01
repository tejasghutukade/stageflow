import { describe, expect, it } from "vitest";
import type { MemoryArtifactInput, MemoryVersionInput } from "../artifacts/memoryStore.js";
import type { ArtifactSnapshotRow, ArtifactStorePort } from "../artifacts/storePort.js";
import { LOCAL_OWNER, ownerScope, type OwnerScope } from "../owner/ownerScope.js";

const OTHER = ownerScope("other");
const NOW = "2026-10-15T12:00:00.000Z";
const PROJECT = "proj";
const STAGE_OWNER = { kind: "stage", pipeline: "sales", stage: "report" } as const;

export type ArtifactSeed = {
  owner: OwnerScope;
  artifact: MemoryArtifactInput;
  versions?: MemoryVersionInput[];
  snapshots?: ArtifactSnapshotRow[];
  /** Origin hash to approval time. */
  approvals?: Record<string, string>;
};

/**
 * What a store under test needs besides the port. `seed` puts rows in exactly as given (the port's
 * writes derive their rows, so the suite cannot set up every state through them). Both may be
 * async: the suite awaits them before it reads.
 */
export type ArtifactStoreHarness = {
  store: ArtifactStorePort;
  seed(seed: ArtifactSeed): void | Promise<void>;
  /**
   * Marks a session as an eval session: artifacts created in it stay hidden. This is how the store
   * learns eval-session membership in the suite: an input, not a read of the agent store.
   */
  markEvalSession(sessionId: string): void | Promise<void>;
};

export function artifactRow(key: string, id: string, extra: Partial<MemoryArtifactInput> = {}): MemoryArtifactInput {
  return {
    key,
    owner_kind: "stage",
    owner_pipeline: STAGE_OWNER.pipeline,
    owner_stage: STAGE_OWNER.stage,
    owner_agent: null,
    project_root_id: PROJECT,
    id,
    title: id,
    description: null,
    tags_json: "[]",
    summary: null,
    kind: "static.markdown",
    origin: "published",
    current_version: 1,
    source_run_id: null,
    source_stage_id: null,
    source_attempt: null,
    source_session_id: null,
    hidden: 0,
    scope: "project",
    expires_at: null,
    status: "available",
    expired_at: null,
    expired_reason: null,
    created_at: NOW,
    updated_at: NOW,
    deleted_at: null,
    live_status: null,
    last_refreshed_at: null,
    last_error_code: null,
    ...extra,
  };
}

export function versionRow(key: string, version: number, extra: Partial<MemoryVersionInput> = {}): MemoryVersionInput {
  return {
    version,
    storage: "store",
    relative_path: `body-${version}.md`,
    content_hash: `hash-${version}`,
    content_type: "text/markdown",
    size_bytes: version * 10,
    manifest_json: null,
    source_run_id: null,
    source_stage_id: null,
    source_attempt: null,
    created_at: `2026-10-15T12:00:0${version}.000Z`,
    pinned: false,
    ...extra,
  };
}

const page = { sort: "updated" as const, order: "desc" as const, limit: 50 };

async function listIds(store: ArtifactStorePort, owner: OwnerScope, filter: Record<string, unknown> = {}): Promise<string[]> {
  const rows = await store.listPage(owner, { ...page, ...filter });
  return rows.map((row) => row.id);
}

export function defineArtifactStoreConformance(name: string, create: () => Promise<ArtifactStoreHarness> | ArtifactStoreHarness): void {
  describe(`artifact store conformance: ${name}`, () => {
    it("keeps versions and orders them newest first", async () => {
      const { store, seed } = await create();
      await seed({
        owner: LOCAL_OWNER,
        artifact: artifactRow("k1", "doc", { current_version: 3 }),
        versions: [
          versionRow("k1", 1),
          versionRow("k1", 3, { pinned: true, manifest_json: '{"kind":"static.table"}' }),
          versionRow("k1", 2),
        ],
      });
      const versions = await store.listVersions(LOCAL_OWNER, "k1");
      expect(versions.map((row) => row.version)).toEqual([3, 2, 1]);
      expect(versions[0]).toMatchObject({ pinned: true, manifest_json: '{"kind":"static.table"}', size_bytes: 30 });
      expect(versions[1]?.pinned).toBe(false);
      expect(await store.getVersion(LOCAL_OWNER, "k1", 2)).toMatchObject({
        version: 2,
        storage: "store",
        relative_path: "body-2.md",
        content_hash: "hash-2",
        content_type: "text/markdown",
      });
      expect(await store.getVersion(LOCAL_OWNER, "k1", 9)).toBeUndefined();
      expect(await store.listVersions(LOCAL_OWNER, "nope")).toEqual([]);
      const [row] = await store.findArtifacts(LOCAL_OWNER, { artifactOwner: STAGE_OWNER, id: "doc" });
      expect(row).toMatchObject({ key: "k1", current_version: 3, size_bytes: 30, content_type: "text/markdown" });
    });

    it("keeps snapshot rows and origin approvals per key", async () => {
      const { store, seed } = await create();
      const snapshot = (binding: string, hash: string): ArtifactSnapshotRow => ({
        binding_id: binding,
        args_hash: hash,
        value_json: '{"n":1}',
        fetched_at: NOW,
        duration_ms: 5,
        status: "ok",
        error_code: null,
      });
      await seed({
        owner: LOCAL_OWNER,
        artifact: artifactRow("live1", "board", { kind: "live.html" }),
        versions: [versionRow("live1", 1)],
        snapshots: [snapshot("b", "h2"), snapshot("a", "h9"), snapshot("b", "h1")],
        approvals: { "origins-hash": "2026-10-16T00:00:00.000Z" },
      });
      const rows = await store.listSnapshots(LOCAL_OWNER, "live1");
      expect(rows.map((row) => `${row.binding_id}:${row.args_hash}`)).toEqual(["a:h9", "b:h1", "b:h2"]);
      expect(rows[0]).toMatchObject({ value_json: '{"n":1}', duration_ms: 5, status: "ok", error_code: null });
      expect(await store.listSnapshots(LOCAL_OWNER, "other-key")).toEqual([]);
      expect(await store.getOriginApproval(LOCAL_OWNER, "live1", "origins-hash")).toEqual({
        approvedAt: "2026-10-16T00:00:00.000Z",
      });
      expect(await store.getOriginApproval(LOCAL_OWNER, "live1", "different")).toBeUndefined();
    });

    it("leaves hidden and deleted rows out of every read", async () => {
      const { store, seed } = await create();
      await seed({ owner: LOCAL_OWNER, artifact: artifactRow("visible", "visible", { title: "needle visible" }), versions: [versionRow("visible", 1)] });
      await seed({ owner: LOCAL_OWNER, artifact: artifactRow("hid", "hid", { title: "needle hidden", hidden: 1 }), versions: [versionRow("hid", 1)] });
      await seed({
        owner: LOCAL_OWNER,
        artifact: artifactRow("gone", "gone", { title: "needle gone", deleted_at: NOW }),
        versions: [versionRow("gone", 1)],
      });
      expect(await listIds(store, LOCAL_OWNER)).toEqual(["visible"]);
      expect((await store.search(LOCAL_OWNER, { text: "needle", limit: 10, offset: 0 })).rows.map((row) => row.id)).toEqual(["visible"]);
      expect(await store.findArtifacts(LOCAL_OWNER, { artifactOwner: STAGE_OWNER, id: "hid" })).toEqual([]);
      expect(await store.findArtifacts(LOCAL_OWNER, { artifactOwner: STAGE_OWNER, id: "gone" })).toEqual([]);
      expect(await store.locateContent(LOCAL_OWNER, { artifactOwner: STAGE_OWNER, id: "hid", projectId: PROJECT })).toBeUndefined();
      expect(await store.locateContent(LOCAL_OWNER, { artifactOwner: STAGE_OWNER, id: "visible", projectId: PROJECT })).toMatchObject({
        kind: "static.markdown",
        relative_path: "body-1.md",
        content_hash: "hash-1",
      });
    });

    it("keeps eval-session artifacts hidden", async () => {
      const { store, seed, markEvalSession } = await create();
      await markEvalSession("eval-1");
      await seed({ owner: LOCAL_OWNER, artifact: artifactRow("e1", "evalnote", { title: "needle eval", source_session_id: "eval-1" }), versions: [versionRow("e1", 1)] });
      await seed({ owner: LOCAL_OWNER, artifact: artifactRow("p1", "prodnote", { title: "needle prod", source_session_id: "chat-1" }), versions: [versionRow("p1", 1)] });
      expect(await listIds(store, LOCAL_OWNER)).toEqual(["prodnote"]);
      expect((await store.search(LOCAL_OWNER, { text: "needle", limit: 10, offset: 0 })).rows.map((row) => row.id)).toEqual(["prodnote"]);
      expect(await store.findArtifacts(LOCAL_OWNER, { artifactOwner: STAGE_OWNER, id: "evalnote" })).toEqual([]);
    });

    it("filters a list by project, status, kind, owner, tag, live and scope", async () => {
      const { store, seed } = await create();
      await seed({ owner: LOCAL_OWNER, artifact: artifactRow("a", "a", { tags_json: '["weekly"]', updated_at: "2026-10-15T12:00:03.000Z" }), versions: [versionRow("a", 1)] });
      await seed({
        owner: LOCAL_OWNER,
        artifact: artifactRow("b", "b", { kind: "live.declarative", project_root_id: "other-proj", updated_at: "2026-10-15T12:00:02.000Z" }),
        versions: [versionRow("b", 1)],
      });
      await seed({
        owner: LOCAL_OWNER,
        artifact: artifactRow("c", "c", {
          owner_kind: "agent",
          owner_pipeline: null,
          owner_stage: null,
          owner_agent: "helper",
          status: "expired",
          expired_at: NOW,
          expired_reason: "run_slimmed",
          updated_at: "2026-10-15T12:00:01.000Z",
        }),
        versions: [versionRow("c", 1)],
      });
      await seed({
        owner: LOCAL_OWNER,
        artifact: artifactRow("s", "s", { scope: "session", expires_at: "2026-11-14T12:00:00.000Z", updated_at: "2026-10-15T12:00:00.000Z" }),
        versions: [versionRow("s", 1)],
      });
      expect(await listIds(store, LOCAL_OWNER)).toEqual(["a", "b", "c"]);
      expect(await listIds(store, LOCAL_OWNER, { projectId: "other-proj" })).toEqual(["b"]);
      expect(await listIds(store, LOCAL_OWNER, { status: "expired" })).toEqual(["c"]);
      expect(await listIds(store, LOCAL_OWNER, { kind: "live" })).toEqual(["b"]);
      expect(await listIds(store, LOCAL_OWNER, { kind: "static.markdown" })).toEqual(["a", "c"]);
      expect(await listIds(store, LOCAL_OWNER, { live: true })).toEqual(["b"]);
      expect(await listIds(store, LOCAL_OWNER, { live: false })).toEqual(["a", "c"]);
      expect(await listIds(store, LOCAL_OWNER, { tag: "weekly" })).toEqual(["a"]);
      expect(await listIds(store, LOCAL_OWNER, { owner: { mode: "owner", owner: { kind: "agent", agent: "helper" } } })).toEqual(["c"]);
      expect(await listIds(store, LOCAL_OWNER, { owner: { mode: "substring", value: "helper" } })).toEqual(["c"]);
      expect(await listIds(store, LOCAL_OWNER, { scope: "session" })).toEqual(["s"]);
      const [expired] = await store.listPage(LOCAL_OWNER, { ...page, status: "expired" });
      expect(expired).toMatchObject({ status: "expired", expired_at: NOW, expired_reason: "run_slimmed" });
      const [kept] = await store.listPage(LOCAL_OWNER, { ...page, scope: "session" });
      expect(kept).toMatchObject({ scope: "session", expires_at: "2026-11-14T12:00:00.000Z" });
    });

    it("filters by owner substring over the owner columns only, folding ASCII case only", async () => {
      const { store, seed } = await create();
      const rows: Array<[string, Partial<MemoryArtifactInput>]> = [
        ["stage", {}],
        ["agent", { owner_kind: "agent", owner_pipeline: null, owner_stage: null, owner_agent: "Équipe" }],
        ["guide", { owner_kind: "guide", owner_pipeline: null, owner_stage: null }],
      ];
      for (const [id, extra] of rows) {
        await seed({ owner: LOCAL_OWNER, artifact: artifactRow(id, id, { title: "needle", ...extra }), versions: [versionRow(id, 1)] });
      }
      const ids = async (value: string) => {
        const owner = { mode: "substring" as const, value };
        const listed = (await listIds(store, LOCAL_OWNER, { owner })).sort();
        const found = await store.search(LOCAL_OWNER, { text: "needle", owner, limit: 10, offset: 0 });
        expect(found.rows.map((row) => row.id).sort(), value).toEqual(listed);
        return listed;
      };
      expect(await ids("sales report")).toEqual(["stage"]);
      expect(await ids("SALES")).toEqual(["stage"]);
      expect(await ids("guide")).toEqual(["guide"]);
      // The owner key is not searched.
      expect(await ids("stage:")).toEqual([]);
      expect(await ids("agent:")).toEqual([]);
      // A letter outside ASCII matches only in its own case.
      expect(await ids("Équipe")).toEqual(["agent"]);
      expect(await ids("ÉQUIPE")).toEqual(["agent"]);
      expect(await ids("équipe")).toEqual([]);
    });

    it("searches whole words only, folding case and Latin accents, and never the id", async () => {
      const { store, seed } = await create();
      const rows: Array<[string, Partial<MemoryArtifactInput>]> = [
        ["zebraid", { title: "plain" }],
        ["words", { title: "Quarterly revenue_rollout" }],
        ["accents", { title: "Café ÜBER Ёлка" }],
      ];
      for (const [id, extra] of rows) {
        await seed({ owner: LOCAL_OWNER, artifact: artifactRow(id, id, extra), versions: [versionRow(id, 1)] });
      }
      const ids = async (text: string) => (await store.search(LOCAL_OWNER, { text, limit: 10, offset: 0 })).rows.map((row) => row.id).sort();
      expect(await ids("zebraid")).toEqual([]);
      expect(await ids("venue")).toEqual([]);
      expect(await ids("quart revenue")).toEqual([]);
      expect(await ids("revenue quart")).toEqual(["words"]);
      expect(await ids("rollout")).toEqual(["words"]);
      expect(await ids("revenue_roll")).toEqual(["words"]);
      expect(await ids("rollout_revenue")).toEqual([]);
      expect(await ids("cafe uber")).toEqual(["accents"]);
      expect(await ids("CAFÉ")).toEqual(["accents"]);
      expect(await ids("ёлка")).toEqual(["accents"]);
    });

    it("searches the body a publish gives it", async () => {
      const { store } = await create();
      const row = { title: "Doc", description: null, tagsJson: "[]", summary: null, scope: "project" as const, expiresAt: null, now: NOW };
      const search = { title: "Doc", description: null, tagsJson: "[]", summary: null, ownerText: "stage:sales:report sales report", projectRootId: PROJECT, kind: "static.markdown", body: "first bodyword" };
      await store.commitVersion(LOCAL_OWNER, {
        storageKey: "body1",
        version: 1,
        id: "doc",
        projectRootId: PROJECT,
        ownerColumns: { owner_kind: "stage", owner_pipeline: "sales", owner_stage: "report", owner_agent: null },
        kind: "static.markdown",
        row,
        provenance: { source: "api", sourceRunId: null, sourceStageId: null, sourceAttempt: null, sourceSessionId: null, hidden: 0 },
        versionRow: { contentType: "text/markdown", sizeBytes: 5, contentHash: "hash-1", manifestJson: "{}", relativePath: "body.md" },
        attempt: null,
        search,
        liveBindings: null,
      });
      const total = async (text: string) => (await store.search(LOCAL_OWNER, { text, limit: 10, offset: 0 })).total;
      expect(await total("bodyword")).toBe(1);
      await store.republishUnchanged(LOCAL_OWNER, { storageKey: "body1", version: 1, row, attempt: null, search: { ...search, body: "second otherword" } });
      expect(await total("otherword")).toBe(1);
      expect(await total("bodyword")).toBe(0);
    });

    it("pages a list by keyset in each sort order", async () => {
      const { store, seed } = await create();
      const rows = [
        ["k1", "Bravo", 30, "2026-10-15T12:00:01.000Z"],
        ["k2", "alpha", 10, "2026-10-15T12:00:02.000Z"],
        ["k3", "Charlie", 20, "2026-10-15T12:00:03.000Z"],
        ["k4", "delta", 20, "2026-10-15T12:00:03.000Z"],
      ] as const;
      for (const [key, title, size, updated] of rows) {
        await seed({
          owner: LOCAL_OWNER,
          artifact: artifactRow(key, key, { title, updated_at: updated }),
          versions: [versionRow(key, 1, { size_bytes: size })],
        });
      }
      const ids = async (query: { sort: "updated" | "title" | "size"; order: "asc" | "desc"; cursor?: { primary: string | number; key: string }; limit: number }) =>
        (await store.listPage(LOCAL_OWNER, query)).map((row) => row.id);
      expect(await ids({ sort: "title", order: "asc", limit: 10 })).toEqual(["k2", "k1", "k3", "k4"]);
      expect(await ids({ sort: "title", order: "asc", limit: 2, cursor: { primary: "Bravo", key: "k1" } })).toEqual(["k3", "k4"]);
      expect(await ids({ sort: "size", order: "desc", limit: 10 })).toEqual(["k1", "k3", "k4", "k2"]);
      expect(await ids({ sort: "size", order: "desc", limit: 10, cursor: { primary: 20, key: "k3" } })).toEqual(["k4", "k2"]);
      expect(await ids({ sort: "updated", order: "desc", limit: 10 })).toEqual(["k3", "k4", "k2", "k1"]);
      expect(await ids({ sort: "updated", order: "desc", limit: 2 })).toEqual(["k3", "k4"]);
    });

    it("reads one artifact by owner and id across projects", async () => {
      const { store, seed } = await create();
      await seed({ owner: LOCAL_OWNER, artifact: artifactRow("p2::stage:sales:report/doc", "doc", { project_root_id: "p2" }), versions: [versionRow("p2::stage:sales:report/doc", 1)] });
      await seed({ owner: LOCAL_OWNER, artifact: artifactRow("p1::stage:sales:report/doc", "doc", { project_root_id: "p1" }), versions: [versionRow("p1::stage:sales:report/doc", 1)] });
      const both = await store.findArtifacts(LOCAL_OWNER, { artifactOwner: STAGE_OWNER, id: "doc" });
      expect(both.map((row) => row.project_root_id)).toEqual(["p1", "p2"]);
      const one = await store.findArtifacts(LOCAL_OWNER, { artifactOwner: STAGE_OWNER, id: "doc", projectId: "p2" });
      expect(one.map((row) => row.project_root_id)).toEqual(["p2"]);
      expect(await store.findArtifacts(LOCAL_OWNER, { artifactOwner: { kind: "agent", agent: "x" }, id: "doc" })).toEqual([]);
    });

    it("searches by text with matches, paging and a total", async () => {
      const { store, seed } = await create();
      for (let index = 0; index < 5; index += 1) {
        await seed({
          owner: LOCAL_OWNER,
          artifact: artifactRow(`h${index}`, `hit${index}`, {
            title: `pagehit ${index}`,
            updated_at: `2026-10-15T12:00:0${index}.000Z`,
          }),
          versions: [versionRow(`h${index}`, 1)],
        });
      }
      await seed({ owner: LOCAL_OWNER, artifact: artifactRow("miss", "miss", { title: "unrelated" }), versions: [versionRow("miss", 1)] });
      await seed({
        owner: LOCAL_OWNER,
        artifact: artifactRow("gone", "gone", { title: "pagehit gone", status: "expired", expired_at: NOW, expired_reason: "run_slimmed" }),
        versions: [versionRow("gone", 1)],
      });
      const all = await store.search(LOCAL_OWNER, { text: "pagehit", limit: 20, offset: 0 });
      expect(all.total).toBe(6);
      expect(all.rows.map((row) => row.id).sort()).toEqual(["gone", "hit0", "hit1", "hit2", "hit3", "hit4"]);
      const first = await store.search(LOCAL_OWNER, { text: "pagehit", limit: 4, offset: 0 });
      const second = await store.search(LOCAL_OWNER, { text: "pagehit", limit: 4, offset: 4 });
      expect(first.rows).toHaveLength(4);
      expect(second.rows).toHaveLength(2);
      expect(first.total).toBe(6);
      expect(second.total).toBe(6);
      expect(new Set([...first.rows, ...second.rows].map((row) => row.id)).size).toBe(6);
      const expired = await store.search(LOCAL_OWNER, { text: "pagehit", status: "expired", limit: 10, offset: 0 });
      expect(expired.rows.map((row) => row.id)).toEqual(["gone"]);
      expect((await store.search(LOCAL_OWNER, { text: "zzznothing", limit: 10, offset: 0 })).total).toBe(0);
      expect((await store.search(LOCAL_OWNER, { text: "pagehit", projectId: "elsewhere", limit: 10, offset: 0 })).rows).toEqual([]);
    });

    it("matches every search term as a word, the last also as a prefix, in each searched field", async () => {
      const { store, seed } = await create();
      const rows: Array<[string, Partial<MemoryArtifactInput>]> = [
        ["title", { title: "Quarterly revenue report" }],
        ["description", { description: "covers churn analysis" }],
        ["tags", { tags_json: '["finance","weekly"]' }],
        ["summary", { summary: "monthly rollup" }],
        ["owner", { owner_kind: "agent", owner_pipeline: null, owner_stage: null, owner_agent: "forecaster" }],
        ["none", { title: "nothing relevant" }],
      ];
      for (const [id, extra] of rows) {
        await seed({ owner: LOCAL_OWNER, artifact: artifactRow(id, id, { title: "plain", ...extra }), versions: [versionRow(id, 1)] });
      }
      const ids = async (text: string) => (await store.search(LOCAL_OWNER, { text, limit: 10, offset: 0 })).rows.map((row) => row.id).sort();
      expect(await ids("revenue report")).toEqual(["title"]);
      expect(await ids("REVENUE")).toEqual(["title"]);
      expect(await ids("quarterly rep")).toEqual(["title"]);
      expect(await ids("revenue churn")).toEqual([]);
      expect(await ids("churn")).toEqual(["description"]);
      expect(await ids("finance")).toEqual(["tags"]);
      expect(await ids("rollup")).toEqual(["summary"]);
      expect(await ids("forecaster")).toEqual(["owner"]);
      expect(await ids("revenue AND OR")).toEqual(["title"]);
      expect(await store.search(LOCAL_OWNER, { text: "!!! AND", limit: 10, offset: 0 })).toEqual({ rows: [], total: 0 });
    });

    it("lists available indexed rows for repair in key order, whatever their run", async () => {
      const { store, seed } = await create();
      const indexed = (key: string, extra: Partial<MemoryArtifactInput> = {}) =>
        seed({
          owner: LOCAL_OWNER,
          artifact: artifactRow(key, key, { origin: "indexed", source_run_id: "run-1", source_stage_id: "write", source_attempt: 1, ...extra }),
          versions: [versionRow(key, 1, { relative_path: `${key}.md` })],
        });
      await indexed("i3", { source_run_id: "run-gone" });
      await indexed("i1");
      await indexed("i2", { source_run_id: null });
      await indexed("x-expired", { status: "expired", expired_at: NOW, expired_reason: "run_slimmed" });
      await indexed("x-deleted", { deleted_at: NOW });
      await indexed("x-published", { origin: "published" });
      await indexed("i4", { source_run_id: "run-2" });
      await seed({ owner: OTHER, artifact: artifactRow("i0", "i0", { origin: "indexed", source_run_id: "run-1" }), versions: [versionRow("i0", 1)] });

      const batch = await store.listIndexedRepairBatch(LOCAL_OWNER, "", 10);
      expect(batch.map((row) => [row.key, row.source_run_id])).toEqual([
        ["i1", "run-1"],
        ["i2", ""],
        ["i3", "run-gone"],
        ["i4", "run-2"],
      ]);
      expect(batch[0]).toMatchObject({ source_stage_id: "write", source_attempt: 1, relative_path: "i1.md" });
      expect((await store.listIndexedRepairBatch(LOCAL_OWNER, "i1", 2)).map((row) => row.key)).toEqual(["i2", "i3"]);
      expect(await store.listIndexedRepairBatch(LOCAL_OWNER, "i4", 10)).toEqual([]);
    });

    it("counts, promotes, expires and purges session artifacts", async () => {
      const { store, seed } = await create();
      const session = (key: string, extra: Partial<MemoryArtifactInput> = {}) =>
        seed({
          owner: LOCAL_OWNER,
          artifact: artifactRow(key, key, { scope: "session", source_session_id: "sess-1", expires_at: "2026-11-14T12:00:00.000Z", ...extra }),
          versions: [versionRow(key, 1)],
        });
      await session("s1");
      await session("s2", { expires_at: "2026-10-01T00:00:00.000Z" });
      await session("s3", { status: "expired", expired_at: NOW, expired_reason: "session_expired" });
      await seed({ owner: LOCAL_OWNER, artifact: artifactRow("proj1", "proj1", { source_session_id: "sess-1" }), versions: [versionRow("proj1", 1)] });
      expect(await store.countSessionArtifacts(LOCAL_OWNER, "sess-1")).toBe(2);
      expect(await store.countSessionArtifacts(LOCAL_OWNER, "sess-2")).toBe(0);
      expect((await store.listSessionArtifacts(LOCAL_OWNER, "sess-1", "s1")).map((row) => row.key)).toEqual(["s1"]);

      expect(await store.expireDueSessionArtifacts(LOCAL_OWNER, NOW)).toBe(1);
      const [expired] = await store.findArtifacts(LOCAL_OWNER, { artifactOwner: STAGE_OWNER, id: "s2" });
      expect(expired).toMatchObject({ status: "expired", expired_at: NOW, expired_reason: "session_expired" });
      expect(await store.countSessionArtifacts(LOCAL_OWNER, "sess-1")).toBe(1);
      expect(await store.expireDueSessionArtifacts(LOCAL_OWNER, NOW)).toBe(0);

      expect(await store.promoteSessionArtifact(LOCAL_OWNER, "s1", "2026-10-16T00:00:00.000Z")).toBe("promoted");
      const [promoted] = await store.findArtifacts(LOCAL_OWNER, { artifactOwner: STAGE_OWNER, id: "s1" });
      expect(promoted).toMatchObject({ scope: "project", expires_at: null, updated_at: "2026-10-16T00:00:00.000Z" });
      expect(await store.promoteSessionArtifact(LOCAL_OWNER, "s1", NOW)).toBe("not_session");
      expect(await store.promoteSessionArtifact(LOCAL_OWNER, "s2", NOW)).toBe("expired");
      expect(await store.promoteSessionArtifact(LOCAL_OWNER, "missing", NOW)).toBe("not_found");

      expect((await store.listSessionArtifactKeys(LOCAL_OWNER, ["sess-1"])).sort()).toEqual(["s2", "s3"]);
      expect(await store.listSessionArtifactKeys(LOCAL_OWNER, [])).toEqual([]);
      await store.deleteArtifactRows(LOCAL_OWNER, "s2");
      expect(await store.listVersions(LOCAL_OWNER, "s2")).toEqual([]);
      expect(await store.findArtifacts(LOCAL_OWNER, { artifactOwner: STAGE_OWNER, id: "s2" })).toEqual([]);
      expect(await store.listSessionArtifactKeys(LOCAL_OWNER, ["sess-1"])).toEqual(["s3"]);
    });

    it("approves origins with a cap, lists newest first, and revokes", async () => {
      const { store, seed } = await create();
      await seed({ owner: LOCAL_OWNER, artifact: artifactRow("live1", "board", { kind: "live.html" }), versions: [versionRow("live1", 1)] });
      expect(await store.getArtifactHead(LOCAL_OWNER, "live1")).toEqual({
        hidden: 0,
        deleted_at: null,
        kind: "live.html",
        current_version: 1,
      });
      expect(await store.getArtifactHead(LOCAL_OWNER, "nope")).toBeUndefined();
      expect(await store.getArtifactHead(OTHER, "live1")).toBeUndefined();
      const approve = (hash: string, at: string, by: "console" | "cli" | "api" = "console") =>
        store.approveOrigins(LOCAL_OWNER, { storageKey: "live1", hash, originsJson: `{"h":"${hash}"}`, approvedAt: at, by, cap: 2 });
      await approve("h1", "2026-10-15T12:00:01.000Z");
      await approve("h2", "2026-10-15T12:00:02.000Z");
      await approve("h3", "2026-10-15T12:00:03.000Z");
      expect((await store.listOriginApprovals(LOCAL_OWNER, "live1")).map((row) => row.origins_hash)).toEqual(["h3", "h2"]);
      expect(await store.getOriginApproval(LOCAL_OWNER, "live1", "h1")).toBeUndefined();
      await approve("h2", "2026-10-15T12:00:09.000Z", "api");
      const [first, second] = await store.listOriginApprovals(LOCAL_OWNER, "live1");
      expect(first).toMatchObject({ origins_hash: "h2", approved_at: "2026-10-15T12:00:09.000Z", approved_by: "api", artifact_key: "live1" });
      expect(second?.origins_hash).toBe("h3");
      expect(await store.listOriginApprovals(OTHER, "live1")).toEqual([]);
      expect(await store.revokeOrigins(OTHER, "live1")).toBe(0);
      expect(await store.revokeOrigins(LOCAL_OWNER, "live1", "nothing")).toBe(0);
      expect(await store.revokeOrigins(LOCAL_OWNER, "live1", "h3")).toBe(1);
      expect(await store.revokeOrigins(LOCAL_OWNER, "live1")).toBe(1);
      expect(await store.listOriginApprovals(LOCAL_OWNER, "live1")).toEqual([]);
    });

    it("publishes versions atomically", async () => {
      const { store } = await create();
      const commit = (version: number, extra: Record<string, unknown> = {}) =>
        store.commitVersion(LOCAL_OWNER, {
          storageKey: "pub1",
          version,
          id: "doc",
          projectRootId: PROJECT,
          ownerColumns: { owner_kind: "stage", owner_pipeline: "sales", owner_stage: "report", owner_agent: null },
          kind: "static.markdown",
          row: { title: `Doc v${version}`, description: null, tagsJson: '["a"]', summary: null, scope: "project", expiresAt: null, now: `2026-10-15T12:00:0${version}.000Z` },
          provenance: { source: "api", sourceRunId: null, sourceStageId: null, sourceAttempt: null, sourceSessionId: null, hidden: 0 },
          versionRow: { contentType: "text/markdown", sizeBytes: version * 5, contentHash: `hash-${version}`, manifestJson: '{"kind":"static.markdown"}', relativePath: "body.md" },
          attempt: null,
          search: { title: `Doc v${version}`, description: null, tagsJson: '["a"]', summary: null, ownerText: "stage:sales:report sales report", projectRootId: PROJECT, kind: "static.markdown", body: "" },
          liveBindings: null,
          ...extra,
        });
      expect(await store.getPublishedHead(LOCAL_OWNER, "pub1")).toBeUndefined();
      expect(await store.maxVersion(LOCAL_OWNER, "pub1")).toBe(0);
      await commit(1);
      expect(await store.getPublishedHead(LOCAL_OWNER, "pub1")).toEqual({
        origin: "published",
        kind: "static.markdown",
        current_version: 1,
        content_hash: "hash-1",
        storage: "store",
      });
      expect(await store.hasVersion(LOCAL_OWNER, "pub1", 1)).toBe(true);
      expect(await store.hasVersion(LOCAL_OWNER, "pub1", 2)).toBe(false);
      await commit(2);
      expect(await store.maxVersion(LOCAL_OWNER, "pub1")).toBe(2);
      expect((await store.listVersions(LOCAL_OWNER, "pub1")).map((row) => row.version)).toEqual([2, 1]);
      expect(await listIds(store, LOCAL_OWNER)).toEqual(["doc"]);
      const [row] = await store.findArtifacts(LOCAL_OWNER, { artifactOwner: STAGE_OWNER, id: "doc" });
      expect(row).toMatchObject({ title: "Doc v2", current_version: 2, size_bytes: 10, status: "available" });

      await expect(commit(2)).rejects.toMatchObject({ code: "ARTIFACT_VERSION_CONFLICT" });
      await expect(commit(3, { failAfterInsert: true })).rejects.toThrow(/injected/);
      expect(await store.hasVersion(LOCAL_OWNER, "pub1", 3)).toBe(false);
      expect(await store.getPublishedHead(LOCAL_OWNER, "pub1")).toMatchObject({ current_version: 2 });

      expect(await store.getPublishedHead(OTHER, "pub1")).toBeUndefined();
      expect(await store.maxVersion(OTHER, "pub1")).toBe(0);
      expect(await store.hasVersion(OTHER, "pub1", 1)).toBe(false);
    });

    it("republishes identical content in place and prunes old versions", async () => {
      const { store, seed } = await create();
      await seed({
        owner: LOCAL_OWNER,
        artifact: artifactRow("pub2", "doc", { current_version: 3, status: "expired", expired_at: NOW, expired_reason: "run_slimmed", title: "old" }),
        versions: [versionRow("pub2", 1), versionRow("pub2", 2, { pinned: true }), versionRow("pub2", 3)],
      });
      await store.republishUnchanged(LOCAL_OWNER, {
        storageKey: "pub2",
        version: 3,
        row: { title: "new", description: "d", tagsJson: '["t"]', summary: "s", scope: "project", expiresAt: null, now: "2026-10-16T00:00:00.000Z" },
        attempt: null,
        search: { title: "new", description: "d", tagsJson: '["t"]', summary: "s", ownerText: "x", projectRootId: PROJECT, kind: "static.markdown", body: "" },
      });
      const [row] = await store.findArtifacts(LOCAL_OWNER, { artifactOwner: STAGE_OWNER, id: "doc" });
      expect(row).toMatchObject({ title: "new", description: "d", summary: "s", status: "available", expired_at: null, expired_reason: null, updated_at: "2026-10-16T00:00:00.000Z" });
      expect(await store.listVersionsForPrune(LOCAL_OWNER, "pub2")).toEqual([
        { version: 3, pinned: false, storage: "store" },
        { version: 2, pinned: true, storage: "store" },
        { version: 1, pinned: false, storage: "store" },
      ]);
      await store.deleteVersionRow(LOCAL_OWNER, "pub2", 1);
      expect((await store.listVersions(LOCAL_OWNER, "pub2")).map((item) => item.version)).toEqual([3, 2]);
      await store.deleteVersionRow(OTHER, "pub2", 2);
      expect((await store.listVersions(LOCAL_OWNER, "pub2")).map((item) => item.version)).toEqual([3, 2]);
      expect(await store.listVersionsForPrune(OTHER, "pub2")).toEqual([]);
    });

    it("drops live snapshots a new version no longer asks for", async () => {
      const { store, seed } = await create();
      const binding = (id: string, fn: string) => ({ id, function: fn, args: {} });
      const snapshot = (id: string, hash: string): ArtifactSnapshotRow => ({ binding_id: id, args_hash: hash, value_json: "1", fetched_at: NOW, duration_ms: 1, status: "ok", error_code: null });
      const { argsHash } = await import("../artifacts/manifest.js");
      const same = argsHash({});
      await seed({
        owner: LOCAL_OWNER,
        artifact: artifactRow("live2", "board", { kind: "live.declarative", live_status: "fresh" }),
        versions: [versionRow("live2", 1, { manifest_json: JSON.stringify({ kind: "live.declarative", bindings: [binding("a", "f1"), binding("b", "f2")] }) })],
        snapshots: [snapshot("a", same), snapshot("b", same)],
      });
      await store.commitVersion(LOCAL_OWNER, {
        storageKey: "live2",
        version: 2,
        id: "board",
        projectRootId: PROJECT,
        ownerColumns: { owner_kind: "stage", owner_pipeline: "sales", owner_stage: "report", owner_agent: null },
        kind: "live.declarative",
        row: { title: "board", description: null, tagsJson: "[]", summary: null, scope: "project", expiresAt: null, now: NOW },
        provenance: { source: "api", sourceRunId: null, sourceStageId: null, sourceAttempt: null, sourceSessionId: null, hidden: 0 },
        versionRow: { contentType: "application/json", sizeBytes: 1, contentHash: "h2", manifestJson: "{}", relativePath: "body.json" },
        attempt: null,
        search: { title: "board", description: null, tagsJson: "[]", summary: null, ownerText: "x", projectRootId: PROJECT, kind: "live.declarative", body: "" },
        liveBindings: [binding("a", "f1")],
      });
      expect((await store.listSnapshots(LOCAL_OWNER, "live2")).map((row) => row.binding_id)).toEqual(["a"]);
      expect(await store.getLiveRow(LOCAL_OWNER, "live2")).toMatchObject({ live_status: "fresh", last_refreshed_at: NOW, last_error_code: null });
      await store.commitVersion(LOCAL_OWNER, {
        storageKey: "live2",
        version: 3,
        id: "board",
        projectRootId: PROJECT,
        ownerColumns: { owner_kind: "stage", owner_pipeline: "sales", owner_stage: "report", owner_agent: null },
        kind: "static.markdown",
        row: { title: "board", description: null, tagsJson: "[]", summary: null, scope: "project", expiresAt: null, now: NOW },
        provenance: { source: "api", sourceRunId: null, sourceStageId: null, sourceAttempt: null, sourceSessionId: null, hidden: 0 },
        versionRow: { contentType: "text/markdown", sizeBytes: 1, contentHash: "h3", manifestJson: "{}", relativePath: "body.md" },
        attempt: null,
        search: { title: "board", description: null, tagsJson: "[]", summary: null, ownerText: "x", projectRootId: PROJECT, kind: "static.markdown", body: "" },
        liveBindings: null,
      });
      expect(await store.listSnapshots(LOCAL_OWNER, "live2")).toEqual([]);
      expect(await store.getLiveRow(LOCAL_OWNER, "live2")).toMatchObject({ live_status: null, last_refreshed_at: null, last_error_code: null });
    });

    it("drops a snapshot whose binding now calls another function and resets the live status", async () => {
      const { store, seed } = await create();
      const { argsHash } = await import("../artifacts/manifest.js");
      const same = argsHash({});
      const liveManifest = (fn: string) =>
        JSON.stringify({
          kind: "live.declarative",
          format: "openui-lang",
          library: { name: "stageflow", version: "1.0.0" },
          bindings: [{ id: "rows", function: fn, args: {} }],
        });
      await seed({
        owner: LOCAL_OWNER,
        artifact: artifactRow("live4", "board", { kind: "live.declarative", live_status: "fresh", last_refreshed_at: NOW }),
        versions: [versionRow("live4", 1, { manifest_json: liveManifest("revenue_by_week") })],
        snapshots: [{ binding_id: "rows", args_hash: same, value_json: "1", fetched_at: NOW, duration_ms: 1, status: "ok", error_code: null }],
      });
      await store.commitVersion(LOCAL_OWNER, {
        storageKey: "live4",
        version: 2,
        id: "board",
        projectRootId: PROJECT,
        ownerColumns: { owner_kind: "stage", owner_pipeline: "sales", owner_stage: "report", owner_agent: null },
        kind: "live.declarative",
        row: { title: "board", description: null, tagsJson: "[]", summary: null, scope: "project", expiresAt: null, now: NOW },
        provenance: { source: "api", sourceRunId: null, sourceStageId: null, sourceAttempt: null, sourceSessionId: null, hidden: 0 },
        versionRow: { contentType: "application/json", sizeBytes: 1, contentHash: "h2", manifestJson: liveManifest("costs_by_week"), relativePath: "body.json" },
        attempt: null,
        search: { title: "board", description: null, tagsJson: "[]", summary: null, ownerText: "x", projectRootId: PROJECT, kind: "live.declarative", body: "" },
        liveBindings: [{ id: "rows", function: "costs_by_week", args: {} }],
      });
      expect(await store.listSnapshots(LOCAL_OWNER, "live4")).toEqual([]);
      expect(await store.getLiveRow(LOCAL_OWNER, "live4")).toMatchObject({ live_status: null, last_refreshed_at: null });
    });

    it("records attempt publishes and lists a run's published versions", async () => {
      const { store } = await create();
      const key = "proj::stage:sales:report/doc";
      const commit = (version: number, attempt: number, runId = "run-1") =>
        store.commitVersion(LOCAL_OWNER, {
          storageKey: key,
          version,
          id: "doc",
          projectRootId: PROJECT,
          ownerColumns: { owner_kind: "stage", owner_pipeline: "sales", owner_stage: "report", owner_agent: null },
          kind: "static.markdown",
          row: { title: "Doc", description: null, tagsJson: "[]", summary: null, scope: "project", expiresAt: null, now: NOW },
          provenance: { source: "stage", sourceRunId: runId, sourceStageId: "report", sourceAttempt: attempt, sourceSessionId: null, hidden: 0 },
          versionRow: { contentType: "text/markdown", sizeBytes: 1, contentHash: `h${version}`, manifestJson: '{"kind":"static.table"}', relativePath: "body.md" },
          attempt: { runId, stageId: "report", attempt, unchanged: false, createdAt: NOW },
          search: { title: "Doc", description: null, tagsJson: "[]", summary: null, ownerText: "x", projectRootId: PROJECT, kind: "static.markdown", body: "" },
          liveBindings: null,
        });
      await commit(1, 1);
      await commit(2, 2);
      expect(await store.listAttemptPublishKeys(LOCAL_OWNER, { runId: "run-1", stageId: "report", attempt: 2 })).toEqual([key]);
      expect(await store.listAttemptPublishKeys(LOCAL_OWNER, { runId: "run-1", stageId: "report", attempt: 3 })).toEqual([]);
      expect(await store.listAttemptPublishKeys(OTHER, { runId: "run-1", stageId: "report", attempt: 2 })).toEqual([]);
      expect(await store.hasArtifactKey(LOCAL_OWNER, ["nope", key])).toBe(true);
      expect(await store.hasArtifactKey(LOCAL_OWNER, ["nope"])).toBe(false);
      expect(await store.hasArtifactKey(OTHER, [key])).toBe(false);
      const rows = await store.listPublishedForRun(LOCAL_OWNER, { runId: "run-1", run: { projectRoot: PROJECT, pipelineId: "sales" } });
      expect(rows.map((row) => [row.stage_id, row.id, row.version, row.storage_key])).toEqual([
        ["report", "doc", 1, key],
        ["report", "doc", 2, key],
      ]);
      expect(rows[0]?.manifest_json).toBe('{"kind":"static.table"}');
      expect(await store.listPublishedForRun(LOCAL_OWNER, { runId: "run-2", run: undefined })).toEqual([]);
      expect(await store.listPublishedForRun(OTHER, { runId: "run-1", run: { projectRoot: PROJECT, pipelineId: "sales" } })).toEqual([]);
    });

    it("records the run, stage, attempt and path a version was published from", async () => {
      const { store } = await create();
      const key = "proj::stage:sales:report/doc";
      const attemptOf = (runId: string, attempt: number, unchanged = false) => ({
        runId,
        stageId: "report",
        attempt,
        unchanged,
        createdAt: NOW,
        path: `stages/report/attempts/${attempt}/artifacts/out.md`,
      });
      const row = { title: "Doc", description: null, tagsJson: "[]", summary: null, scope: "project" as const, expiresAt: null, now: NOW };
      const search = { title: "Doc", description: null, tagsJson: "[]", summary: null, ownerText: "x", projectRootId: PROJECT, kind: "static.markdown", body: "" };
      const commit = (version: number, runId: string) =>
        store.commitVersion(LOCAL_OWNER, {
          storageKey: key,
          version,
          id: "doc",
          projectRootId: PROJECT,
          ownerColumns: { owner_kind: "stage", owner_pipeline: "sales", owner_stage: "report", owner_agent: null },
          kind: "static.markdown",
          row,
          provenance: { source: "stage", sourceRunId: runId, sourceStageId: "report", sourceAttempt: 1, sourceSessionId: null, hidden: 0 },
          versionRow: { contentType: "text/markdown", sizeBytes: version, contentHash: `h${version}`, manifestJson: '{"kind":"static.markdown"}', relativePath: "content.md" },
          attempt: attemptOf(runId, 1),
          search,
          liveBindings: null,
        });
      const files = async (runId: string, owner = LOCAL_OWNER) => store.listRunFiles!(owner, runId);
      const file = (version: number, attempt = 1) => ({
        path: `stages/report/attempts/${attempt}/artifacts/out.md`,
        stage_id: "report",
        attempt,
        storage_key: key,
        version,
        relative_path: "content.md",
        content_hash: `h${version}`,
        size_bytes: version,
      });

      await commit(1, "run-1");
      await commit(2, "run-2");
      await store.republishUnchanged(LOCAL_OWNER, { storageKey: key, version: 2, row, attempt: attemptOf("run-3", 2, true), search });
      expect(await files("run-1")).toEqual([file(1)]);
      expect(await files("run-2")).toEqual([file(2)]);
      expect(await files("run-3")).toEqual([file(2, 2)]);
      expect(await files("run-1", OTHER)).toEqual([]);
      expect((await store.listVersionsForPrune(LOCAL_OWNER, key)).map((item) => item.runFile)).toEqual([true, true]);

      await store.expireIndexedRun(LOCAL_OWNER, "run-1", "run_slimmed", NOW);
      expect(await files("run-1")).toEqual([file(1)]);
      await store.expireIndexedRun(OTHER, "run-1", "run_deleted", NOW);
      expect(await files("run-1")).toEqual([file(1)]);
      await store.expireIndexedRun(LOCAL_OWNER, "run-1", "run_deleted", NOW);
      expect(await files("run-1")).toEqual([]);
      expect((await store.listVersionsForPrune(LOCAL_OWNER, key)).find((item) => item.version === 1)?.runFile).toBeUndefined();

      await store.deleteVersionRow(LOCAL_OWNER, key, 2);
      expect(await files("run-2")).toEqual([]);
      await commit(3, "run-4");
      await store.deleteArtifactRows(LOCAL_OWNER, key, { keepAttemptPublishes: true });
      expect(await files("run-4")).toEqual([]);
    });

    it("indexes a stage attempt's deliverables and replaces an earlier attempt", async () => {
      const { store } = await create();
      const deliverable = (id: string) => ({
        key: `proj::stage:sales:report/${id}`,
        id,
        title: `${id}.md`,
        relative: `${id}.md`,
        kind: "static.markdown",
        contentType: "text/markdown",
        size: 3,
        hash: "abc",
        body: "",
        bodyIncomplete: false,
      });
      const write = (attempt: number, ids: string[]) =>
        store.writeIndexedAttempt(LOCAL_OWNER, {
          runId: "run-1",
          stageId: "report",
          attempt,
          rows: ids.map(deliverable),
          pipelineId: "sales",
          projectId: PROJECT,
          now: NOW,
          expiresAt: "2026-12-01T00:00:00.000Z",
        });
      await write(1, ["a", "b"]);
      expect((await listIds(store, LOCAL_OWNER)).sort()).toEqual(["a", "b"]);
      const [a] = await store.findArtifacts(LOCAL_OWNER, { artifactOwner: STAGE_OWNER, id: "a" });
      expect(a).toMatchObject({ origin: "indexed", current_version: 1, source_attempt: 1, expires_at: "2026-12-01T00:00:00.000Z" });
      expect(await store.getVersion(LOCAL_OWNER, deliverable("a").key, 1)).toMatchObject({ relative_path: "a.md", content_hash: "abc", size_bytes: 3 });
      await write(2, ["a"]);
      expect(await listIds(store, LOCAL_OWNER)).toEqual(["a"]);
      const [again] = await store.findArtifacts(LOCAL_OWNER, { artifactOwner: STAGE_OWNER, id: "a" });
      expect(again?.source_attempt).toBe(2);
      await store.clearIndexedAttempt(OTHER, { runId: "run-1", stageId: "report", attempt: 2 });
      expect(await listIds(store, LOCAL_OWNER)).toEqual(["a"]);
      await store.clearIndexedAttempt(LOCAL_OWNER, { runId: "run-1", stageId: "report", attempt: 2 });
      expect(await listIds(store, LOCAL_OWNER)).toEqual([]);
    });

    it("lists only store-backed versions as stored", async () => {
      const { store } = await create();
      const deliverable = (id: string) => ({
        key: `proj::stage:sales:report/${id}`,
        id,
        title: `${id}.md`,
        relative: `${id}.md`,
        kind: "static.markdown",
        contentType: "text/markdown",
        size: 3,
        hash: "abc",
        body: "",
        bodyIncomplete: false,
      });
      await store.writeIndexedAttempt(LOCAL_OWNER, {
        runId: "run-1",
        stageId: "report",
        attempt: 1,
        rows: [deliverable("indexed")],
        pipelineId: "sales",
        projectId: PROJECT,
        now: NOW,
        expiresAt: "2026-12-01T00:00:00.000Z",
      });
      const publishKey = `proj::stage:sales:report/published`;
      await store.commitVersion(LOCAL_OWNER, {
        storageKey: publishKey,
        version: 1,
        id: "published",
        projectRootId: PROJECT,
        ownerColumns: {
          owner_kind: "stage",
          owner_pipeline: "sales",
          owner_stage: "report",
          owner_agent: null,
        },
        kind: "static.markdown",
        row: {
          title: "Published",
          description: null,
          tagsJson: "[]",
          summary: null,
          scope: "project",
          expiresAt: null,
          now: NOW,
        },
        provenance: {
          source: "stage",
          sourceRunId: "run-1",
          sourceStageId: "report",
          sourceAttempt: 1,
          sourceSessionId: null,
          hidden: 0,
        },
        versionRow: {
          contentType: "text/markdown",
          sizeBytes: 1,
          contentHash: "hpub",
          manifestJson: '{"kind":"static.markdown"}',
          relativePath: "body.md",
        },
        attempt: {
          runId: "run-1",
          stageId: "report",
          attempt: 1,
          unchanged: false,
          createdAt: NOW,
        },
        search: {
          title: "Published",
          description: null,
          tagsJson: "[]",
          summary: null,
          ownerText: "x",
          projectRootId: PROJECT,
          kind: "static.markdown",
          body: "",
        },
        liveBindings: null,
      });
      expect((await store.listStoredVersions(LOCAL_OWNER)).map((row) => row.key)).toEqual([
        publishKey,
      ]);
      expect(await store.countArtifacts(LOCAL_OWNER)).toBe(2);
      expect(await store.countIndexedArtifacts!(LOCAL_OWNER)).toBe(1);
    });

    it("inventory published and indexed counts match store rows", async () => {
      const { store, seed } = await create();
      const { publishedArtifactCountFromStoredVersions } = await import("../artifacts/storeInventory.js");
      const livePubKey = `${PROJECT}::stage:sales:report/live-pub`;
      const deletedPubKey = `${PROJECT}::stage:sales:report/deleted-pub`;
      const liveIdxKey = `${PROJECT}::stage:sales:report/live-idx`;
      const deletedIdxKey = `${PROJECT}::stage:sales:report/deleted-idx`;
      const noStoreKey = `${PROJECT}::stage:sales:report/no-store`;
      await seed({
        owner: LOCAL_OWNER,
        artifact: artifactRow(livePubKey, "live-pub"),
        versions: [versionRow(livePubKey, 1)],
      });
      await seed({
        owner: LOCAL_OWNER,
        artifact: artifactRow(deletedPubKey, "deleted-pub", { deleted_at: NOW }),
        versions: [versionRow(deletedPubKey, 1)],
      });
      await seed({
        owner: LOCAL_OWNER,
        artifact: artifactRow(liveIdxKey, "live-idx", { origin: "indexed" }),
        versions: [versionRow(liveIdxKey, 1, { storage: null, relative_path: "live-idx.md" })],
      });
      await seed({
        owner: LOCAL_OWNER,
        artifact: artifactRow(deletedIdxKey, "deleted-idx", { origin: "indexed", deleted_at: NOW }),
        versions: [versionRow(deletedIdxKey, 1, { storage: null, relative_path: "deleted-idx.md" })],
      });
      await seed({
        owner: LOCAL_OWNER,
        artifact: artifactRow(noStoreKey, "no-store"),
        versions: [versionRow(noStoreKey, 1, { storage: null, relative_path: "gone.md" })],
      });
      const stored = await store.listStoredVersions(LOCAL_OWNER);
      expect(publishedArtifactCountFromStoredVersions(stored)).toBe(2);
      expect(stored).toHaveLength(2);
      expect(await store.countIndexedArtifacts!(LOCAL_OWNER)).toBe(1);
      expect(await store.countArtifacts(LOCAL_OWNER)).toBe(3);
    });

    it("stores refresh results, ends stuck refreshes and caps variants", async () => {
      const { store, seed } = await create();
      const { argsHash } = await import("../artifacts/manifest.js");
      const binding = { id: "rows", function: "revenue_by_week", args: {} };
      const hash = argsHash({});
      const project = { projectRoot: PROJECT, projectId: PROJECT };
      await seed({
        owner: LOCAL_OWNER,
        artifact: artifactRow("live3", "board", { kind: "live.declarative", updated_at: "2026-10-01T00:00:00.000Z" }),
        versions: [
          versionRow("live3", 1, {
            manifest_json: JSON.stringify({
              kind: "live.declarative",
              format: "openui-lang",
              library: { name: "stageflow", version: "1.0.0" },
              bindings: [binding],
            }),
          }),
        ],
      });
      expect(await store.getLiveRow(LOCAL_OWNER, "live3")).toMatchObject({ kind: "live.declarative", current_version: 1, live_status: null });
      expect(await store.getLiveRow(OTHER, "live3")).toBeUndefined();

      await store.markRefreshing(LOCAL_OWNER, "live3", "2026-10-01T00:00:00.000Z");
      expect((await store.getLiveRow(LOCAL_OWNER, "live3"))?.live_status).toBe("refreshing");
      expect(await store.recoverRefreshing(OTHER, { scope: "startup" })).toBe(0);
      expect(await store.recoverRefreshing(LOCAL_OWNER, { scope: "sweep", staleBefore: "2026-09-01T00:00:00.000Z", heldKeys: [] })).toBe(0);
      expect(await store.recoverRefreshing(LOCAL_OWNER, { scope: "sweep", staleBefore: "2026-12-01T00:00:00.000Z", heldKeys: ["live3"] })).toBe(0);
      expect(await store.recoverRefreshing(LOCAL_OWNER, { scope: "startup" })).toBe(1);
      expect(await store.getLiveRow(LOCAL_OWNER, "live3")).toMatchObject({ live_status: "error", last_error_code: "artifact.refresh_failed" });

      const write = (startedVersion: number, projectRoot = PROJECT) =>
        store.storeRefresh(LOCAL_OWNER, "live3", {
          project: { projectRoot, projectId: projectRoot },
          startedVersion,
          fetchedAt: NOW,
          results: [{ bindingId: "rows", argsHash: hash, valueJson: '{"n":1}', durationMs: 4.4 }],
          bindings: [binding],
          failed: false,
          lastErrorCode: null,
        });
      expect(await write(2)).toEqual({ kind: "superseded" });
      expect(await write(1, "elsewhere")).toEqual({ kind: "missing" });
      expect(await write(1)).toEqual({ kind: "stored", status: "fresh", last_refreshed_at: NOW });
      expect(await store.getSnapshot(LOCAL_OWNER, "live3", "rows", hash)).toMatchObject({ value_json: '{"n":1}', duration_ms: 4, status: "ok" });
      expect(await store.getLiveRow(LOCAL_OWNER, "live3")).toMatchObject({ live_status: "fresh", last_refreshed_at: NOW, last_error_code: null });

      await store.markRefreshing(LOCAL_OWNER, "live3", NOW);
      await store.forceRefreshTerminal(LOCAL_OWNER, "live3");
      expect(await store.getLiveRow(LOCAL_OWNER, "live3")).toMatchObject({ live_status: "stale", last_error_code: "artifact.refresh_failed" });

      const variant = (argsHashValue: string, at: string) =>
        store.storeVariantSnapshot(LOCAL_OWNER, "live3", {
          project,
          startedVersion: 1,
          bindingId: "rows",
          defaultArgsHash: hash,
          argsHash: argsHashValue,
          valueJson: "1",
          durationMs: 1,
          fetchedAt: at,
          variantCap: 2,
        });
      expect(await variant("v1", "2026-10-15T12:00:01.000Z")).toBe("stored");
      expect(await variant("v2", "2026-10-15T12:00:02.000Z")).toBe("stored");
      expect(await variant("v3", "2026-10-15T12:00:03.000Z")).toBe("stored");
      expect((await store.listSnapshots(LOCAL_OWNER, "live3")).map((row) => row.args_hash).sort()).toEqual([hash, "v2", "v3"].sort());
      expect(
        await store.storeVariantSnapshot(LOCAL_OWNER, "live3", {
          project,
          startedVersion: 9,
          bindingId: "rows",
          defaultArgsHash: hash,
          argsHash: "v4",
          valueJson: "1",
          durationMs: 1,
          fetchedAt: NOW,
          variantCap: 2,
        }),
      ).toBe("superseded");
    });

    it("finds a saved artifact in any state, preferring one not deleted", async () => {
      const { store, seed } = await create();
      await seed({ owner: LOCAL_OWNER, artifact: artifactRow("p1::stage:sales:report/card", "card", { project_root_id: "p1", deleted_at: NOW }) });
      await seed({ owner: LOCAL_OWNER, artifact: artifactRow("p2::stage:sales:report/card", "card", { project_root_id: "p2", hidden: 1 }) });
      expect(await store.findSavedArtifact(LOCAL_OWNER, { artifactOwner: STAGE_OWNER, id: "card" })).toMatchObject({ project_root_id: "p2", deleted_at: null });
      expect(await store.findSavedArtifact(OTHER, { artifactOwner: STAGE_OWNER, id: "card" })).toBeUndefined();
      expect(await store.findSavedArtifact(LOCAL_OWNER, { artifactOwner: STAGE_OWNER, id: "none" })).toBeUndefined();
    });

    it("lets two owners hold the same storage key", async () => {
      const { store, seed } = await create();
      await seed({ owner: LOCAL_OWNER, artifact: artifactRow("shared", "doc", { title: "mine sharedword" }), versions: [versionRow("shared", 1)] });
      await seed({
        owner: OTHER,
        artifact: artifactRow("shared", "doc", { title: "theirs sharedword" }),
        versions: [versionRow("shared", 1, { size_bytes: 99 })],
      });
      const titles = async (owner: OwnerScope) =>
        (await store.search(owner, { text: "sharedword", limit: 10, offset: 0 })).rows.map((row) => row.title);
      expect(await titles(LOCAL_OWNER)).toEqual(["mine sharedword"]);
      expect(await titles(OTHER)).toEqual(["theirs sharedword"]);
      const [mine] = await store.findArtifacts(LOCAL_OWNER, { artifactOwner: STAGE_OWNER, id: "doc" });
      const [theirs] = await store.findArtifacts(OTHER, { artifactOwner: STAGE_OWNER, id: "doc" });
      expect(mine).toMatchObject({ title: "mine sharedword", size_bytes: 10 });
      expect(theirs).toMatchObject({ title: "theirs sharedword", size_bytes: 99 });
      await store.deleteArtifactRows(OTHER, "shared");
      expect(await titles(OTHER)).toEqual([]);
      expect(await titles(LOCAL_OWNER)).toEqual(["mine sharedword"]);
      expect(await store.findArtifacts(OTHER, { artifactOwner: STAGE_OWNER, id: "doc" })).toEqual([]);
      expect((await store.listVersions(LOCAL_OWNER, "shared")).map((row) => row.version)).toEqual([1]);
    });

    it("isolates one owner's rows from another on every method", async () => {
      const { store, seed } = await create();
      await seed({
        owner: LOCAL_OWNER,
        artifact: artifactRow("mine", "mine", { title: "isolated needle", scope: "session", source_session_id: "sess-1", expires_at: "2026-10-01T00:00:00.000Z" }),
        versions: [versionRow("mine", 1)],
        snapshots: [{ binding_id: "a", args_hash: "h", value_json: null, fetched_at: NOW, duration_ms: 1, status: "ok", error_code: null }],
        approvals: { hash: NOW },
      });
      expect(await listIds(store, OTHER)).toEqual([]);
      expect(await listIds(store, OTHER, { scope: "session" })).toEqual([]);
      expect((await store.search(OTHER, { text: "isolated", limit: 10, offset: 0 }))).toEqual({ rows: [], total: 0 });
      expect(await store.findArtifacts(OTHER, { artifactOwner: STAGE_OWNER, id: "mine" })).toEqual([]);
      expect(await store.locateContent(OTHER, { artifactOwner: STAGE_OWNER, id: "mine", projectId: PROJECT })).toBeUndefined();
      expect(await store.listVersions(OTHER, "mine")).toEqual([]);
      expect(await store.getVersion(OTHER, "mine", 1)).toBeUndefined();
      expect(await store.listSnapshots(OTHER, "mine")).toEqual([]);
      expect(await store.getOriginApproval(OTHER, "mine", "hash")).toBeUndefined();
      expect(await store.countSessionArtifacts(OTHER, "sess-1")).toBe(0);
      expect(await store.listSessionArtifacts(OTHER, "sess-1", "mine")).toEqual([]);
      expect(await store.promoteSessionArtifact(OTHER, "mine", NOW)).toBe("not_found");
      expect(await store.expireDueSessionArtifacts(OTHER, NOW)).toBe(0);
      expect(await store.listSessionArtifactKeys(OTHER, ["sess-1"])).toEqual([]);
      await store.deleteArtifactRows(OTHER, "mine");

      // Nothing the other owner did touched the local owner's rows.
      expect(await listIds(store, LOCAL_OWNER, { scope: "session" })).toEqual(["mine"]);
      expect((await store.listVersions(LOCAL_OWNER, "mine")).map((row) => row.version)).toEqual([1]);
      expect(await store.listSnapshots(LOCAL_OWNER, "mine")).toHaveLength(1);
      expect(await store.getOriginApproval(LOCAL_OWNER, "mine", "hash")).toEqual({ approvedAt: NOW });
      expect(await store.countSessionArtifacts(LOCAL_OWNER, "sess-1")).toBe(1);
      expect((await store.search(LOCAL_OWNER, { text: "isolated", scope: "session", limit: 10, offset: 0 })).total).toBe(1);
      expect(await store.expireDueSessionArtifacts(LOCAL_OWNER, NOW)).toBe(1);
    });
  });
}

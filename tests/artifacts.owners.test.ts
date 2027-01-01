import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  ARTIFACT_OWNERS,
  artifactOwnerKey,
  artifactOwnerMatches,
  ownerColumns,
  ownerFromRow,
  ownerMatchSql,
  ownerSearchText,
  ownerSearchTextSql,
  ownerSubstringMatches,
  ownerSubstringSql,
  ownerSubstringText,
  parseOwnerKey,
  type ArtifactOwner,
  type ArtifactOwnerKind,
} from "../src/artifacts/owners.js";

const SAMPLES: { [K in ArtifactOwnerKind]: Extract<ArtifactOwner, { kind: K }> } = {
  stage: { kind: "stage", pipeline: "sales", stage: "summarize" },
  agent: { kind: "agent", agent: "helper" },
  guide: { kind: "guide" },
};

describe("artifact owner registry", () => {
  it("has a descriptor for every owner kind, keyed by its kind", () => {
    for (const kind of Object.keys(SAMPLES) as ArtifactOwnerKind[]) {
      expect(ARTIFACT_OWNERS[kind]?.kind).toBe(kind);
    }
    expect(Object.keys(ARTIFACT_OWNERS).sort()).toEqual(Object.keys(SAMPLES).sort());
  });

  it("round-trips every owner through its key and its row", () => {
    for (const owner of Object.values(SAMPLES)) {
      expect(parseOwnerKey(artifactOwnerKey(owner))).toEqual(owner);
      expect(ownerFromRow(ownerColumns(owner))).toEqual(owner);
    }
  });

  it("keeps the stored key formats and columns", () => {
    expect(artifactOwnerKey(SAMPLES.stage)).toBe("stage:sales:summarize");
    expect(artifactOwnerKey(SAMPLES.agent)).toBe("agent:helper");
    expect(artifactOwnerKey(SAMPLES.guide)).toBe("guide");
    expect(ownerColumns(SAMPLES.agent)).toEqual({ owner_kind: "agent", owner_pipeline: null, owner_stage: null, owner_agent: "helper" });
    expect(ownerColumns(SAMPLES.guide)).toEqual({ owner_kind: "guide", owner_pipeline: null, owner_stage: null, owner_agent: null });
    expect(ownerFromRow({ owner_kind: "unknown", owner_pipeline: "p", owner_stage: "s", owner_agent: null })).toEqual({
      kind: "stage",
      pipeline: "p",
      stage: "s",
    });
  });

  it("rejects keys no descriptor accepts", () => {
    for (const key of ["guide:x", "stage:a", "stage::b", "stage:a:", "agent:", "agent:a/b", "agent:a::b", "other:x"]) {
      expect(parseOwnerKey(key)).toBeUndefined();
    }
  });

  it("builds the same search text and SQL the queries used before the registry", () => {
    expect(ownerSearchText(ownerColumns(SAMPLES.stage))).toBe("stage:sales:summarize sales summarize");
    expect(ownerSearchText(ownerColumns(SAMPLES.agent))).toBe("agent:helper helper");
    expect(ownerSearchText(ownerColumns(SAMPLES.guide))).toBe("guide");
    expect(ownerMatchSql(SAMPLES.stage, { alias: "a", paramPrefix: "owner_" })).toEqual({
      sql: "a.owner_kind = 'stage' AND a.owner_pipeline = @owner_pipeline AND a.owner_stage = @owner_stage",
      params: { owner_pipeline: "sales", owner_stage: "summarize" },
    });
    expect(ownerMatchSql(SAMPLES.guide)).toEqual({ sql: "owner_kind = 'guide'", params: {} });
    expect(ownerSubstringSql("a", "owner_sub")).toBe(
      "instr(lower(trim(coalesce(a.owner_pipeline, '') || ' ' || coalesce(a.owner_stage, '') || ' ' || coalesce(a.owner_agent, '') || CASE WHEN a.owner_kind = 'guide' THEN ' guide' ELSE '' END)), lower(@owner_sub)) > 0",
    );
    expect(ownerSearchTextSql("a")).toBe(
      "CASE a.owner_kind WHEN 'agent' THEN 'agent:' || COALESCE(a.owner_agent, '') || ' ' || COALESCE(a.owner_agent, '') WHEN 'guide' THEN 'guide' ELSE 'stage:' || COALESCE(a.owner_pipeline, '') || ':' || COALESCE(a.owner_stage, '') || ' ' || COALESCE(a.owner_pipeline, '') || ' ' || COALESCE(a.owner_stage, '') END",
    );
  });

  it("decides owner matches as functions exactly as its SQL does", () => {
    const db = new Database(":memory:");
    try {
      db.exec(`CREATE TABLE a (owner_kind TEXT, owner_pipeline TEXT, owner_stage TEXT, owner_agent TEXT)`);
      const rows = [
        ownerColumns(SAMPLES.stage),
        ownerColumns(SAMPLES.agent),
        ownerColumns(SAMPLES.guide),
        { owner_kind: "stage", owner_pipeline: "Sales", owner_stage: null, owner_agent: null },
        { owner_kind: "agent", owner_pipeline: "sales", owner_stage: null, owner_agent: "helper" },
        { owner_kind: "mystery", owner_pipeline: "sales", owner_stage: "summarize", owner_agent: null },
        { owner_kind: "agent", owner_pipeline: null, owner_stage: null, owner_agent: "Équipe" },
        { owner_kind: "agent", owner_pipeline: null, owner_stage: null, owner_agent: "\u00a0padded" },
      ];
      const insert = db.prepare(`INSERT INTO a VALUES (@owner_kind, @owner_pipeline, @owner_stage, @owner_agent)`);
      for (const row of rows) insert.run(row);
      const stored = db.prepare(`SELECT rowid AS id, * FROM a ORDER BY rowid`).all() as Array<{ id: number } & (typeof rows)[number]>;

      for (const owner of [...Object.values(SAMPLES), { kind: "stage", pipeline: "Sales", stage: "" } as const]) {
        const match = ownerMatchSql(owner, { alias: "a" });
        const sqlIds = (db.prepare(`SELECT rowid AS id FROM a WHERE ${match.sql} ORDER BY rowid`).all(match.params) as Array<{ id: number }>).map(
          (row) => row.id,
        );
        expect(stored.filter((row) => artifactOwnerMatches(row, owner)).map((row) => row.id)).toEqual(sqlIds);
      }

      for (const value of ["sales", "help", "guide", "summarize", "", "sales summarize", "zzz", "SALES", "Équipe", "équipe", "ÉQUIPE", "\u00a0padded"]) {
        const sqlIds = (
          db.prepare(`SELECT rowid AS id FROM a WHERE ${ownerSubstringSql("a", "owner_sub")} ORDER BY rowid`).all({ owner_sub: value }) as Array<{
            id: number;
          }>
        ).map((row) => row.id);
        expect(stored.filter((row) => ownerSubstringMatches(row, value)).map((row) => row.id), value).toEqual(sqlIds);
      }
      expect(ownerSubstringText(ownerColumns(SAMPLES.guide))).toBe("guide");
      expect(ownerSubstringText(ownerColumns(SAMPLES.stage))).toBe("sales summarize");
    } finally {
      db.close();
    }
  });
});

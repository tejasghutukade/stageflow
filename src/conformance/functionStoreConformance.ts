import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FunctionDefinition } from "../config/loadFunction.js";
import type { FunctionInvocationView } from "../functions/history.js";
import type { FunctionPin, FunctionRevisionInput, FunctionStorePort } from "../functions/storePort.js";
import { LOCAL_OWNER, ownerScope } from "../owner/ownerScope.js";

export type FunctionStoreFixture = {
  store: FunctionStorePort;
  dispose?: () => Promise<void> | void;
};

const OTHER = ownerScope("other");
const PROJECT = "project-a";
const ELSEWHERE = "project-b";

function definition(id: string, source = "export default function execute() { return 1; }\n"): FunctionDefinition {
  return { id, name: id, kind: "tool", source } as FunctionDefinition;
}

function revision(id: string, yaml: string, extra: Partial<FunctionRevisionInput> = {}): FunctionRevisionInput {
  return {
    definition: definition(id, yaml),
    yaml,
    sourceHash: `hash-${yaml}`,
    contractVersion: 1,
    source: "api",
    author: "tester",
    summary: null,
    now: "2026-01-01T00:00:00.000Z",
    ...extra,
  };
}

function pin(functionId: string, extra: Partial<FunctionPin> = {}): FunctionPin {
  return {
    scope: "session",
    scopeId: "s1",
    functionId,
    revision: 1,
    sourceHash: "h1",
    contractVersion: 1,
    pinnedAt: "2026-01-01T00:00:00.000Z",
    ...extra,
  };
}

function invocation(id: string, createdAt: string, extra: Partial<FunctionInvocationView> = {}): FunctionInvocationView {
  return {
    id,
    functionId: "score",
    revision: 1,
    sourceHash: "h",
    kind: "tool",
    status: "succeeded",
    durationMs: 3,
    code: null,
    attachmentId: null,
    runId: "run-1",
    stageId: "stage-1",
    attempt: 1,
    sessionId: null,
    createdAt,
    ...extra,
  };
}

const at = (day: number): string => new Date(Date.UTC(2026, 0, day)).toISOString();

/**
 * Behaviour every `FunctionStorePort` keeps: definitions and revision order, the atomic save,
 * historic revisions, pins per scope, invocation history paging, filters and pruning, and owner
 * isolation.
 */
export function defineFunctionStoreConformance(
  name: string,
  create: () => FunctionStoreFixture | Promise<FunctionStoreFixture>,
): void {
  describe(`function store (${name})`, () => {
    let fixture: FunctionStoreFixture;
    let store: FunctionStorePort;

    beforeEach(async () => {
      fixture = await create();
      store = fixture.store;
    });

    afterEach(async () => {
      await fixture.dispose?.();
    });

    describe("definitions and revisions", () => {
      it("saves a revision and its definition together, numbering from 1", async () => {
        expect(await store.getDefinition(LOCAL_OWNER, PROJECT, "score")).toBeUndefined();
        const first = await store.saveRevision(LOCAL_OWNER, PROJECT, { ...revision("score", "v1"), fileHash: "f1" });
        const second = await store.saveRevision(LOCAL_OWNER, PROJECT, {
          ...revision("score", "v2", { now: "2026-01-02T00:00:00.000Z" }),
          fileHash: "f2",
        });
        expect([first, second]).toEqual([1, 2]);
        expect(await store.getDefinition(LOCAL_OWNER, PROJECT, "score")).toEqual({
          functionId: "score",
          currentRevision: 2,
          deleted: false,
          fileHash: "f2",
          issues: [],
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: "2026-01-02T00:00:00.000Z",
        });
        const saved = await store.getRevision(LOCAL_OWNER, PROJECT, "score", 1);
        expect(saved).toMatchObject({ functionId: "score", revision: 1, yaml: "v1", sourceHash: "hash-v1", author: "tester" });
        expect(saved?.definition).toEqual(definition("score", "v1"));
        expect(await store.getRevision(LOCAL_OWNER, PROJECT, "score", 3)).toBeUndefined();
      });

      it("lists definitions by id and revisions oldest first, per project", async () => {
        for (const id of ["zeta", "alpha", "Mid"]) {
          await store.saveRevision(LOCAL_OWNER, PROJECT, { ...revision(id, `${id}-1`), fileHash: "f" });
        }
        await store.saveRevision(LOCAL_OWNER, PROJECT, { ...revision("alpha", "alpha-2"), fileHash: "f" });
        await store.saveRevision(LOCAL_OWNER, ELSEWHERE, { ...revision("other", "o-1"), fileHash: "f" });
        expect((await store.listDefinitions(LOCAL_OWNER, PROJECT)).map((row) => row.functionId)).toEqual(["Mid", "alpha", "zeta"]);
        expect((await store.listRevisions(LOCAL_OWNER, PROJECT, "alpha")).map((row) => [row.revision, row.sourceHash])).toEqual([
          [1, "hash-alpha-1"],
          [2, "hash-alpha-2"],
        ]);
        expect(await store.listRevisions(LOCAL_OWNER, PROJECT, "other")).toEqual([]);
      });

      it("updates state only on a definition that exists, and saving clears issues and undeletes", async () => {
        await store.updateDefinitionState(LOCAL_OWNER, PROJECT, "ghost", { deleted: true }, at(2));
        expect(await store.getDefinition(LOCAL_OWNER, PROJECT, "ghost")).toBeUndefined();

        await store.saveRevision(LOCAL_OWNER, PROJECT, { ...revision("score", "v1"), fileHash: "f1" });
        const issues = [{ path: "kind", code: "function.kind_immutable", message: "no" }];
        await store.updateDefinitionState(LOCAL_OWNER, PROJECT, "score", { deleted: true, issues }, at(3));
        expect(await store.getDefinition(LOCAL_OWNER, PROJECT, "score")).toMatchObject({
          deleted: true,
          fileHash: "f1",
          issues,
          updatedAt: at(3),
        });
        await store.updateDefinitionState(LOCAL_OWNER, PROJECT, "score", { fileHash: null }, at(4));
        expect(await store.getDefinition(LOCAL_OWNER, PROJECT, "score")).toMatchObject({ deleted: true, fileHash: null, issues });

        await store.saveRevision(LOCAL_OWNER, PROJECT, { ...revision("score", "v2"), fileHash: "f2" });
        expect(await store.getDefinition(LOCAL_OWNER, PROJECT, "score")).toMatchObject({
          currentRevision: 2,
          deleted: false,
          fileHash: "f2",
          issues: [],
        });
      });

      it("records an invalid definition with no revision and keeps an existing revision", async () => {
        const issues = [{ path: "source", code: "function.syntax", message: "bad" }];
        await store.recordInvalid(LOCAL_OWNER, PROJECT, "broken", "fb", issues, at(1));
        expect(await store.getDefinition(LOCAL_OWNER, PROJECT, "broken")).toMatchObject({
          currentRevision: 0,
          deleted: false,
          fileHash: "fb",
          issues,
        });

        await store.saveRevision(LOCAL_OWNER, PROJECT, { ...revision("score", "v1"), fileHash: "f1" });
        await store.updateDefinitionState(LOCAL_OWNER, PROJECT, "score", { deleted: true }, at(2));
        await store.recordInvalid(LOCAL_OWNER, PROJECT, "score", "f9", issues, at(3));
        expect(await store.getDefinition(LOCAL_OWNER, PROJECT, "score")).toMatchObject({
          currentRevision: 1,
          deleted: false,
          fileHash: "f9",
          issues,
          createdAt: "2026-01-01T00:00:00.000Z",
          updatedAt: at(3),
        });
      });

      it("appends a historic revision after the highest, reuses the same text, and leaves the current one", async () => {
        await store.saveRevision(LOCAL_OWNER, PROJECT, { ...revision("score", "v1"), fileHash: "f1" });
        const historic = await store.appendHistoricRevision(LOCAL_OWNER, PROJECT, revision("score", "old"));
        expect(historic).toBe(2);
        expect(await store.appendHistoricRevision(LOCAL_OWNER, PROJECT, revision("score", "old"))).toBe(2);
        expect(await store.appendHistoricRevision(LOCAL_OWNER, PROJECT, revision("score", "v1"))).toBe(1);
        expect((await store.getDefinition(LOCAL_OWNER, PROJECT, "score"))?.currentRevision).toBe(1);
        expect((await store.getRevision(LOCAL_OWNER, PROJECT, "score", 2))?.author).toBeNull();
        expect((await store.listRevisions(LOCAL_OWNER, PROJECT, "score")).map((row) => row.revision)).toEqual([1, 2]);
      });

      it("saves after a historic revision with the next number after the highest", async () => {
        await store.saveRevision(LOCAL_OWNER, PROJECT, { ...revision("score", "v1"), fileHash: "f1" });
        expect(await store.appendHistoricRevision(LOCAL_OWNER, PROJECT, revision("score", "pinned"))).toBe(2);
        expect(await store.saveRevision(LOCAL_OWNER, PROJECT, { ...revision("score", "v3"), fileHash: "f3" })).toBe(3);
        expect(await store.getDefinition(LOCAL_OWNER, PROJECT, "score")).toMatchObject({ currentRevision: 3, fileHash: "f3" });
        expect((await store.getRevision(LOCAL_OWNER, PROJECT, "score", 2))?.yaml).toBe("pinned");
        expect((await store.getRevision(LOCAL_OWNER, PROJECT, "score", 3))?.yaml).toBe("v3");
      });

      it("finds the newest revision with the same text", async () => {
        await store.saveRevision(LOCAL_OWNER, PROJECT, { ...revision("score", "same"), fileHash: "f" });
        await store.saveRevision(LOCAL_OWNER, PROJECT, { ...revision("score", "other"), fileHash: "f" });
        await store.saveRevision(LOCAL_OWNER, PROJECT, { ...revision("score", "same"), fileHash: "f" });
        expect((await store.findRevisionByYaml(LOCAL_OWNER, PROJECT, "score", "same"))?.revision).toBe(3);
        expect(await store.findRevisionByYaml(LOCAL_OWNER, PROJECT, "score", "missing")).toBeUndefined();
      });
    });

    describe("pins", () => {
      it("keeps one pin per scope, scope id and function, the latest write winning", async () => {
        await store.savePins(LOCAL_OWNER, PROJECT, [pin("a"), pin("b", { revision: 2 })]);
        await store.savePins(LOCAL_OWNER, PROJECT, [pin("a", { revision: 3, pinnedAt: at(5) })]);
        await store.savePins(LOCAL_OWNER, PROJECT, [pin("a", { scope: "run", scopeId: "s1", revision: 7 })]);
        await store.savePins(LOCAL_OWNER, PROJECT, []);
        expect(await store.getPin(LOCAL_OWNER, PROJECT, "session", "s1", "a")).toEqual(pin("a", { revision: 3, pinnedAt: at(5) }));
        expect((await store.getPin(LOCAL_OWNER, PROJECT, "session", "s1", "b"))?.revision).toBe(2);
        expect((await store.getPin(LOCAL_OWNER, PROJECT, "run", "s1", "a"))?.revision).toBe(7);
        expect(await store.getPin(LOCAL_OWNER, PROJECT, "session", "s2", "a")).toBeUndefined();
        expect(await store.getPin(LOCAL_OWNER, ELSEWHERE, "session", "s1", "a")).toBeUndefined();
      });
    });

    describe("invocation history", () => {
      it("lists newest first for one function in one project, bounded by the limit", async () => {
        await store.recordInvocation(LOCAL_OWNER, PROJECT, invocation("old", at(1)));
        await store.recordInvocation(LOCAL_OWNER, PROJECT, invocation("new", at(3), { status: "failed", code: "timeout" }));
        await store.recordInvocation(LOCAL_OWNER, PROJECT, invocation("mid-b", at(2)));
        await store.recordInvocation(LOCAL_OWNER, PROJECT, invocation("mid-a", at(2)));
        await store.recordInvocation(LOCAL_OWNER, PROJECT, invocation("else", at(4), { functionId: "other" }));
        await store.recordInvocation(LOCAL_OWNER, ELSEWHERE, invocation("there", at(4)));
        const all = await store.listInvocations(LOCAL_OWNER, PROJECT, "score");
        expect(all.map((row) => row.id)).toEqual(["new", "mid-b", "mid-a", "old"]);
        expect(all[0]).toEqual(invocation("new", at(3), { status: "failed", code: "timeout" }));
        expect((await store.listInvocations(LOCAL_OWNER, PROJECT, "score", 2)).map((row) => row.id)).toEqual(["new", "mid-b"]);
        expect(await store.listInvocations(LOCAL_OWNER, PROJECT, "score", 0)).toHaveLength(4);
        expect((await store.listInvocations(LOCAL_OWNER, PROJECT, "other")).map((row) => row.id)).toEqual(["else"]);
      });

      it("prunes the oldest rows past the age cutoff, one batch at a time", async () => {
        for (let day = 1; day <= 6; day += 1) {
          await store.recordInvocation(LOCAL_OWNER, PROJECT, invocation(`d${day}`, at(day)));
        }
        expect(await store.pruneInvocations({ cutoff: at(4), maxRows: 100, limit: 2 })).toBe(2);
        expect((await store.listInvocations(LOCAL_OWNER, PROJECT, "score")).map((row) => row.id)).toEqual(["d6", "d5", "d4", "d3"]);
        expect(await store.pruneInvocations({ cutoff: at(4), maxRows: 100, limit: 5 })).toBe(1);
        expect(await store.pruneInvocations({ cutoff: at(4), maxRows: 100, limit: 5 })).toBe(0);
      });

      it("prunes every owner's rows together", async () => {
        await store.recordInvocation(LOCAL_OWNER, PROJECT, invocation("mine", at(1)));
        await store.recordInvocation(OTHER, PROJECT, invocation("theirs", at(2)));
        await store.recordInvocation(OTHER, PROJECT, invocation("fresh", at(9)));
        expect(await store.pruneInvocations({ cutoff: at(5), maxRows: 100, limit: 10 })).toBe(2);
        expect(await store.listInvocations(LOCAL_OWNER, PROJECT, "score")).toEqual([]);
        expect((await store.listInvocations(OTHER, PROJECT, "score")).map((row) => row.id)).toEqual(["fresh"]);
      });

      it("prunes the oldest rows over the row cap when more are over the cap than past the age", async () => {
        for (let day = 1; day <= 6; day += 1) {
          await store.recordInvocation(LOCAL_OWNER, PROJECT, invocation(`d${day}`, at(day)));
        }
        expect(await store.pruneInvocations({ cutoff: at(2), maxRows: 2, limit: 3 })).toBe(3);
        expect((await store.listInvocations(LOCAL_OWNER, PROJECT, "score")).map((row) => row.id)).toEqual(["d6", "d5", "d4"]);
      });
    });

    describe("owner isolation", () => {
      it("never shows one owner's rows to another", async () => {
        await store.saveRevision(LOCAL_OWNER, PROJECT, { ...revision("score", "mine"), fileHash: "f" });
        await store.savePins(LOCAL_OWNER, PROJECT, [pin("score")]);
        await store.recordInvocation(LOCAL_OWNER, PROJECT, invocation("mine", at(1)));

        expect(await store.listDefinitions(OTHER, PROJECT)).toEqual([]);
        expect(await store.getDefinition(OTHER, PROJECT, "score")).toBeUndefined();
        expect(await store.getRevision(OTHER, PROJECT, "score", 1)).toBeUndefined();
        expect(await store.listRevisions(OTHER, PROJECT, "score")).toEqual([]);
        expect(await store.findRevisionByYaml(OTHER, PROJECT, "score", "mine")).toBeUndefined();
        expect(await store.getPin(OTHER, PROJECT, "session", "s1", "score")).toBeUndefined();
        expect(await store.listInvocations(OTHER, PROJECT, "score")).toEqual([]);
        await store.updateDefinitionState(OTHER, PROJECT, "score", { deleted: true }, at(2));

        expect(await store.saveRevision(OTHER, PROJECT, { ...revision("score", "theirs"), fileHash: "g" })).toBe(1);
        expect(await store.appendHistoricRevision(OTHER, PROJECT, revision("score", "mine"))).toBe(2);
        expect((await store.getDefinition(LOCAL_OWNER, PROJECT, "score"))?.deleted).toBe(false);
        expect((await store.getRevision(LOCAL_OWNER, PROJECT, "score", 1))?.yaml).toBe("mine");
        expect(await store.getRevision(LOCAL_OWNER, PROJECT, "score", 2)).toBeUndefined();
        expect(await store.listInvocations(LOCAL_OWNER, PROJECT, "score")).toHaveLength(1);
      });
    });
  });
}

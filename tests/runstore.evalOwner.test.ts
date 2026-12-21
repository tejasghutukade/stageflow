import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";
import { applyPendingMigrations, STORE_MIGRATIONS } from "../src/runstore/sqlite/migrations/index.js";
import { SqliteEvalStore } from "../src/runstore/sqlite/evalStore.js";

const OTHER = ownerScope("other");
const ROOT = "/projects/demo";

/** A store at schema 42 (0.73.32) holding one finished eval run with a tagged, labeled result. */
function storeAt42(): Database.Database {
  const db = new Database(":memory:");
  applyPendingMigrations(db, { migrations: STORE_MIGRATIONS.filter((m) => m.version <= 42) });
  const at = "2026-01-01T00:00:00.000Z";
  db.prepare(
    `INSERT INTO eval_runs
       (eval_run_id, project_root, eval_id, run_number, eval_path, eval_hash, target_kind, target_ref_json, target_version_hash,
        dataset_path, dataset_hash, config_json, config_fingerprint, config_components_json, status, repeats, pass_threshold,
        max_cost_usd, cases_total, results_total, engine_name, engine_version, stageflow_version, started_via, created_at)
     VALUES ('er_old', ?, 'triage', 1, 'e.yaml', 'h', 'stage', '{}', 'h', 'd', 'h', '{}', 'f', '{}', 'completed', 1, 0.8,
        1, 1, 1, 'fake', '1', '0.73.32', 'cli', ?)`,
  ).run(ROOT, at);
  db.prepare(`INSERT INTO eval_run_counters (project_root, eval_id, last_number) VALUES (?, 'triage', 1)`).run(ROOT);
  db.prepare(`INSERT INTO eval_cases (eval_run_id, case_id, position, case_json) VALUES ('er_old', 'a', 0, '{}')`).run();
  db.prepare(
    `INSERT INTO eval_results (eval_run_id, case_id, repeat_index, status, passed, has_grader_errors, stage_run_id, subject_ref)
     VALUES ('er_old', 'a', 0, 'completed', 0, 0, 'run_1', 'run_1')`,
  ).run();
  db.prepare(`INSERT INTO eval_result_tags (eval_run_id, case_id, repeat_index, tag, created_at) VALUES ('er_old', 'a', 0, 'Tone', ?)`).run(at);
  db.prepare(`INSERT INTO eval_failure_types (project_root, eval_id, name, created_at) VALUES (?, 'triage', 'Tone', ?)`).run(ROOT, at);
  db.prepare(
    `INSERT INTO eval_grader_versions (project_root, eval_id, grader_id, grader_hash, ordinal, first_seen_at) VALUES (?, 'triage', 'g1', 'x', 1, ?)`,
  ).run(ROOT, at);
  db.prepare(
    `INSERT INTO eval_grader_labels (eval_run_id, case_id, repeat_index, grader_id, label, created_at, updated_at)
     VALUES ('er_old', 'a', 0, 'g1', 'fail', ?, ?)`,
  ).run(at, at);
  return db;
}

const OTHER_ROOT = "/projects/second";

/** Adds a second project with the same eval id, and a row in every remaining eval table. */
function seedMore(db: Database.Database): void {
  const at = "2026-01-02T00:00:00.000Z";
  db.prepare(
    `INSERT INTO eval_runs
       (eval_run_id, project_root, eval_id, run_number, eval_path, eval_hash, target_kind, target_ref_json, target_version_hash,
        dataset_path, dataset_hash, config_json, config_fingerprint, config_components_json, status, repeats, pass_threshold,
        max_cost_usd, cases_total, results_total, engine_name, engine_version, stageflow_version, started_via, created_at)
     VALUES ('er_second', ?, 'triage', 4, 'e.yaml', 'h', 'stage', '{}', 'h', 'd', 'h', '{}', 'f', '{}', 'completed', 1, 0.8,
        1, 1, 1, 'fake', '1', '0.73.32', 'cli', ?)`,
  ).run(OTHER_ROOT, at);
  db.prepare(`INSERT INTO eval_run_counters (project_root, eval_id, last_number) VALUES (?, 'triage', 4)`).run(OTHER_ROOT);
  db.prepare(`INSERT INTO eval_failure_types (project_root, eval_id, name, created_at) VALUES (?, 'triage', 'tone', ?)`).run(OTHER_ROOT, at);
  db.prepare(`INSERT INTO eval_failure_types (project_root, eval_id, name, created_at) VALUES (?, 'triage', 'Length', ?)`).run(ROOT, at);
  db.prepare(
    `INSERT INTO eval_grader_versions (project_root, eval_id, grader_id, grader_hash, ordinal, first_seen_at) VALUES (?, 'triage', 'g1', 'y', 2, ?)`,
  ).run(ROOT, at);
  db.prepare(
    `INSERT INTO eval_grades (eval_run_id, case_id, repeat_index, grader_id, grader_type, status, passed)
     VALUES ('er_old', 'a', 0, 'g1', 'rubric', 'graded', 0)`,
  ).run();
  db.prepare(
    `INSERT INTO eval_result_reviews (eval_run_id, case_id, repeat_index, label, note, created_at, updated_at)
     VALUES ('er_old', 'a', 0, 'fail', 'too short', ?, ?)`,
  ).run(at, at);
  db.prepare(
    `INSERT INTO eval_calibrations (id, project_root, eval_id, grader_id, grader_hash, judge, prompt_version, split, stats_json, disagreements_json, created_at)
     VALUES ('cal_old', ?, 'triage', 'g1', 'x', 'j', 1, 'all', '{}', '[]', ?)`,
  ).run(ROOT, at);
  db.prepare(
    `INSERT INTO eval_result_suggestions (id, eval_run_id, case_id, repeat_index, source, bucket, failure_type, confidence,
       probabilities_json, grader_false_alarms_json, model, prompt_version, batch_id, created_at)
     VALUES ('sg_old', 'er_old', 'a', 0, 'jev', 'agent_wrong', 'Tone', 0.9, '{}', '[]', 'jev-1', 1, 'b1', ?)`,
  ).run(at);
}

const TABLES = [
  "eval_runs",
  "eval_run_counters",
  "eval_cases",
  "eval_results",
  "eval_grades",
  "eval_result_reviews",
  "eval_result_tags",
  "eval_failure_types",
  "eval_grader_versions",
  "eval_calibrations",
  "eval_grader_labels",
  "eval_result_suggestions",
] as const;

describe("migration 043 (eval owner)", () => {
  it("keeps every row of every eval table, all as the local owner", async () => {
    const db = storeAt42();
    seedMore(db);
    const before = Object.fromEntries(
      TABLES.map((t) => [t, (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n]),
    );
    applyPendingMigrations(db);
    for (const t of TABLES) {
      expect((db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n, t).toBe(before[t]);
      expect(db.prepare(`SELECT DISTINCT owner_scope FROM ${t}`).all(), t).toEqual([{ owner_scope: "local" }]);
    }
    const indexes = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'index'`).all() as Array<{ name: string }>).map(
      (r) => r.name,
    );
    expect(indexes).not.toContain("eval_runs_eval");
    expect(indexes).toContain("idx_eval_runs_owner");

    const store = new SqliteEvalStore(db);
    expect(await store.listFailureTypes(LOCAL_OWNER, ROOT, "triage")).toEqual(["Length", "Tone"]);
    expect(await store.listFailureTypes(LOCAL_OWNER, OTHER_ROOT, "triage")).toEqual(["tone"]);
    expect(
      await store.recordGraderVersions(LOCAL_OWNER, ROOT, "triage", [
        { graderId: "g1", graderHash: "y" },
      ]),
    ).toEqual({ g1: 2 });
    expect((await store.listEvalResults(LOCAL_OWNER, "er_old"))[0]?.grades.map((g) => g.graderId)).toEqual(["g1"]);
    expect((await store.getEvalReviews(LOCAL_OWNER, "er_old"))[0]).toMatchObject({ label: "fail", note: "too short", tags: ["Tone"] });
    expect((await store.listEvalCalibrations(LOCAL_OWNER, ROOT, "triage")).map((c) => c.id)).toEqual(["cal_old"]);
    expect((await store.listEvalSuggestions(LOCAL_OWNER, "er_old")).map((x) => x.id)).toEqual(["sg_old"]);
    expect((await store.listEvalOwners()).map((o) => o.id)).toEqual(["local"]);
    db.close();
  });

  it("gives every existing eval row the local owner and keeps numbering, versions and vocabulary", async () => {
    const db = storeAt42();
    applyPendingMigrations(db);
    expect(db.pragma("user_version", { simple: true })).toBe(48);
    for (const table of [
      "eval_runs",
      "eval_run_counters",
      "eval_cases",
      "eval_results",
      "eval_grades",
      "eval_result_reviews",
      "eval_result_tags",
      "eval_failure_types",
      "eval_grader_versions",
      "eval_calibrations",
      "eval_grader_labels",
      "eval_result_suggestions",
    ]) {
      const cols = (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
      expect(cols, table).toContain("owner_scope");
    }
    expect(db.pragma("foreign_key_check")).toEqual([]);

    const store = new SqliteEvalStore(db);
    expect((await store.getEvalRun(LOCAL_OWNER, "er_old"))?.runNumber).toBe(1);
    expect(await store.listEvalSubjectRefs(LOCAL_OWNER, "er_old", "stage")).toEqual(["run_1"]);
    expect((await store.getEvalReviews(LOCAL_OWNER, "er_old"))[0]?.tags).toEqual(["Tone"]);
    expect(await store.listFailureTypes(LOCAL_OWNER, ROOT, "triage")).toEqual(["Tone"]);
    expect(await store.listEvalGraderLabelsForEval(LOCAL_OWNER, ROOT, "triage", "g1")).toHaveLength(1);
    expect(await store.recordGraderVersions(LOCAL_OWNER, ROOT, "triage", [{ graderId: "g1", graderHash: "x" }])).toEqual({ g1: 1 });

    const next = await store.createEvalRun(LOCAL_OWNER, {
      projectRoot: ROOT,
      evalId: "triage",
      evalPath: "e.yaml",
      evalHash: "h",
      targetKind: "stage",
      targetRef: {},
      targetVersionHash: "h",
      datasetPath: "d",
      datasetHash: "h",
      config: {},
      configFingerprint: "f",
      configComponents: {},
      repeats: 1,
      passThreshold: 0.8,
      maxCostUsd: 1,
      casesTotal: 1,
      resultsTotal: 1,
      engineName: "fake",
      engineVersion: "1",
      stageflowVersion: "1",
      startedVia: "cli",
    });
    expect(next.runNumber).toBe(2);

    expect(await store.getEvalRun(OTHER, "er_old")).toBeNull();
    expect(await store.listFailureTypes(OTHER, ROOT, "triage")).toEqual([]);
    db.close();
  });
});

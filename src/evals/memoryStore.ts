import { randomBytes } from "node:crypto";
import { ownerScope, type OwnerScope } from "../owner/ownerScope.js";
import type { EvalTargetKind } from "./constants.js";
import { EvalStoreError } from "./storeError.js";
import type { EvalStorePort } from "./storePort.js";
import {
  assertNoteLength,
  decodeEvalRunCursor,
  encodeEvalRunCursor,
  evalRunNotFound,
  newEvalRunId,
  normalizeEvalTags,
} from "./storeRules.js";
import type {
  CreateEvalRunInput,
  EvalCalibrationInput,
  EvalCalibrationRow,
  EvalCaseInput,
  EvalCaseRow,
  EvalGradeInput,
  EvalGradeRow,
  EvalGraderLabelPatch,
  EvalGraderLabelRow,
  EvalGraderVersionInput,
  EvalResultInput,
  EvalResultRow,
  EvalResultWithGrades,
  EvalReviewPatch,
  EvalReviewRow,
  EvalRunPage,
  EvalRunProgress,
  EvalRunRow,
  FinishEvalRunInput,
  ListEvalRunsQuery,
} from "./storeTypes.js";
import { BUCKET_TAG_PREFIX, type SuggestionStatus } from "./triage/constants.js";
import type { SuggestionInput, SuggestionRow } from "./triage/types.js";

type ResultKey = string;
type Tag = { tag: string; createdAt: string; seq: number };
type Review = { label: EvalReviewRow["label"]; note: string | null; createdAt: string; updatedAt: string };

/** One eval run and every row that is deleted with it. */
type RunRecord = {
  owner: string;
  row: EvalRunRow;
  cases: EvalCaseRow[];
  results: Map<ResultKey, EvalResultRow>;
  grades: Map<ResultKey, EvalGradeRow[]>;
  reviews: Map<ResultKey, Review>;
  tags: Map<ResultKey, Tag[]>;
  labels: Map<string, EvalGraderLabelRow>;
  suggestions: Map<string, SuggestionRow>;
};

type FailureType = { name: string; createdAt: string; seq: number };

const resultKey = (caseId: string, repeatIndex: number): ResultKey => `${caseId}\u0000${repeatIndex}`;
const evalKey = (owner: OwnerScope, projectRoot: string, evalId: string): string =>
  `${owner.id}\u0000${projectRoot}\u0000${evalId}`;
const byteCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const clone = <T>(value: T): T => structuredClone(value);

export type MemoryEvalStoreOptions = {
  /** ISO timestamps for created, updated and first-seen times. Defaults to the wall clock. */
  now?: () => string;
};

/** In-memory `EvalStorePort` for tests and embedders. Mirrors `SqliteEvalStore` row for row. */
export class MemoryEvalStore implements EvalStorePort {
  private readonly now: () => string;
  private readonly runs = new Map<string, RunRecord>();
  private readonly counters = new Map<string, number>();
  private readonly graderVersions = new Map<string, Map<string, Map<string, number>>>();
  private readonly failureTypes = new Map<string, FailureType[]>();
  private readonly calibrations: Array<{ owner: string; row: EvalCalibrationRow; seq: number }> = [];
  private seq = 0;

  constructor(options: MemoryEvalStoreOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  private next(): number {
    this.seq += 1;
    return this.seq;
  }

  private find(owner: OwnerScope, evalRunId: string): RunRecord | undefined {
    const run = this.runs.get(evalRunId);
    return run !== undefined && run.owner === owner.id ? run : undefined;
  }

  private require(owner: OwnerScope, evalRunId: string): RunRecord {
    const run = this.find(owner, evalRunId);
    if (run === undefined) throw evalRunNotFound(evalRunId);
    return run;
  }

  async createEvalRun(owner: OwnerScope, input: CreateEvalRunInput): Promise<EvalRunRow> {
    const key = evalKey(owner, input.projectRoot, input.evalId);
    const runNumber = (this.counters.get(key) ?? 0) + 1;
    this.counters.set(key, runNumber);
    const row: EvalRunRow = {
      evalRunId: newEvalRunId(),
      projectRoot: input.projectRoot,
      evalId: input.evalId,
      runNumber,
      evalPath: input.evalPath,
      evalHash: input.evalHash,
      targetKind: input.targetKind,
      targetRef: clone(input.targetRef),
      targetVersionHash: input.targetVersionHash,
      datasetPath: input.datasetPath,
      datasetHash: input.datasetHash,
      config: clone(input.config),
      configFingerprint: input.configFingerprint,
      configComponents: clone(input.configComponents),
      status: input.status ?? "queued",
      statusReason: null,
      passed: null,
      repeats: input.repeats,
      passThreshold: input.passThreshold,
      maxCostUsd: input.maxCostUsd,
      casesTotal: input.casesTotal,
      resultsTotal: input.resultsTotal,
      resultsDone: 0,
      costUsd: 0,
      engineName: input.engineName,
      engineVersion: input.engineVersion,
      stageflowVersion: input.stageflowVersion,
      label: input.label ?? null,
      startedVia: input.startedVia,
      callerId: input.callerId ?? null,
      summary: null,
      createdAt: this.now(),
      startedAt: null,
      finishedAt: null,
    };
    this.runs.set(row.evalRunId, {
      owner: owner.id,
      row,
      cases: [],
      results: new Map(),
      grades: new Map(),
      reviews: new Map(),
      tags: new Map(),
      labels: new Map(),
      suggestions: new Map(),
    });
    return clone(row);
  }

  async insertEvalCases(owner: OwnerScope, evalRunId: string, cases: EvalCaseInput[]): Promise<void> {
    const run = this.require(owner, evalRunId);
    const ids = new Set(run.cases.map((c) => c.caseId));
    for (const c of cases) {
      if (ids.has(c.caseId)) throw new Error(`Eval case already stored: ${evalRunId}/${c.caseId}`);
      ids.add(c.caseId);
    }
    for (const c of cases) {
      run.cases.push({ evalRunId, caseId: c.caseId, position: c.position, case: clone(c.case) });
    }
  }

  async upsertEvalResult(owner: OwnerScope, input: EvalResultInput): Promise<void> {
    const run = this.require(owner, input.evalRunId);
    if (!run.cases.some((c) => c.caseId === input.caseId)) {
      throw new Error(`Eval case not stored: ${input.evalRunId}/${input.caseId}`);
    }
    const grades = input.grades ?? [];
    const graderIds = new Set<string>();
    for (const grade of grades) {
      if (graderIds.has(grade.graderId)) throw new Error(`Duplicate grade for grader ${grade.graderId}`);
      graderIds.add(grade.graderId);
    }
    const key = resultKey(input.caseId, input.repeatIndex);
    run.results.set(key, {
      evalRunId: input.evalRunId,
      caseId: input.caseId,
      repeatIndex: input.repeatIndex,
      status: input.status,
      errorCode: input.errorCode ?? null,
      errorMessage: input.errorMessage ?? null,
      stageRunId: input.stageRunId ?? null,
      subjectRef: input.subjectRef ?? input.stageRunId ?? null,
      turns: input.turns ?? null,
      toolCallCount: input.toolCallCount ?? null,
      output: input.output == null ? null : clone(input.output),
      latencyMs: input.latencyMs ?? null,
      costUsd: input.costUsd ?? null,
      tokensIn: input.tokensIn ?? null,
      tokensOut: input.tokensOut ?? null,
      score: input.score ?? null,
      passed: input.passed === true,
      hasGraderErrors: input.hasGraderErrors === true,
      budgetWarnings: input.budgetWarnings == null ? null : clone(input.budgetWarnings),
      startedAt: input.startedAt ?? null,
      finishedAt: input.finishedAt ?? null,
    });
    run.grades.set(
      key,
      grades.map((grade) => gradeRow(input.evalRunId, input.caseId, input.repeatIndex, grade)),
    );
  }

  async updateEvalRunProgress(owner: OwnerScope, evalRunId: string, progress: EvalRunProgress): Promise<void> {
    const { row } = this.require(owner, evalRunId);
    if (progress.resultsDone !== undefined) row.resultsDone = progress.resultsDone;
    if (progress.costUsd !== undefined) row.costUsd = progress.costUsd;
    if (progress.status !== undefined) row.status = progress.status;
    if (progress.statusReason !== undefined) row.statusReason = progress.statusReason;
    if (progress.startedAt !== undefined) row.startedAt = progress.startedAt;
  }

  async finishEvalRun(owner: OwnerScope, evalRunId: string, input: FinishEvalRunInput): Promise<void> {
    const { row } = this.require(owner, evalRunId);
    row.status = input.status;
    row.statusReason = input.statusReason ?? null;
    row.passed = input.passed;
    row.summary = clone(input.summary);
    row.finishedAt = input.finishedAt;
  }

  async getEvalRun(owner: OwnerScope, evalRunId: string): Promise<EvalRunRow | null> {
    const run = this.find(owner, evalRunId);
    return run ? clone(run.row) : null;
  }

  async getEvalRunByNumber(
    owner: OwnerScope,
    projectRoot: string,
    evalId: string,
    runNumber: number,
  ): Promise<EvalRunRow | null> {
    for (const run of this.runs.values()) {
      const { row } = run;
      if (run.owner === owner.id && row.projectRoot === projectRoot && row.evalId === evalId && row.runNumber === runNumber) {
        return clone(row);
      }
    }
    return null;
  }

  async listEvalRuns(owner: OwnerScope, query: ListEvalRunsQuery): Promise<EvalRunPage> {
    const cursor = query.cursor !== undefined ? decodeEvalRunCursor(query.cursor) : undefined;
    const matches = [...this.runs.values()]
      .filter((run) => {
        const { row } = run;
        if (run.owner !== owner.id) return false;
        if (query.projectRoot !== undefined && row.projectRoot !== query.projectRoot) return false;
        if (query.evalId !== undefined && row.evalId !== query.evalId) return false;
        if (query.status !== undefined && row.status !== query.status) return false;
        const results = [...run.results.values()];
        if (query.stageRunId !== undefined && !results.some((r) => r.stageRunId === query.stageRunId)) return false;
        if (query.subjectRef !== undefined && !results.some((r) => r.subjectRef === query.subjectRef)) return false;
        if (cursor !== undefined) {
          const [createdAt, id] = cursor;
          if (!(row.createdAt < createdAt || (row.createdAt === createdAt && row.evalRunId < id))) return false;
        }
        return true;
      })
      .map((run) => run.row)
      .sort((a, b) => byteCompare(b.createdAt, a.createdAt) || byteCompare(b.evalRunId, a.evalRunId));
    const page = matches.slice(0, query.limit).map(clone);
    const last = page[page.length - 1];
    return {
      items: page,
      nextCursor: matches.length > query.limit && last ? encodeEvalRunCursor(last.createdAt, last.evalRunId) : null,
    };
  }

  async listEvalResults(owner: OwnerScope, evalRunId: string): Promise<EvalResultWithGrades[]> {
    const run = this.find(owner, evalRunId);
    if (run === undefined) return [];
    const position = new Map(run.cases.map((c) => [c.caseId, c.position]));
    return [...run.results.values()]
      .filter((r) => position.has(r.caseId))
      .sort((a, b) => position.get(a.caseId)! - position.get(b.caseId)! || a.repeatIndex - b.repeatIndex)
      .map((r) => withGrades(run, r));
  }

  async getEvalResultsForCase(owner: OwnerScope, evalRunId: string, caseId: string): Promise<EvalResultWithGrades[]> {
    const run = this.find(owner, evalRunId);
    if (run === undefined) return [];
    return [...run.results.values()]
      .filter((r) => r.caseId === caseId)
      .sort((a, b) => a.repeatIndex - b.repeatIndex)
      .map((r) => withGrades(run, r));
  }

  async getEvalCases(owner: OwnerScope, evalRunId: string): Promise<EvalCaseRow[]> {
    const run = this.find(owner, evalRunId);
    if (run === undefined) return [];
    return [...run.cases].sort((a, b) => a.position - b.position).map(clone);
  }

  async putEvalReview(
    owner: OwnerScope,
    evalRunId: string,
    caseId: string,
    repeatIndex: number,
    patch: EvalReviewPatch,
  ): Promise<EvalReviewRow> {
    assertNoteLength("Review", patch.note);
    const tags = patch.tags === undefined ? undefined : normalizeEvalTags(patch.tags);
    const run = this.find(owner, evalRunId);
    const key = resultKey(caseId, repeatIndex);
    const result = run?.results.get(key);
    if (run === undefined || result === undefined) {
      throw new EvalStoreError("EVAL_RUN_NOT_FOUND", `Eval result not found: ${evalRunId}/${caseId}/${repeatIndex}`);
    }
    if (tags !== undefined && tags.length > 0 && result.passed) {
      throw new EvalStoreError("EVAL_TAGS_ON_PASSED_RESULT", "Failure types apply only to results marked failed");
    }
    const at = this.now();
    const existing = run.reviews.get(key);
    if (patch.note !== undefined && patch.label === undefined && existing === undefined && patch.note !== null) {
      throw new Error("A review note needs a pass or fail label");
    }
    if (patch.label !== undefined) {
      run.reviews.set(key, {
        label: patch.label,
        note: patch.note === undefined ? (existing?.note ?? null) : patch.note,
        createdAt: existing?.createdAt ?? at,
        updatedAt: at,
      });
    } else if (patch.note !== undefined && existing !== undefined) {
      existing.note = patch.note;
      existing.updatedAt = at;
    }
    if (tags !== undefined) {
      const keep = new Set(tags.map((t) => t.toLowerCase()));
      const current = (run.tags.get(key) ?? []).filter((t) => keep.has(t.tag.toLowerCase()));
      const have = new Set(current.map((t) => t.tag.toLowerCase()));
      for (const tag of tags) {
        this.noteFailureType(owner, run.row.projectRoot, run.row.evalId, tag, at);
        if (!have.has(tag.toLowerCase())) current.push({ tag, createdAt: at, seq: this.next() });
      }
      run.tags.set(key, current);
    }
    return (
      reviewsOf(run).find((r) => r.caseId === caseId && r.repeatIndex === repeatIndex) ?? {
        evalRunId,
        caseId,
        repeatIndex,
        label: null,
        note: null,
        tags: [],
        createdAt: null,
        updatedAt: null,
      }
    );
  }

  private noteFailureType(owner: OwnerScope, projectRoot: string, evalId: string, name: string, at: string): void {
    const key = evalKey(owner, projectRoot, evalId);
    const list = this.failureTypes.get(key) ?? [];
    if (!list.some((t) => t.name.toLowerCase() === name.toLowerCase())) {
      list.push({ name, createdAt: at, seq: this.next() });
    }
    this.failureTypes.set(key, list);
  }

  async getEvalReviews(owner: OwnerScope, evalRunId: string): Promise<EvalReviewRow[]> {
    const run = this.find(owner, evalRunId);
    return run === undefined ? [] : reviewsOf(run);
  }

  async putEvalGraderLabel(
    owner: OwnerScope,
    evalRunId: string,
    caseId: string,
    repeatIndex: number,
    graderId: string,
    patch: EvalGraderLabelPatch,
  ): Promise<EvalGraderLabelRow | null> {
    assertNoteLength("Label", patch.note);
    const run = this.find(owner, evalRunId);
    if (run === undefined || !run.results.has(resultKey(caseId, repeatIndex))) {
      throw new EvalStoreError("EVAL_RUN_NOT_FOUND", `No result for ${caseId}#${repeatIndex} in ${evalRunId}`);
    }
    const key = `${resultKey(caseId, repeatIndex)}\u0000${graderId}`;
    if (patch.label === null) {
      run.labels.delete(key);
      return null;
    }
    const at = this.now();
    const existing = run.labels.get(key);
    const row: EvalGraderLabelRow = {
      evalRunId,
      caseId,
      repeatIndex,
      graderId,
      label: patch.label,
      note: patch.note === undefined ? (existing?.note ?? null) : patch.note,
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
    };
    run.labels.set(key, row);
    return { ...row };
  }

  async listEvalGraderLabels(owner: OwnerScope, evalRunId: string): Promise<EvalGraderLabelRow[]> {
    const run = this.find(owner, evalRunId);
    if (run === undefined) return [];
    return [...run.labels.values()]
      .sort(
        (a, b) =>
          byteCompare(a.caseId, b.caseId) || a.repeatIndex - b.repeatIndex || byteCompare(a.graderId, b.graderId),
      )
      .map((row) => ({ ...row }));
  }

  async listGradedResultKeys(
    owner: OwnerScope,
    evalRunId: string,
    graderId: string,
  ): Promise<Array<{ caseId: string; repeatIndex: number }>> {
    const run = this.find(owner, evalRunId);
    if (run === undefined) return [];
    const keys: Array<{ caseId: string; repeatIndex: number }> = [];
    for (const grades of run.grades.values()) {
      const graded = grades.find((g) => g.graderId === graderId && g.status === "graded");
      if (graded) keys.push({ caseId: graded.caseId, repeatIndex: graded.repeatIndex });
    }
    return keys.sort((a, b) => byteCompare(a.caseId, b.caseId) || a.repeatIndex - b.repeatIndex);
  }

  async listEvalGraderLabelsForEval(
    owner: OwnerScope,
    projectRoot: string,
    evalId: string,
    graderId: string,
  ): Promise<EvalGraderLabelRow[]> {
    const rows: EvalGraderLabelRow[] = [];
    for (const run of this.runs.values()) {
      if (run.owner !== owner.id || run.row.projectRoot !== projectRoot || run.row.evalId !== evalId) continue;
      for (const label of run.labels.values()) if (label.graderId === graderId) rows.push({ ...label });
    }
    return rows.sort(
      (a, b) =>
        byteCompare(b.updatedAt, a.updatedAt) ||
        byteCompare(a.evalRunId, b.evalRunId) ||
        byteCompare(a.caseId, b.caseId) ||
        a.repeatIndex - b.repeatIndex,
    );
  }

  async insertEvalCalibration(owner: OwnerScope, input: EvalCalibrationInput): Promise<EvalCalibrationRow> {
    const row: EvalCalibrationRow = { ...clone(input), id: `cal_${randomBytes(6).toString("hex")}`, createdAt: this.now() };
    this.calibrations.push({ owner: owner.id, row, seq: this.next() });
    return clone(row);
  }

  async listEvalCalibrations(
    owner: OwnerScope,
    projectRoot: string,
    evalId: string,
    graderId?: string,
    includeCandidates = false,
    limit = 20,
  ): Promise<EvalCalibrationRow[]> {
    return this.calibrations
      .filter(
        ({ owner: o, row }) =>
          o === owner.id &&
          row.projectRoot === projectRoot &&
          row.evalId === evalId &&
          (graderId === undefined || row.graderId === graderId) &&
          (!row.candidate || includeCandidates),
      )
      .sort((a, b) => byteCompare(b.row.createdAt, a.row.createdAt) || b.seq - a.seq)
      .slice(0, limit)
      .map(({ row }) => clone(row));
  }

  async listFailureTypes(owner: OwnerScope, projectRoot: string, evalId: string): Promise<string[]> {
    const types = this.failureTypes.get(evalKey(owner, projectRoot, evalId)) ?? [];
    const lastUsed = new Map<string, string>();
    for (const run of this.runs.values()) {
      if (run.owner !== owner.id || run.row.projectRoot !== projectRoot || run.row.evalId !== evalId) continue;
      for (const tags of run.tags.values()) {
        for (const t of tags) {
          const key = t.tag.toLowerCase();
          const seen = lastUsed.get(key);
          if (seen === undefined || t.createdAt > seen) lastUsed.set(key, t.createdAt);
        }
      }
    }
    const at = (t: FailureType): string => lastUsed.get(t.name.toLowerCase()) ?? t.createdAt;
    return [...types].sort((a, b) => byteCompare(at(b), at(a)) || b.seq - a.seq).map((t) => t.name);
  }

  async recordGraderVersions(
    owner: OwnerScope,
    projectRoot: string,
    evalId: string,
    graders: EvalGraderVersionInput[],
  ): Promise<Record<string, number>> {
    const key = evalKey(owner, projectRoot, evalId);
    const byGrader = this.graderVersions.get(key) ?? new Map<string, Map<string, number>>();
    this.graderVersions.set(key, byGrader);
    const out: Record<string, number> = {};
    for (const { graderId, graderHash } of graders) {
      const hashes = byGrader.get(graderId) ?? new Map<string, number>();
      byGrader.set(graderId, hashes);
      let ordinal = hashes.get(graderHash);
      if (ordinal === undefined) {
        ordinal = Math.max(0, ...hashes.values()) + 1;
        hashes.set(graderHash, ordinal);
      }
      out[graderId] = ordinal;
    }
    return out;
  }

  async deleteEvalRun(owner: OwnerScope, evalRunId: string): Promise<string[]> {
    const run = this.require(owner, evalRunId);
    const stageRunIds = new Set<string>();
    for (const r of run.results.values()) if (r.stageRunId !== null) stageRunIds.add(r.stageRunId);
    this.runs.delete(evalRunId);
    return [...stageRunIds].sort(byteCompare);
  }

  async listEvalSubjectRefs(owner: OwnerScope, evalRunId: string, targetKind: EvalTargetKind): Promise<string[]> {
    const run = this.find(owner, evalRunId);
    if (run === undefined || run.row.targetKind !== targetKind) return [];
    const refs = new Set<string>();
    for (const r of run.results.values()) if (r.subjectRef !== null) refs.add(r.subjectRef);
    return [...refs].sort(byteCompare);
  }

  async upsertEvalSuggestions(owner: OwnerScope, evalRunId: string, inputs: SuggestionInput[]): Promise<SuggestionRow[]> {
    const run = this.require(owner, evalRunId);
    for (const input of inputs) {
      if (!run.results.has(resultKey(input.caseId, input.repeatIndex))) {
        throw new Error(`Eval result not stored: ${evalRunId}/${input.caseId}/${input.repeatIndex}`);
      }
    }
    const at = this.now();
    const written: SuggestionRow[] = [];
    for (const input of inputs) {
      const key = `${resultKey(input.caseId, input.repeatIndex)}\u0000${input.source}`;
      const existing = run.suggestions.get(key);
      if (existing !== undefined && existing.status !== "pending") continue;
      const row: SuggestionRow = {
        ...clone(input),
        id: existing?.id ?? `sg_${randomBytes(8).toString("hex")}`,
        evalRunId,
        status: "pending",
        createdAt: at,
      };
      run.suggestions.set(key, row);
      written.push(clone(row));
    }
    return written;
  }

  async listEvalSuggestions(owner: OwnerScope, evalRunId: string, status?: SuggestionStatus): Promise<SuggestionRow[]> {
    const run = this.find(owner, evalRunId);
    if (run === undefined) return [];
    return [...run.suggestions.values()]
      .filter((s) => status === undefined || s.status === status)
      .sort(
        (a, b) => byteCompare(a.caseId, b.caseId) || a.repeatIndex - b.repeatIndex || byteCompare(a.source, b.source),
      )
      .map(clone);
  }

  async dismissEvalSuggestions(owner: OwnerScope, evalRunId: string, ids: string[]): Promise<number> {
    const run = this.find(owner, evalRunId);
    if (run === undefined) return 0;
    let changed = 0;
    for (const id of ids) {
      const found = [...run.suggestions.values()].find((s) => s.id === id && s.status === "pending");
      if (found === undefined) continue;
      found.status = "dismissed";
      changed += 1;
    }
    return changed;
  }

  async acceptEvalSuggestions(
    owner: OwnerScope,
    evalRunId: string,
    ids: string[],
  ): Promise<{ accepted: number; tagged: number }> {
    const run = this.find(owner, evalRunId);
    if (run === undefined) return { accepted: 0, tagged: 0 };
    // One write, as in SQLite: a tag that cannot be stored fails the call before anything changes.
    for (const s of run.suggestions.values()) {
      if (ids.includes(s.id) && s.status === "pending" && s.failureType !== null) normalizeEvalTags([s.failureType]);
    }
    let accepted = 0;
    let tagged = 0;
    for (const id of ids) {
      const suggestion = [...run.suggestions.values()].find((s) => s.id === id && s.status === "pending");
      if (suggestion === undefined) continue;
      const add = [
        ...(suggestion.failureType !== null ? [suggestion.failureType] : []),
        `${BUCKET_TAG_PREFIX}${suggestion.bucket}`,
      ];
      const have =
        reviewsOf(run).find((r) => r.caseId === suggestion.caseId && r.repeatIndex === suggestion.repeatIndex)?.tags ?? [];
      const haveKeys = new Set(have.map((t) => t.toLowerCase()));
      const fresh = add.filter((t) => !haveKeys.has(t.toLowerCase()));
      if (fresh.length > 0) {
        try {
          await this.putEvalReview(owner, evalRunId, suggestion.caseId, suggestion.repeatIndex, { tags: [...have, ...fresh] });
          tagged += 1;
        } catch (err) {
          if (err instanceof EvalStoreError && err.code === "EVAL_TAGS_ON_PASSED_RESULT") continue;
          throw err;
        }
      }
      suggestion.status = "accepted";
      accepted += 1;
    }
    return { accepted, tagged };
  }

  async listEvalOwners(): Promise<OwnerScope[]> {
    return [...new Set([...this.runs.values()].map((run) => run.owner))].sort(byteCompare).map(ownerScope);
  }
}

function gradeRow(evalRunId: string, caseId: string, repeatIndex: number, grade: EvalGradeInput): EvalGradeRow {
  return {
    evalRunId,
    caseId,
    repeatIndex,
    graderId: grade.graderId,
    graderType: grade.graderType,
    status: grade.status,
    passed: grade.passed ?? null,
    score: grade.score ?? null,
    rawValue: grade.rawValue ?? null,
    reason: grade.reason ?? null,
    details: grade.details == null ? null : clone(grade.details),
    errorCode: grade.errorCode ?? null,
    judgeModel: grade.judgeModel ?? null,
    judgeCostUsd: grade.judgeCostUsd ?? null,
    judgeTokensIn: grade.judgeTokensIn ?? null,
    judgeTokensOut: grade.judgeTokensOut ?? null,
  };
}

function withGrades(run: RunRecord, result: EvalResultRow): EvalResultWithGrades {
  return {
    ...clone(result),
    grades: (run.grades.get(resultKey(result.caseId, result.repeatIndex)) ?? []).map(clone),
  };
}

function reviewsOf(run: RunRecord): EvalReviewRow[] {
  const rows = new Map<ResultKey, EvalReviewRow>();
  const rowFor = (key: ResultKey): EvalReviewRow => {
    let row = rows.get(key);
    if (row === undefined) {
      const [caseId, repeat] = key.split("\u0000");
      row = {
        evalRunId: run.row.evalRunId,
        caseId: caseId!,
        repeatIndex: Number(repeat),
        label: null,
        note: null,
        tags: [],
        createdAt: null,
        updatedAt: null,
      };
      rows.set(key, row);
    }
    return row;
  };
  for (const [key, review] of run.reviews) {
    Object.assign(rowFor(key), {
      label: review.label,
      note: review.note,
      createdAt: review.createdAt,
      updatedAt: review.updatedAt,
    });
  }
  const tags = [...run.tags.entries()]
    .flatMap(([key, list]) => list.map((t) => ({ key, ...t })))
    .sort((a, b) => byteCompare(a.createdAt, b.createdAt) || a.seq - b.seq);
  for (const t of tags) rowFor(t.key).tags.push(t.tag);
  return [...rows.values()]
    .filter((r) => r.label !== null || r.tags.length > 0 || r.createdAt !== null)
    .sort((a, b) => a.caseId.localeCompare(b.caseId) || a.repeatIndex - b.repeatIndex);
}

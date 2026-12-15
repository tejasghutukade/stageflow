import type Database from "better-sqlite3";
import type { FunctionDefinition, FunctionIssue } from "../../config/loadFunction.js";
import {
  boundInvocationLimit,
  type FunctionInvocationKind,
  type FunctionInvocationStatus,
  type FunctionInvocationView,
} from "../../functions/history.js";
import type {
  FunctionDefinitionPatch,
  FunctionDefinitionRow,
  FunctionInvocationPrune,
  FunctionPin,
  FunctionPinScope,
  FunctionRevision,
  FunctionRevisionInput,
  FunctionRevisionMeta,
  FunctionRevisionSource,
  FunctionStorePort,
} from "../../functions/storePort.js";
import type { OwnerScope } from "../../owner/ownerScope.js";

type Row = Record<string, unknown>;

const str = (value: unknown): string => value as string;
const strOrNull = (value: unknown): string | null => (value === null || value === undefined ? null : String(value));
const numOrNull = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

function toDefinitionRow(row: Row): FunctionDefinitionRow {
  return {
    functionId: str(row.function_id),
    currentRevision: Number(row.current_revision),
    deleted: row.deleted === 1,
    fileHash: strOrNull(row.file_hash),
    issues: row.issues_json ? (JSON.parse(str(row.issues_json)) as FunctionIssue[]) : [],
    createdAt: str(row.created_at),
    updatedAt: str(row.updated_at),
  };
}

function toRevision(row: Row): FunctionRevision {
  return {
    functionId: str(row.function_id),
    revision: Number(row.revision),
    definition: JSON.parse(str(row.definition_json)) as FunctionDefinition,
    yaml: str(row.yaml_text),
    sourceHash: str(row.source_hash),
    contractVersion: Number(row.contract_version),
    source: str(row.source) as FunctionRevisionSource,
    author: strOrNull(row.author),
    summary: strOrNull(row.summary),
    createdAt: str(row.created_at),
  };
}

function toInvocation(row: Row): FunctionInvocationView {
  return {
    id: String(row.id),
    functionId: String(row.function_id),
    revision: numOrNull(row.revision),
    sourceHash: String(row.source_hash),
    kind: String(row.kind) as FunctionInvocationKind,
    status: String(row.status) as FunctionInvocationStatus,
    durationMs: Number(row.duration_ms),
    code: strOrNull(row.code),
    attachmentId: strOrNull(row.attachment_id),
    runId: strOrNull(row.run_id),
    stageId: strOrNull(row.stage_id),
    attempt: numOrNull(row.attempt),
    sessionId: strOrNull(row.session_id),
    createdAt: String(row.created_at),
  };
}

const INSERT_REVISION = `INSERT INTO function_revisions
  (owner_scope, project_key, function_id, revision, definition_json, yaml_text, source_hash, contract_version, source, author, summary, created_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;

/** `FunctionStorePort` over `state.db`. `ready` resolves once the store may be read (the one-shot disk import). */
export class SqliteFunctionStore implements FunctionStorePort {
  constructor(
    private readonly db: Database.Database,
    private readonly ready: () => Promise<void> = () => Promise.resolve(),
  ) {}

  async listDefinitions(owner: OwnerScope, projectKey: string): Promise<FunctionDefinitionRow[]> {
    await this.ready();
    return (
      this.db
        .prepare(`SELECT * FROM function_definitions WHERE owner_scope = ? AND project_key = ? ORDER BY function_id`)
        .all(owner.id, projectKey) as Row[]
    ).map(toDefinitionRow);
  }

  async getDefinition(owner: OwnerScope, projectKey: string, functionId: string): Promise<FunctionDefinitionRow | undefined> {
    await this.ready();
    return this.definition(owner, projectKey, functionId);
  }

  private definition(owner: OwnerScope, projectKey: string, functionId: string): FunctionDefinitionRow | undefined {
    const row = this.db
      .prepare(`SELECT * FROM function_definitions WHERE owner_scope = ? AND project_key = ? AND function_id = ?`)
      .get(owner.id, projectKey, functionId) as Row | undefined;
    return row ? toDefinitionRow(row) : undefined;
  }

  async updateDefinitionState(
    owner: OwnerScope,
    projectKey: string,
    functionId: string,
    patch: FunctionDefinitionPatch,
    now: string,
  ): Promise<void> {
    await this.ready();
    const current = this.definition(owner, projectKey, functionId);
    if (!current) return;
    this.db
      .prepare(
        `UPDATE function_definitions
           SET deleted = ?, file_hash = ?, issues_json = ?, updated_at = ?
         WHERE owner_scope = ? AND project_key = ? AND function_id = ?`,
      )
      .run(
        (patch.deleted ?? current.deleted) ? 1 : 0,
        patch.fileHash === undefined ? current.fileHash : patch.fileHash,
        JSON.stringify(patch.issues ?? current.issues),
        now,
        owner.id,
        projectKey,
        functionId,
      );
  }

  async recordInvalid(
    owner: OwnerScope,
    projectKey: string,
    functionId: string,
    fileHash: string,
    issues: FunctionIssue[],
    now: string,
  ): Promise<void> {
    await this.ready();
    this.db
      .prepare(
        `INSERT INTO function_definitions
           (owner_scope, project_key, function_id, current_revision, deleted, file_hash, issues_json, created_at, updated_at)
         VALUES (?, ?, ?, 0, 0, ?, ?, ?, ?)
         ON CONFLICT (owner_scope, project_key, function_id) DO UPDATE
           SET file_hash = excluded.file_hash, issues_json = excluded.issues_json, deleted = 0, updated_at = excluded.updated_at`,
      )
      .run(owner.id, projectKey, functionId, fileHash, JSON.stringify(issues), now, now);
  }

  async saveRevision(
    owner: OwnerScope,
    projectKey: string,
    input: FunctionRevisionInput & { fileHash: string },
  ): Promise<number> {
    await this.ready();
    const functionId = input.definition.id;
    const write = this.db.transaction((): number => {
      const existing = this.definition(owner, projectKey, functionId);
      const revision = this.latestRevision(owner, projectKey, functionId) + 1;
      this.insertRevision(owner, projectKey, revision, input);
      if (existing) {
        this.db
          .prepare(
            `UPDATE function_definitions
               SET current_revision = ?, deleted = 0, file_hash = ?, issues_json = '[]', updated_at = ?
             WHERE owner_scope = ? AND project_key = ? AND function_id = ?`,
          )
          .run(revision, input.fileHash, input.now, owner.id, projectKey, functionId);
      } else {
        this.db
          .prepare(
            `INSERT INTO function_definitions
               (owner_scope, project_key, function_id, current_revision, deleted, file_hash, issues_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, 0, ?, '[]', ?, ?)`,
          )
          .run(owner.id, projectKey, functionId, revision, input.fileHash, input.now, input.now);
      }
      return revision;
    });
    return write.immediate();
  }

  async appendHistoricRevision(owner: OwnerScope, projectKey: string, input: FunctionRevisionInput): Promise<number> {
    await this.ready();
    const write = this.db.transaction((): number => {
      const same = this.revisionByYaml(owner, projectKey, input.definition.id, input.yaml);
      if (same) return same.revision;
      const revision = this.latestRevision(owner, projectKey, input.definition.id) + 1;
      this.insertRevision(owner, projectKey, revision, { ...input, author: null });
      return revision;
    });
    return write.immediate();
  }

  private latestRevision(owner: OwnerScope, projectKey: string, functionId: string): number {
    const row = this.db
      .prepare(
        `SELECT MAX(revision) AS latest FROM function_revisions WHERE owner_scope = ? AND project_key = ? AND function_id = ?`,
      )
      .get(owner.id, projectKey, functionId) as { latest: number | null };
    return row.latest ?? 0;
  }

  private insertRevision(owner: OwnerScope, projectKey: string, revision: number, input: FunctionRevisionInput): void {
    this.db
      .prepare(INSERT_REVISION)
      .run(
        owner.id,
        projectKey,
        input.definition.id,
        revision,
        JSON.stringify(input.definition),
        input.yaml,
        input.sourceHash,
        input.contractVersion,
        input.source,
        input.author ?? null,
        input.summary ?? null,
        input.now,
      );
  }

  async findRevisionByYaml(
    owner: OwnerScope,
    projectKey: string,
    functionId: string,
    yaml: string,
  ): Promise<FunctionRevision | undefined> {
    await this.ready();
    return this.revisionByYaml(owner, projectKey, functionId, yaml);
  }

  private revisionByYaml(owner: OwnerScope, projectKey: string, functionId: string, yaml: string): FunctionRevision | undefined {
    const row = this.db
      .prepare(
        `SELECT * FROM function_revisions
           WHERE owner_scope = ? AND project_key = ? AND function_id = ? AND yaml_text = ? ORDER BY revision DESC LIMIT 1`,
      )
      .get(owner.id, projectKey, functionId, yaml) as Row | undefined;
    return row ? toRevision(row) : undefined;
  }

  async getRevision(
    owner: OwnerScope,
    projectKey: string,
    functionId: string,
    revision: number,
  ): Promise<FunctionRevision | undefined> {
    await this.ready();
    const row = this.db
      .prepare(`SELECT * FROM function_revisions WHERE owner_scope = ? AND project_key = ? AND function_id = ? AND revision = ?`)
      .get(owner.id, projectKey, functionId, revision) as Row | undefined;
    return row ? toRevision(row) : undefined;
  }

  async listRevisions(owner: OwnerScope, projectKey: string, functionId: string): Promise<FunctionRevisionMeta[]> {
    await this.ready();
    return (
      this.db
        .prepare(
          `SELECT function_id, revision, source, author, summary, source_hash, contract_version, created_at
             FROM function_revisions WHERE owner_scope = ? AND project_key = ? AND function_id = ? ORDER BY revision`,
        )
        .all(owner.id, projectKey, functionId) as Row[]
    ).map((row) => ({
      functionId: str(row.function_id),
      revision: Number(row.revision),
      source: str(row.source) as FunctionRevisionSource,
      author: strOrNull(row.author),
      summary: strOrNull(row.summary),
      sourceHash: str(row.source_hash),
      contractVersion: Number(row.contract_version),
      createdAt: str(row.created_at),
    }));
  }

  async savePins(owner: OwnerScope, projectKey: string, pins: readonly FunctionPin[]): Promise<void> {
    await this.ready();
    if (pins.length === 0) return;
    const upsert = this.db.prepare(
      `INSERT INTO function_pins
         (owner_scope, project_key, scope, scope_id, function_id, revision, source_hash, contract_version, pinned_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (owner_scope, project_key, scope, scope_id, function_id) DO UPDATE
         SET revision = excluded.revision, source_hash = excluded.source_hash,
             contract_version = excluded.contract_version, pinned_at = excluded.pinned_at`,
    );
    this.db.transaction(() => {
      for (const pin of pins) {
        upsert.run(
          owner.id,
          projectKey,
          pin.scope,
          pin.scopeId,
          pin.functionId,
          pin.revision,
          pin.sourceHash,
          pin.contractVersion,
          pin.pinnedAt,
        );
      }
    })();
  }

  async getPin(
    owner: OwnerScope,
    projectKey: string,
    scope: FunctionPinScope,
    scopeId: string,
    functionId: string,
  ): Promise<FunctionPin | undefined> {
    await this.ready();
    const row = this.db
      .prepare(
        `SELECT * FROM function_pins
           WHERE owner_scope = ? AND project_key = ? AND scope = ? AND scope_id = ? AND function_id = ?`,
      )
      .get(owner.id, projectKey, scope, scopeId, functionId) as Row | undefined;
    if (!row) return undefined;
    return {
      scope,
      scopeId: str(row.scope_id),
      functionId: str(row.function_id),
      revision: Number(row.revision),
      sourceHash: str(row.source_hash),
      contractVersion: Number(row.contract_version),
      pinnedAt: str(row.pinned_at),
    };
  }

  async recordInvocation(owner: OwnerScope, projectKey: string, row: FunctionInvocationView): Promise<void> {
    await this.ready();
    this.db
      .prepare(
        `INSERT INTO function_invocations (
           id, owner_scope, project_key, function_id, revision, source_hash, kind, status, duration_ms, code,
           attachment_id, run_id, stage_id, attempt, session_id, created_at
         ) VALUES (
           @id, @owner_scope, @project_key, @function_id, @revision, @source_hash, @kind, @status, @duration_ms, @code,
           @attachment_id, @run_id, @stage_id, @attempt, @session_id, @created_at
         )`,
      )
      .run({
        id: row.id,
        owner_scope: owner.id,
        project_key: projectKey,
        function_id: row.functionId,
        revision: row.revision,
        source_hash: row.sourceHash,
        kind: row.kind,
        status: row.status,
        duration_ms: row.durationMs,
        code: row.code,
        attachment_id: row.attachmentId,
        run_id: row.runId,
        stage_id: row.stageId,
        attempt: row.attempt,
        session_id: row.sessionId,
        created_at: row.createdAt,
      });
  }

  async listInvocations(
    owner: OwnerScope,
    projectKey: string,
    functionId: string,
    limit?: number,
  ): Promise<FunctionInvocationView[]> {
    await this.ready();
    const rows = this.db
      .prepare(
        `SELECT id, function_id, revision, source_hash, kind, status, duration_ms, code,
                attachment_id, run_id, stage_id, attempt, session_id, created_at
           FROM function_invocations
          WHERE owner_scope = ? AND project_key = ? AND function_id = ?
          ORDER BY created_at DESC, id DESC
          LIMIT ?`,
      )
      .all(owner.id, projectKey, functionId, boundInvocationLimit(limit)) as Row[];
    return rows.map(toInvocation);
  }

  async pruneInvocations(owner: OwnerScope, prune: FunctionInvocationPrune): Promise<number> {
    await this.ready();
    const table = this.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'function_invocations'`)
      .get();
    if (!table) return 0;
    const db = this.db;
    return db.transaction((): number => {
      const total = (
        db.prepare(`SELECT COUNT(*) AS n FROM function_invocations WHERE owner_scope = ?`).get(owner.id) as { n: number }
      ).n;
      const older = (
        db
          .prepare(`SELECT COUNT(*) AS n FROM function_invocations WHERE owner_scope = ? AND created_at < ?`)
          .get(owner.id, prune.cutoff) as { n: number }
      ).n;
      const over = Math.max(0, total - prune.maxRows);
      if (older === 0 && over === 0) return 0;
      const deleting = Math.min(prune.limit, older >= over ? older : over);
      if (older >= over) {
        return db
          .prepare(
            `DELETE FROM function_invocations WHERE id IN (
               SELECT id FROM function_invocations
                WHERE owner_scope = ? AND created_at < ?
                ORDER BY created_at ASC, id ASC
                LIMIT ?
             )`,
          )
          .run(owner.id, prune.cutoff, deleting).changes;
      }
      return db
        .prepare(
          `DELETE FROM function_invocations WHERE id IN (
             SELECT id FROM function_invocations
              WHERE owner_scope = ?
              ORDER BY created_at ASC, id ASC
              LIMIT ?
           )`,
        )
        .run(owner.id, deleting).changes;
    })();
  }
}

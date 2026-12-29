import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { EmailEvaluation, EmailTriggerRule, EmailTriggerStorePort, StoredEmailDispatch } from "../../email/triggerStorePort.js";
import type { OwnerScope } from "../../owner/ownerScope.js";
import { storeRootFor } from "../paths.js";

const SCHEMA_VERSION = 1;

const TABLES = `
  CREATE TABLE rules (owner_scope TEXT NOT NULL, id TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (owner_scope, id));
  CREATE TABLE evaluations (owner_scope TEXT NOT NULL, event_id TEXT NOT NULL, detected_at TEXT NOT NULL, PRIMARY KEY (owner_scope, event_id));
  CREATE TABLE dispatches (owner_scope TEXT NOT NULL, key TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (owner_scope, key));
  CREATE TABLE handled (owner_scope TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY (owner_scope, key));
`;

const COLUMNS = {
  rules: "id, json",
  evaluations: "event_id, detected_at",
  dispatches: "key, json",
  handled: "key",
} as const;

/** Rows written before `owner_scope` existed go to `legacyOwner`. */
function migrate(db: Database.Database, legacyOwner: OwnerScope): void {
  db.transaction(() => {
    if ((db.pragma("user_version", { simple: true }) as number) >= SCHEMA_VERSION) return;
    const existing = Object.entries(COLUMNS).filter(([table]) =>
      db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table));
    for (const [table] of existing) db.exec(`ALTER TABLE ${table} RENAME TO ${table}_unowned`);
    db.exec(TABLES);
    for (const [table, columns] of existing) {
      db.prepare(`INSERT INTO ${table} (owner_scope, ${columns}) SELECT ?, ${columns} FROM ${table}_unowned ORDER BY rowid`).run(legacyOwner.id);
      db.exec(`DROP TABLE ${table}_unowned`);
    }
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
  }).immediate();
}

export class SqliteEmailTriggerStore implements EmailTriggerStorePort {
  private readonly db: Database.Database;

  constructor(filename: string, legacyOwner: OwnerScope) {
    this.db = new Database(filename);
    try {
      if (filename !== ":memory:") chmodSync(filename, 0o600);
      this.db.pragma("journal_mode = WAL");
      this.db.pragma("busy_timeout = 5000");
      migrate(this.db, legacyOwner);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  async listRules(owner: OwnerScope): Promise<EmailTriggerRule[]> {
    return (this.db.prepare("SELECT json FROM rules WHERE owner_scope = ? ORDER BY id").all(owner.id) as { json: string }[])
      .map(row => JSON.parse(row.json) as EmailTriggerRule);
  }

  async getRule(owner: OwnerScope, triggerId: string): Promise<EmailTriggerRule | undefined> {
    const row = this.db.prepare("SELECT json FROM rules WHERE owner_scope = ? AND id = ?").get(owner.id, triggerId) as { json: string } | undefined;
    return row && (JSON.parse(row.json) as EmailTriggerRule);
  }

  async putRule(owner: OwnerScope, rule: EmailTriggerRule): Promise<void> {
    this.db.prepare("INSERT OR REPLACE INTO rules (owner_scope, id, json) VALUES (?, ?, ?)").run(owner.id, rule.triggerId, JSON.stringify(rule));
  }

  async deleteRule(owner: OwnerScope, triggerId: string): Promise<void> {
    this.db.prepare("DELETE FROM rules WHERE owner_scope = ? AND id = ?").run(owner.id, triggerId);
  }

  async hasEvaluation(owner: OwnerScope, eventId: string): Promise<boolean> {
    return Boolean(this.db.prepare("SELECT 1 FROM evaluations WHERE owner_scope = ? AND event_id = ?").get(owner.id, eventId));
  }

  async recordEvaluation(owner: OwnerScope, evaluation: EmailEvaluation): Promise<boolean> {
    return this.db.transaction(() => {
      const recorded = this.db.prepare("INSERT OR IGNORE INTO evaluations (owner_scope, event_id, detected_at) VALUES (?, ?, ?)")
        .run(owner.id, evaluation.eventId, evaluation.detectedAt).changes === 1;
      if (recorded) this.add(owner, evaluation.dispatches);
      return recorded;
    }).immediate();
  }

  async addDispatches(owner: OwnerScope, dispatches: StoredEmailDispatch[]): Promise<void> {
    this.db.transaction(() => this.add(owner, dispatches)).immediate();
  }

  async listDispatches(owner: OwnerScope): Promise<StoredEmailDispatch[]> {
    return (this.db.prepare("SELECT json FROM dispatches WHERE owner_scope = ? ORDER BY rowid").all(owner.id) as { json: string }[])
      .map(row => JSON.parse(row.json) as StoredEmailDispatch);
  }

  async getDispatch(owner: OwnerScope, dispatchKey: string): Promise<StoredEmailDispatch | undefined> {
    const row = this.db.prepare("SELECT json FROM dispatches WHERE owner_scope = ? AND key = ?").get(owner.id, dispatchKey) as { json: string } | undefined;
    return row && (JSON.parse(row.json) as StoredEmailDispatch);
  }

  async saveDispatch(owner: OwnerScope, dispatch: StoredEmailDispatch): Promise<void> {
    this.db.prepare("INSERT INTO dispatches (owner_scope, key, json) VALUES (?, ?, ?) ON CONFLICT(owner_scope, key) DO UPDATE SET json = excluded.json")
      .run(owner.id, dispatch.dispatchKey, JSON.stringify(dispatch));
  }

  async isHandled(owner: OwnerScope, dispatchKey: string): Promise<boolean> {
    return Boolean(this.db.prepare("SELECT 1 FROM handled WHERE owner_scope = ? AND key = ?").get(owner.id, dispatchKey));
  }

  async retireDispatches(owner: OwnerScope, dispatchKeys: string[]): Promise<void> {
    this.db.transaction(() => {
      for (const key of dispatchKeys) {
        this.db.prepare("INSERT OR IGNORE INTO handled (owner_scope, key) VALUES (?, ?)").run(owner.id, key);
        this.db.prepare("DELETE FROM dispatches WHERE owner_scope = ? AND key = ?").run(owner.id, key);
      }
    }).immediate();
  }

  private add(owner: OwnerScope, dispatches: StoredEmailDispatch[]): void {
    const insert = this.db.prepare(
      `INSERT INTO dispatches (owner_scope, key, json) SELECT ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM handled WHERE owner_scope = ? AND key = ?)
       ON CONFLICT(owner_scope, key) DO NOTHING`,
    );
    for (const dispatch of dispatches) {
      insert.run(owner.id, dispatch.dispatchKey, JSON.stringify(dispatch), owner.id, dispatch.dispatchKey);
    }
  }
}

/**
 * The Host's default store: one database per project root under `$STAGEFLOW_HOME`. A project that still has
 * `.stageflow/email-triggers.db` is copied from it once. The old file is left in place, with a marker beside it so
 * a later `$STAGEFLOW_HOME` starts empty instead of bringing back rules that were since changed or deleted.
 */
export function openHostEmailTriggerStore(homeDir: string, projectRoot: string, legacyOwner: OwnerScope): SqliteEmailTriggerStore {
  const root = path.resolve(projectRoot);
  const directory = path.join(homeDir, "email-triggers");
  const file = path.join(directory, `${createHash("sha256").update(root).digest("hex").slice(0, 32)}.db`);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const legacy = path.join(storeRootFor(root), "email-triggers.db");
  const marker = `${legacy}.imported`;
  const unmarked = existsSync(legacy) && !existsSync(marker);
  if (unmarked && !existsSync(file)) copyDatabase(legacy, file);
  const store = new SqliteEmailTriggerStore(file, legacyOwner);
  // Written when the destination already exists too: a start may have stopped between the copy and the marker.
  if (unmarked) writeFileSync(marker, "", { mode: 0o600 });
  return store;
}

function copyDatabase(from: string, to: string): void {
  const staging = `${to}.import`;
  rmSync(staging, { force: true });
  const source = new Database(from, { fileMustExist: true });
  try {
    source.pragma("busy_timeout = 5000");
    source.prepare("VACUUM INTO ?").run(staging);
  } finally {
    source.close();
  }
  renameSync(staging, to);
}

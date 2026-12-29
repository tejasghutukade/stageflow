import type Database from "better-sqlite3";
import type { CatalogDefinitionStore } from "../../catalog/definitionStore.js";
import { catalogPath, type CatalogPath } from "../../config/catalogSource.js";
import type { OwnerScope } from "../../owner/ownerScope.js";

/** `CatalogDefinitionStore` over `state.db`. */
export class SqliteCatalogDefinitionStore implements CatalogDefinitionStore {
  constructor(private readonly db: Database.Database) {}

  async getFile(owner: OwnerScope, projectKey: string, path: CatalogPath): Promise<string | undefined> {
    const row = this.db
      .prepare(
        `SELECT text FROM catalog_definition_files WHERE owner_scope = ? AND project_key = ? AND path = ?`,
      )
      .get(owner.id, projectKey, catalogPath(path)) as { text: string } | undefined;
    return row?.text;
  }

  async putFile(owner: OwnerScope, projectKey: string, path: CatalogPath, text: string): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO catalog_definition_files (owner_scope, project_key, path, text)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(owner_scope, project_key, path) DO UPDATE SET text = excluded.text`,
      )
      .run(owner.id, projectKey, catalogPath(path), text);
  }

  async deleteFile(owner: OwnerScope, projectKey: string, path: CatalogPath): Promise<boolean> {
    const result = this.db
      .prepare(`DELETE FROM catalog_definition_files WHERE owner_scope = ? AND project_key = ? AND path = ?`)
      .run(owner.id, projectKey, catalogPath(path));
    return result.changes > 0;
  }

  async listFiles(owner: OwnerScope, projectKey: string): Promise<CatalogPath[]> {
    const rows = this.db
      .prepare(
        `SELECT path FROM catalog_definition_files WHERE owner_scope = ? AND project_key = ? ORDER BY path`,
      )
      .all(owner.id, projectKey) as Array<{ path: string }>;
    return rows.map((row) => catalogPath(row.path));
  }
}

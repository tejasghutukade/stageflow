import type { CatalogPath } from "../config/catalogSource.js";
import type { OwnerScope } from "../owner/ownerScope.js";

/**
 * Live pipeline and task catalog files, per owner and project. This is the current
 * source a Host compiles from; `RevisionStore` keeps the compiled revisions runs pin.
 */
export interface CatalogDefinitionStore {
  getFile(owner: OwnerScope, projectKey: string, path: CatalogPath): Promise<string | undefined>;
  putFile(owner: OwnerScope, projectKey: string, path: CatalogPath, text: string): Promise<void>;
  /** `false` when that owner and project have no file at `path`. */
  deleteFile(owner: OwnerScope, projectKey: string, path: CatalogPath): Promise<boolean>;
  /** Catalog paths in that project, sorted. */
  listFiles(owner: OwnerScope, projectKey: string): Promise<CatalogPath[]>;
}

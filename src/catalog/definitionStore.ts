import type { CatalogPath } from "../config/catalogSource.js";
import type { OwnerScope } from "../owner/ownerScope.js";

/**
 * Live catalog files, per owner and project: pipelines, tasks, triggers, evals and datasets. This is
 * the current source a Host reads and compiles from; `RevisionStore` keeps the compiled revisions runs pin.
 *
 * YAML files are small, datasets are not: a store must keep a text of up to 50 MB
 * (`DATASET_LIMITS.maxFileBytes`) whole. The Host never sends a larger one.
 */
export interface CatalogDefinitionStore {
  getFile(owner: OwnerScope, projectKey: string, path: CatalogPath): Promise<string | undefined>;
  putFile(owner: OwnerScope, projectKey: string, path: CatalogPath, text: string): Promise<void>;
  /** `false` when that owner and project have no file at `path`. */
  deleteFile(owner: OwnerScope, projectKey: string, path: CatalogPath): Promise<boolean>;
  /** Catalog paths in that project, sorted. */
  listFiles(owner: OwnerScope, projectKey: string): Promise<CatalogPath[]>;
}

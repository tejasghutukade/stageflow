import { catalogPath, type CatalogPath } from "../config/catalogSource.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { CatalogDefinitionStore } from "./definitionStore.js";

const key = (owner: OwnerScope, projectKey: string, path: CatalogPath): string =>
  JSON.stringify([owner.id, projectKey, path]);

/** `CatalogDefinitionStore` in process memory, for tests and embedders. */
export class MemoryCatalogDefinitionStore implements CatalogDefinitionStore {
  private readonly files = new Map<string, string>();

  async getFile(owner: OwnerScope, projectKey: string, path: CatalogPath): Promise<string | undefined> {
    return this.files.get(key(owner, projectKey, catalogPath(path)));
  }

  async putFile(owner: OwnerScope, projectKey: string, path: CatalogPath, text: string): Promise<void> {
    this.files.set(key(owner, projectKey, catalogPath(path)), text);
  }

  async deleteFile(owner: OwnerScope, projectKey: string, path: CatalogPath): Promise<boolean> {
    return this.files.delete(key(owner, projectKey, catalogPath(path)));
  }

  async listFiles(owner: OwnerScope, projectKey: string): Promise<CatalogPath[]> {
    const prefix = JSON.stringify([owner.id, projectKey]).slice(0, -1);
    const paths: CatalogPath[] = [];
    for (const stored of this.files.keys()) {
      if (!stored.startsWith(`${prefix},`)) continue;
      paths.push(JSON.parse(stored)[2] as CatalogPath);
    }
    return paths.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }
}

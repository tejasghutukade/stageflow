import { agentProjectKey } from "../agents/store.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import {
  isManagedCatalogFile,
  readProjectCatalogFile,
  removeProjectCatalogFile,
  walkCatalogYamlFiles,
  writeProjectCatalogFile,
  type CatalogDefinitionKinds,
} from "./definitionFiles.js";
import type { CatalogDefinitionStore } from "./definitionStore.js";
import { createStoreCatalogSource } from "./storeCatalogSource.js";
import type { CatalogSource } from "../config/catalogSource.js";

export type CatalogDefinitionSource = "files" | "store";

/**
 * When pipelines or tasks live in the store, an owned root's files are a copy the
 * service writes from it. A shared catalog root is read as files.
 */
export class CatalogDefinitionService {
  readonly pipelineDefinitions: CatalogDefinitionSource;
  readonly taskDefinitions: CatalogDefinitionSource;
  private readonly store: CatalogDefinitionStore;
  private readonly rootAccess:
    | ((owner: OwnerScope, projectRoot: string) => Promise<"owner" | "reader" | "none">)
    | undefined;

  constructor(options: {
    store: CatalogDefinitionStore;
    pipelineDefinitions?: CatalogDefinitionSource;
    taskDefinitions?: CatalogDefinitionSource;
    rootAccess?: (owner: OwnerScope, projectRoot: string) => Promise<"owner" | "reader" | "none">;
  }) {
    this.store = options.store;
    this.pipelineDefinitions = options.pipelineDefinitions ?? "files";
    this.taskDefinitions = options.taskDefinitions ?? "files";
    this.rootAccess = options.rootAccess;
  }

  get enabled(): boolean {
    return this.pipelineDefinitions === "store" || this.taskDefinitions === "store";
  }

  kinds(): CatalogDefinitionKinds {
    return {
      pipelines: this.pipelineDefinitions === "store",
      tasks: this.taskDefinitions === "store",
    };
  }

  source(owner: OwnerScope, projectRoot: string): CatalogSource {
    return createStoreCatalogSource(this.store, owner, agentProjectKey(projectRoot));
  }

  async sync(owner: OwnerScope, projectRoot: string): Promise<void> {
    if (!this.enabled) return;
    const access = this.rootAccess ? await this.rootAccess(owner, projectRoot) : "owner";
    if (access !== "owner") return;
    const projectKey = agentProjectKey(projectRoot);
    const kinds = this.kinds();
    await this.importUnknown(owner, projectRoot, projectKey, kinds);
    await this.writeFilesFromStore(projectRoot, owner, projectKey, kinds);
  }

  async capture(owner: OwnerScope, projectRoot: string): Promise<void> {
    if (!this.enabled) return;
    const access = this.rootAccess ? await this.rootAccess(owner, projectRoot) : "owner";
    if (access !== "owner") return;
    const projectKey = agentProjectKey(projectRoot);
    const kinds = this.kinds();
    const onDisk = new Set<string>();
    for (const catalog of await walkCatalogYamlFiles(projectRoot)) {
      if (!isManagedCatalogFile(catalog, kinds)) continue;
      const text = await readProjectCatalogFile(projectRoot, catalog);
      if (text === undefined) continue;
      onDisk.add(catalog);
      await this.store.putFile(owner, projectKey, catalog, text);
    }
    for (const catalog of await this.store.listFiles(owner, projectKey)) {
      if (!isManagedCatalogFile(catalog, kinds)) continue;
      if (!onDisk.has(catalog)) await this.store.deleteFile(owner, projectKey, catalog);
    }
  }

  private async importUnknown(
    owner: OwnerScope,
    projectRoot: string,
    projectKey: string,
    kinds: CatalogDefinitionKinds,
  ): Promise<void> {
    for (const catalog of await walkCatalogYamlFiles(projectRoot)) {
      if (!isManagedCatalogFile(catalog, kinds)) continue;
      if ((await this.store.getFile(owner, projectKey, catalog)) !== undefined) continue;
      const text = await readProjectCatalogFile(projectRoot, catalog);
      if (text === undefined) continue;
      await this.store.putFile(owner, projectKey, catalog, text);
    }
  }

  private async writeFilesFromStore(
    projectRoot: string,
    owner: OwnerScope,
    projectKey: string,
    kinds: CatalogDefinitionKinds,
  ): Promise<void> {
    const stored = new Set<string>();
    for (const catalog of await this.store.listFiles(owner, projectKey)) {
      if (!isManagedCatalogFile(catalog, kinds)) continue;
      stored.add(catalog);
      const text = await this.store.getFile(owner, projectKey, catalog);
      if (text === undefined) continue;
      const current = await readProjectCatalogFile(projectRoot, catalog);
      if (current === text) continue;
      try {
        await writeProjectCatalogFile(projectRoot, catalog, text);
      } catch (error) {
        console.error(`catalog definition write failed for ${catalog}`, error);
      }
    }
    for (const catalog of await walkCatalogYamlFiles(projectRoot)) {
      if (!isManagedCatalogFile(catalog, kinds)) continue;
      if (stored.has(catalog)) continue;
      try {
        await removeProjectCatalogFile(projectRoot, catalog);
      } catch (error) {
        console.error(`catalog definition remove failed for ${catalog}`, error);
      }
    }
  }
}

import { Effect } from "effect";
import { realProjectRoot } from "../agents/projectRoot.js";
import { agentProjectKey } from "../agents/store.js";
import type { CatalogPath, CatalogSource } from "../config/catalogSource.js";
import { createFileCatalogSource } from "../config/fileCatalogSource.js";
import { loadPipelineFromSourceOutcome } from "../config/loadPipeline.js";
import { KeyedMutex } from "../effect/keyedMutex.js";
import { runEffect } from "../effect/runEffect.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import {
  isManagedCatalogFile,
  isManifestCatalogFile,
  isPipelineCatalogFile,
  isTaskCatalogFile,
  readProjectCatalogFile,
  stampCatalogYamlFiles,
  walkCatalogYamlFiles,
  writeProjectCatalogFile,
  type CatalogDefinitionKinds,
} from "./definitionFiles.js";
import type { CatalogDefinitionStore } from "./definitionStore.js";
import { createRecordingCatalogSource } from "./recordingSource.js";
import { createStoreCatalogSource } from "./storeCatalogSource.js";

export type CatalogDefinitionSource = "files" | "store";

/**
 * When pipelines or tasks live in the store, an owned root's files are a copy the
 * service writes from it. A shared catalog root is read as files. Nothing on disk
 * is ever removed here. Syncs and writes of one root run one at a time.
 */
export class CatalogDefinitionService {
  readonly pipelineDefinitions: CatalogDefinitionSource;
  readonly taskDefinitions: CatalogDefinitionSource;
  private readonly store: CatalogDefinitionStore;
  private readonly rootAccess:
    | ((owner: OwnerScope, projectRoot: string) => Promise<"owner" | "reader" | "none">)
    | undefined;
  private readonly locks = new KeyedMutex();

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
    return createStoreCatalogSource(this.store, owner, agentProjectKey(realProjectRoot(projectRoot)));
  }

  async sync(owner: OwnerScope, projectRoot: string): Promise<void> {
    if (!(await this.owns(owner, projectRoot))) return;
    const root = realProjectRoot(projectRoot);
    await this.locked(root, () => this.syncRoot(owner, root));
  }

  /**
   * Runs a Host write to the root's files and stores what it changed. The root is
   * synced first, so the write edits the stored text.
   */
  async write<T>(owner: OwnerScope, projectRoot: string, run: () => Promise<T>): Promise<T> {
    if (!(await this.owns(owner, projectRoot))) return run();
    const root = realProjectRoot(projectRoot);
    return this.locked(root, async () => {
      await this.syncRoot(owner, root);
      const before = await stampCatalogYamlFiles(root);
      const result = await run();
      await this.storeChanges(owner, root, before);
      return result;
    });
  }

  private async owns(owner: OwnerScope, projectRoot: string): Promise<boolean> {
    if (!this.enabled) return false;
    return this.rootAccess === undefined || (await this.rootAccess(owner, projectRoot)) === "owner";
  }

  private locked<T>(root: string, run: () => Promise<T>): Promise<T> {
    return runEffect(this.locks.withLock(root, Effect.tryPromise({ try: run, catch: (cause) => cause })));
  }

  private async storeChanges(owner: OwnerScope, root: string, before: Map<CatalogPath, string>): Promise<void> {
    const projectKey = agentProjectKey(root);
    const kinds = this.kinds();
    const after = await stampCatalogYamlFiles(root);
    for (const [catalog, stamp] of after) {
      if (before.get(catalog) === stamp || !isManagedCatalogFile(catalog, kinds)) continue;
      const text = await readProjectCatalogFile(root, catalog);
      if (text !== undefined) await this.store.putFile(owner, projectKey, catalog, text);
    }
    for (const catalog of before.keys()) {
      if (after.has(catalog) || !isManagedCatalogFile(catalog, kinds)) continue;
      await this.store.deleteFile(owner, projectKey, catalog);
    }
  }

  private async syncRoot(owner: OwnerScope, root: string): Promise<void> {
    const projectKey = agentProjectKey(root);
    const kinds = this.kinds();
    const stored = (await this.store.listFiles(owner, projectKey)).filter((catalog) =>
      isManagedCatalogFile(catalog, kinds),
    );
    await this.writeFilesFromStore(owner, root, projectKey, stored);
    const known = new Set<string>(stored);
    for (const catalog of await this.discover(root, kinds)) {
      if (known.has(catalog)) continue;
      const text = await readProjectCatalogFile(root, catalog);
      if (text !== undefined) await this.store.putFile(owner, projectKey, catalog, text);
    }
  }

  private async writeFilesFromStore(
    owner: OwnerScope,
    root: string,
    projectKey: string,
    stored: CatalogPath[],
  ): Promise<void> {
    let freshDisk = true;
    for (const catalog of stored) {
      if (isManifestCatalogFile(catalog)) continue;
      if ((await readProjectCatalogFile(root, catalog).catch(() => undefined)) !== undefined) freshDisk = false;
    }
    for (const catalog of stored) {
      const text = await this.store.getFile(owner, projectKey, catalog);
      if (text === undefined) continue;
      try {
        const current = await readProjectCatalogFile(root, catalog);
        if (current === text) continue;
        // Settings, evals and triggers edit the manifest too, so its file wins unless the disk is new.
        if (isManifestCatalogFile(catalog) && current !== undefined && !freshDisk) {
          await this.store.putFile(owner, projectKey, catalog, current);
          continue;
        }
        await writeProjectCatalogFile(root, catalog, text);
      } catch (error) {
        console.error(`catalog definition write failed for ${catalog}`, error);
      }
    }
  }

  /** The manifest, task files, pipeline files and every file a pipeline reads. No other YAML is a definition. */
  private async discover(root: string, kinds: CatalogDefinitionKinds): Promise<Set<CatalogPath>> {
    const found = new Set<CatalogPath>();
    const source = createFileCatalogSource(root);
    for (const catalog of await walkCatalogYamlFiles(root)) {
      if (isManifestCatalogFile(catalog)) found.add(catalog);
      else if (isTaskCatalogFile(catalog)) {
        if (kinds.tasks) found.add(catalog);
      } else if (kinds.pipelines && isPipelineCatalogFile(catalog)) {
        found.add(catalog);
        const recording = createRecordingCatalogSource(source);
        await loadPipelineFromSourceOutcome(recording, catalog, { requireIo: false }).catch(() => undefined);
        for (const read of recording.recorded()) {
          if (isManagedCatalogFile(read.path, kinds)) found.add(read.path);
        }
      }
    }
    return found;
  }
}

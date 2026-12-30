import { Effect } from "effect";
import { realProjectRoot } from "../agents/projectRoot.js";
import { agentProjectKey } from "../agents/store.js";
import type { CatalogPath, CatalogSource } from "../config/catalogSource.js";
import { listDatasetFiles } from "../config/evalCatalog.js";
import { manifestForWrite } from "../config/evalWriteRoots.js";
import { createFileCatalogSource } from "../config/fileCatalogSource.js";
import { DATASET_LIMITS } from "../config/loadDataset.js";
import { loadPipelineFromSourceOutcome } from "../config/loadPipeline.js";
import { KeyedMutex } from "../effect/keyedMutex.js";
import { runEffect } from "../effect/runEffect.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import {
  isManagedCatalogFile,
  isManifestCatalogFile,
  isPipelineCatalogFile,
  isTaskCatalogFile,
  isDatasetCatalogFile,
  isEvalCatalogFile,
  isTriggerCatalogFile,
  readProjectCatalogFile,
  stampCatalogFiles,
  stampProjectCatalogFile,
  walkCatalogFiles,
  writeProjectCatalogFile,
  type CatalogDefinitionKinds,
} from "./definitionFiles.js";
import type { CatalogDefinitionStore } from "./definitionStore.js";
import { createRecordingCatalogSource } from "./recordingSource.js";
import { createStoreCatalogSource } from "./storeCatalogSource.js";

export type CatalogDefinitionSource = "files" | "store";

/**
 * When pipelines, tasks, triggers or evals live in the store, an owned root's files are a copy the
 * service writes from it. A shared catalog root is read as files. Nothing on disk
 * is ever removed here. Syncs and writes of one root run one at a time.
 */
export class CatalogDefinitionService {
  readonly pipelineDefinitions: CatalogDefinitionSource;
  readonly taskDefinitions: CatalogDefinitionSource;
  readonly triggerDefinitions: CatalogDefinitionSource;
  /** Evals and their datasets. */
  readonly evalDefinitions: CatalogDefinitionSource;
  private readonly store: CatalogDefinitionStore;
  private readonly rootAccess:
    | ((owner: OwnerScope, projectRoot: string) => Promise<"owner" | "reader" | "none">)
    | undefined;
  private readonly locks = new KeyedMutex();
  /**
   * Per owner and root: the stamp each dataset had when its file and the stored text were last seen equal
   * (or the file was found too large to store). A dataset with the same stamp is not read again.
   */
  private readonly datasetStamps = new Map<string, Map<CatalogPath, string>>();

  constructor(options: {
    store: CatalogDefinitionStore;
    pipelineDefinitions?: CatalogDefinitionSource;
    taskDefinitions?: CatalogDefinitionSource;
    triggerDefinitions?: CatalogDefinitionSource;
    evalDefinitions?: CatalogDefinitionSource;
    rootAccess?: (owner: OwnerScope, projectRoot: string) => Promise<"owner" | "reader" | "none">;
  }) {
    this.store = options.store;
    this.pipelineDefinitions = options.pipelineDefinitions ?? "files";
    this.taskDefinitions = options.taskDefinitions ?? "files";
    this.triggerDefinitions = options.triggerDefinitions ?? "files";
    this.evalDefinitions = options.evalDefinitions ?? "files";
    this.rootAccess = options.rootAccess;
  }

  get enabled(): boolean {
    return Object.values(this.kinds()).includes(true);
  }

  kinds(): CatalogDefinitionKinds {
    return {
      pipelines: this.pipelineDefinitions === "store",
      tasks: this.taskDefinitions === "store",
      triggers: this.triggerDefinitions === "store",
      evals: this.evalDefinitions === "store",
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
      const before = await stampCatalogFiles(root);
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
    const after = await stampCatalogFiles(root);
    for (const [catalog, stamp] of after) {
      if (before.get(catalog) === stamp || !isManagedCatalogFile(catalog, kinds)) continue;
      await this.storeFile(owner, root, projectKey, catalog);
    }
    for (const catalog of before.keys()) {
      if (after.has(catalog) || !isManagedCatalogFile(catalog, kinds)) continue;
      await this.store.deleteFile(owner, projectKey, catalog);
      this.stampsOf(owner, root).delete(catalog);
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
    for (const catalog of await this.discover(root, kinds, known)) {
      if (!known.has(catalog)) await this.storeFile(owner, root, projectKey, catalog);
    }
  }

  private stampsOf(owner: OwnerScope, root: string): Map<CatalogPath, string> {
    const key = JSON.stringify([owner.id, root]);
    let stamps = this.datasetStamps.get(key);
    if (stamps === undefined) this.datasetStamps.set(key, (stamps = new Map()));
    return stamps;
  }

  /** Stores the file's text. A dataset over the limit stays a plain file and is logged once per change. */
  private async storeFile(owner: OwnerScope, root: string, projectKey: string, catalog: CatalogPath): Promise<void> {
    // Stamped before it is read, so a change in between is seen by the next sync.
    const stamped = isDatasetCatalogFile(catalog) ? await stampProjectCatalogFile(root, catalog) : undefined;
    const stamps = this.stampsOf(owner, root);
    if (stamped !== undefined && stamped.size > DATASET_LIMITS.maxFileBytes) {
      if (stamps.get(catalog) === stamped.stamp) return;
      stamps.set(catalog, stamped.stamp);
      console.error(`dataset ${catalog} is larger than ${DATASET_LIMITS.maxFileBytes} bytes and is not stored`);
      return;
    }
    const text = await readProjectCatalogFile(root, catalog);
    if (text === undefined) return;
    await this.store.putFile(owner, projectKey, catalog, text);
    if (stamped !== undefined) stamps.set(catalog, stamped.stamp);
  }

  private async writeFilesFromStore(
    owner: OwnerScope,
    root: string,
    projectKey: string,
    stored: CatalogPath[],
  ): Promise<void> {
    const definitions = stored.filter((catalog) => !isManifestCatalogFile(catalog));
    // With only a manifest stored nothing tells a new disk from an old one, so a manifest that is there is kept.
    let freshDisk = definitions.length > 0;
    for (const catalog of definitions) {
      if ((await stampProjectCatalogFile(root, catalog).catch(() => undefined)) !== undefined) freshDisk = false;
    }
    const stamps = this.stampsOf(owner, root);
    for (const catalog of stored) {
      const stamped = isDatasetCatalogFile(catalog)
        ? await stampProjectCatalogFile(root, catalog).catch(() => undefined)
        : undefined;
      if (stamped !== undefined && stamps.get(catalog) === stamped.stamp) continue;
      const text = await this.store.getFile(owner, projectKey, catalog);
      if (text === undefined) continue;
      try {
        const current = await readProjectCatalogFile(root, catalog);
        if (current === text) {
          if (stamped !== undefined) stamps.set(catalog, stamped.stamp);
          continue;
        }
        // Settings and the kinds still kept as files edit the manifest too, so its file wins unless the disk is new.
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

  /**
   * The manifest, task, trigger, eval and pipeline files, every file a pipeline reads, and the datasets the
   * eval catalog lists. No other file is a definition.
   */
  private async discover(
    root: string,
    kinds: CatalogDefinitionKinds,
    known: ReadonlySet<string>,
  ): Promise<Set<CatalogPath>> {
    const found = new Set<CatalogPath>();
    const source = createFileCatalogSource(root);
    const files = await walkCatalogFiles(root);
    if (kinds.evals && files.some((catalog) => isDatasetCatalogFile(catalog) && !known.has(catalog))) {
      const listed = new Set((await listDatasetFiles(await manifestForWrite(root))).map((ref) => ref.relPath));
      for (const catalog of files) if (isDatasetCatalogFile(catalog) && listed.has(catalog)) found.add(catalog);
    }
    for (const catalog of files) {
      if (isManifestCatalogFile(catalog)) found.add(catalog);
      else if (isTaskCatalogFile(catalog)) {
        if (kinds.tasks) found.add(catalog);
      } else if (isTriggerCatalogFile(catalog)) {
        if (kinds.triggers) found.add(catalog);
      } else if (isEvalCatalogFile(catalog)) {
        if (kinds.evals) found.add(catalog);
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

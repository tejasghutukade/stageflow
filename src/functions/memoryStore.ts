import type { FunctionIssue } from "../config/loadFunction.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { boundInvocationLimit, type FunctionInvocationView } from "./history.js";
import type {
  FunctionDefinitionPatch,
  FunctionDefinitionRow,
  FunctionInvocationPrune,
  FunctionPin,
  FunctionPinScope,
  FunctionRevision,
  FunctionRevisionInput,
  FunctionRevisionMeta,
  FunctionStorePort,
} from "./storePort.js";

const binary = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const key = (...parts: Array<string | number>): string => JSON.stringify(parts);
const clone = <T>(value: T): T => structuredClone(value);

/** `FunctionStorePort` in process memory, for tests and embedders. */
export class MemoryFunctionStore implements FunctionStorePort {
  private readonly definitions = new Map<string, FunctionDefinitionRow>();
  private readonly revisions = new Map<string, FunctionRevision>();
  private readonly pins = new Map<string, FunctionPin>();
  private readonly invocations: Array<FunctionInvocationView & { owner: string; projectKey: string }> = [];

  async listDefinitions(owner: OwnerScope, projectKey: string): Promise<FunctionDefinitionRow[]> {
    const prefix = key(owner.id, projectKey).slice(0, -1);
    return [...this.definitions.entries()]
      .filter(([k]) => k.startsWith(`${prefix},`))
      .map(([, row]) => clone(row))
      .sort((a, b) => binary(a.functionId, b.functionId));
  }

  async getDefinition(owner: OwnerScope, projectKey: string, functionId: string): Promise<FunctionDefinitionRow | undefined> {
    const row = this.definitions.get(key(owner.id, projectKey, functionId));
    return row ? clone(row) : undefined;
  }

  async updateDefinitionState(
    owner: OwnerScope,
    projectKey: string,
    functionId: string,
    patch: FunctionDefinitionPatch,
    now: string,
  ): Promise<void> {
    const row = this.definitions.get(key(owner.id, projectKey, functionId));
    if (!row) return;
    if (patch.deleted !== undefined) row.deleted = patch.deleted;
    if (patch.fileHash !== undefined) row.fileHash = patch.fileHash;
    if (patch.issues !== undefined) row.issues = clone(patch.issues);
    row.updatedAt = now;
  }

  async recordInvalid(
    owner: OwnerScope,
    projectKey: string,
    functionId: string,
    fileHash: string,
    issues: FunctionIssue[],
    now: string,
  ): Promise<void> {
    const k = key(owner.id, projectKey, functionId);
    const row = this.definitions.get(k);
    if (row) {
      Object.assign(row, { fileHash, issues: clone(issues), deleted: false, updatedAt: now });
      return;
    }
    this.definitions.set(k, {
      functionId,
      currentRevision: 0,
      deleted: false,
      fileHash,
      issues: clone(issues),
      createdAt: now,
      updatedAt: now,
    });
  }

  async saveRevision(
    owner: OwnerScope,
    projectKey: string,
    input: FunctionRevisionInput & { fileHash: string },
  ): Promise<number> {
    const functionId = input.definition.id;
    const k = key(owner.id, projectKey, functionId);
    const existing = this.definitions.get(k);
    const revision = this.latestRevision(owner, projectKey, functionId) + 1;
    this.insertRevision(owner, projectKey, revision, input);
    if (existing) {
      Object.assign(existing, { currentRevision: revision, deleted: false, fileHash: input.fileHash, issues: [], updatedAt: input.now });
    } else {
      this.definitions.set(k, {
        functionId,
        currentRevision: revision,
        deleted: false,
        fileHash: input.fileHash,
        issues: [],
        createdAt: input.now,
        updatedAt: input.now,
      });
    }
    return revision;
  }

  async appendHistoricRevision(owner: OwnerScope, projectKey: string, input: FunctionRevisionInput): Promise<number> {
    const same = this.revisionByYaml(owner, projectKey, input.definition.id, input.yaml);
    if (same) return same.revision;
    const revision = this.latestRevision(owner, projectKey, input.definition.id) + 1;
    this.insertRevision(owner, projectKey, revision, { ...input, author: null });
    return revision;
  }

  private latestRevision(owner: OwnerScope, projectKey: string, functionId: string): number {
    return this.revisionsOf(owner, projectKey, functionId).at(-1)?.revision ?? 0;
  }

  private insertRevision(owner: OwnerScope, projectKey: string, revision: number, input: FunctionRevisionInput): void {
    const k = key(owner.id, projectKey, input.definition.id, revision);
    if (this.revisions.has(k)) {
      throw new Error(`function revision ${input.definition.id}@${revision} already exists`);
    }
    this.revisions.set(k, {
      functionId: input.definition.id,
      revision,
      definition: clone(input.definition),
      yaml: input.yaml,
      sourceHash: input.sourceHash,
      contractVersion: input.contractVersion,
      source: input.source,
      author: input.author ?? null,
      summary: input.summary ?? null,
      createdAt: input.now,
    });
  }

  private revisionsOf(owner: OwnerScope, projectKey: string, functionId: string): FunctionRevision[] {
    const prefix = key(owner.id, projectKey, functionId).slice(0, -1);
    return [...this.revisions.entries()]
      .filter(([k]) => k.startsWith(`${prefix},`))
      .map(([, row]) => row)
      .sort((a, b) => a.revision - b.revision);
  }

  private revisionByYaml(owner: OwnerScope, projectKey: string, functionId: string, yaml: string): FunctionRevision | undefined {
    return this.revisionsOf(owner, projectKey, functionId)
      .filter((row) => row.yaml === yaml)
      .at(-1);
  }

  async findRevisionByYaml(
    owner: OwnerScope,
    projectKey: string,
    functionId: string,
    yaml: string,
  ): Promise<FunctionRevision | undefined> {
    const row = this.revisionByYaml(owner, projectKey, functionId, yaml);
    return row ? clone(row) : undefined;
  }

  async getRevision(
    owner: OwnerScope,
    projectKey: string,
    functionId: string,
    revision: number,
  ): Promise<FunctionRevision | undefined> {
    const row = this.revisions.get(key(owner.id, projectKey, functionId, revision));
    return row ? clone(row) : undefined;
  }

  async listRevisions(owner: OwnerScope, projectKey: string, functionId: string): Promise<FunctionRevisionMeta[]> {
    return this.revisionsOf(owner, projectKey, functionId).map((row) => ({
      functionId: row.functionId,
      revision: row.revision,
      source: row.source,
      author: row.author,
      summary: row.summary,
      sourceHash: row.sourceHash,
      contractVersion: row.contractVersion,
      createdAt: row.createdAt,
    }));
  }

  async savePins(owner: OwnerScope, projectKey: string, pins: readonly FunctionPin[]): Promise<void> {
    for (const pin of pins) {
      this.pins.set(key(owner.id, projectKey, pin.scope, pin.scopeId, pin.functionId), clone(pin));
    }
  }

  async getPin(
    owner: OwnerScope,
    projectKey: string,
    scope: FunctionPinScope,
    scopeId: string,
    functionId: string,
  ): Promise<FunctionPin | undefined> {
    const pin = this.pins.get(key(owner.id, projectKey, scope, scopeId, functionId));
    return pin ? clone(pin) : undefined;
  }

  async recordInvocation(owner: OwnerScope, projectKey: string, invocation: FunctionInvocationView): Promise<void> {
    this.invocations.push({ ...clone(invocation), owner: owner.id, projectKey });
  }

  async listInvocations(
    owner: OwnerScope,
    projectKey: string,
    functionId: string,
    limit?: number,
  ): Promise<FunctionInvocationView[]> {
    return this.invocations
      .filter((row) => row.owner === owner.id && row.projectKey === projectKey && row.functionId === functionId)
      .sort(newestFirst)
      .slice(0, boundInvocationLimit(limit))
      .map(({ owner: _owner, projectKey: _projectKey, ...row }) => clone(row));
  }

  async pruneInvocations(owner: OwnerScope, prune: FunctionInvocationPrune): Promise<number> {
    const mine = this.invocations.filter((row) => row.owner === owner.id).sort((a, b) => -newestFirst(a, b));
    const older = mine.filter((row) => row.createdAt < prune.cutoff);
    const over = Math.max(0, mine.length - prune.maxRows);
    if (older.length === 0 && over === 0) return 0;
    const byAge = older.length >= over;
    const deleting = Math.min(prune.limit, byAge ? older.length : over);
    const doomed = new Set((byAge ? older : mine).slice(0, deleting));
    for (let index = this.invocations.length - 1; index >= 0; index -= 1) {
      if (doomed.has(this.invocations[index]!)) this.invocations.splice(index, 1);
    }
    return doomed.size;
  }
}

function newestFirst(a: FunctionInvocationView, b: FunctionInvocationView): number {
  return binary(b.createdAt, a.createdAt) || binary(b.id, a.id);
}

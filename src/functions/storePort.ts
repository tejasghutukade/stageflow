import type { FunctionDefinition, FunctionIssue } from "../config/loadFunction.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type { FunctionInvocationView } from "./history.js";

export type FunctionRevisionSource = "console" | "file" | "api";

export type FunctionDefinitionRow = {
  functionId: string;
  currentRevision: number;
  deleted: boolean;
  fileHash: string | null;
  issues: FunctionIssue[];
  createdAt: string;
  updatedAt: string;
};

export type FunctionRevision = {
  functionId: string;
  revision: number;
  definition: FunctionDefinition;
  yaml: string;
  sourceHash: string;
  contractVersion: number;
  source: FunctionRevisionSource;
  author: string | null;
  summary: string | null;
  createdAt: string;
};

export type FunctionRevisionMeta = {
  functionId: string;
  revision: number;
  source: FunctionRevisionSource;
  author: string | null;
  summary: string | null;
  sourceHash: string;
  contractVersion: number;
  createdAt: string;
};

export type FunctionPinScope = "run" | "session";

export type FunctionPin = {
  scope: FunctionPinScope;
  scopeId: string;
  functionId: string;
  revision: number;
  sourceHash: string;
  contractVersion: number;
  pinnedAt: string;
};

export type FunctionDefinitionPatch = { deleted?: boolean; fileHash?: string | null; issues?: FunctionIssue[] };

export type FunctionRevisionInput = {
  definition: FunctionDefinition;
  yaml: string;
  sourceHash: string;
  contractVersion: number;
  source: FunctionRevisionSource;
  author?: string | null;
  summary?: string | null;
  now: string;
};

export type FunctionInvocationPrune = {
  /** Rows created before this ISO time are past the age limit. */
  cutoff: string;
  /** Rows past this count are over the size limit, oldest first. */
  maxRows: number;
  /** Most rows one call deletes. */
  limit: number;
};

/**
 * Function definitions, revisions, pins and invocation history behind one interface. Every method
 * is async and takes the owner scope first; a row another owner wrote is invisible, as if it did
 * not exist. `projectKey` is `agentProjectKey(projectRoot)`.
 */
export interface FunctionStorePort {
  /** Ordered by function id. */
  listDefinitions(owner: OwnerScope, projectKey: string): Promise<FunctionDefinitionRow[]>;
  getDefinition(owner: OwnerScope, projectKey: string, functionId: string): Promise<FunctionDefinitionRow | undefined>;
  /** Changes the state of a definition that exists; does nothing otherwise. */
  updateDefinitionState(
    owner: OwnerScope,
    projectKey: string,
    functionId: string,
    patch: FunctionDefinitionPatch,
    now: string,
  ): Promise<void>;
  /** Records a definition whose file does not load, with no revision; an existing row keeps its revision. */
  recordInvalid(
    owner: OwnerScope,
    projectKey: string,
    functionId: string,
    fileHash: string,
    issues: FunctionIssue[],
    now: string,
  ): Promise<void>;
  /**
   * Saves a new revision and makes it the definition's current one, in one write: the next number
   * after the highest revision (historic ones included), the definition created or undeleted, its
   * issues cleared.
   */
  saveRevision(owner: OwnerScope, projectKey: string, input: FunctionRevisionInput & { fileHash: string }): Promise<number>;
  /**
   * Adds a revision to the history without making it current. Reuses a revision with the same text;
   * otherwise takes the next number after the highest, in one write.
   */
  appendHistoricRevision(owner: OwnerScope, projectKey: string, input: FunctionRevisionInput): Promise<number>;
  /** The newest revision with exactly this text. */
  findRevisionByYaml(
    owner: OwnerScope,
    projectKey: string,
    functionId: string,
    yaml: string,
  ): Promise<FunctionRevision | undefined>;
  getRevision(owner: OwnerScope, projectKey: string, functionId: string, revision: number): Promise<FunctionRevision | undefined>;
  /** Oldest revision first. */
  listRevisions(owner: OwnerScope, projectKey: string, functionId: string): Promise<FunctionRevisionMeta[]>;
  /** Writes every pin in one write, replacing a pin for the same scope and function. */
  savePins(owner: OwnerScope, projectKey: string, pins: readonly FunctionPin[]): Promise<void>;
  getPin(
    owner: OwnerScope,
    projectKey: string,
    scope: FunctionPinScope,
    scopeId: string,
    functionId: string,
  ): Promise<FunctionPin | undefined>;
  recordInvocation(owner: OwnerScope, projectKey: string, invocation: FunctionInvocationView): Promise<void>;
  /** Newest first; `limit` defaults to 200 and is capped at 1000. */
  listInvocations(
    owner: OwnerScope,
    projectKey: string,
    functionId: string,
    limit?: number,
  ): Promise<FunctionInvocationView[]>;
  /**
   * Host-wide retention, shared by every owner like the rest of retention: deletes up to `limit` of
   * the oldest invocation rows of any owner, those past the age cutoff, or, when more rows are over
   * the size limit than past the age, the oldest rows overall. Returns how many.
   */
  pruneInvocations(prune: FunctionInvocationPrune): Promise<number>;
}

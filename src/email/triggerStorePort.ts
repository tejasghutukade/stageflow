import type { OwnerScope } from "../owner/ownerScope.js";
import type { EmailReceivedEvent } from "./port.js";

export type EmailTriggerRule = {
  triggerId: string;
  version: number;
  activeAfter: string;
  enabled: boolean;
  accountId: string;
  folder: string;
  from?: string;
  subjectContains?: string;
  pipeline: string;
  task: { id: string; goal: string; context?: string; constraints?: string; checkout?: string };
  revision?: string;
  channel?: string;
  includeBody: boolean;
  bodyLimit: number;
};

export type EmailDispatch = {
  dispatchKey: string; eventId: string; triggerId: string; ruleVersion: number;
  accountId: string; status: "pending" | "started" | "failed" | "suspended";
  runId?: string; code?: string;
  attempts?: number; retryAt?: string; completedAt?: string;
};

export type StoredEmailDispatch = EmailDispatch & {
  event: EmailReceivedEvent;
  rule: EmailTriggerRule;
  accountRevision?: string;
};

export type EmailEvaluation = {
  eventId: string;
  detectedAt: string;
  dispatches: StoredEmailDispatch[];
};

/**
 * Email trigger rules, evaluation receipts, dispatches and handled dispatch keys. Every call takes the owner
 * first and sees only that owner's rows. A dispatch key that is stored or handled is never added again.
 */
export interface EmailTriggerStorePort {
  /** Ordered by trigger id. */
  listRules(owner: OwnerScope): Promise<EmailTriggerRule[]>;
  getRule(owner: OwnerScope, triggerId: string): Promise<EmailTriggerRule | undefined>;
  putRule(owner: OwnerScope, rule: EmailTriggerRule): Promise<void>;
  deleteRule(owner: OwnerScope, triggerId: string): Promise<void>;
  hasEvaluation(owner: OwnerScope, eventId: string): Promise<boolean>;
  /**
   * Atomically records the evaluation and adds its dispatches. Returns false, and writes nothing, when the
   * event id is already recorded.
   */
  recordEvaluation(owner: OwnerScope, evaluation: EmailEvaluation): Promise<boolean>;
  /** Atomically adds dispatches without an evaluation (replay). */
  addDispatches(owner: OwnerScope, dispatches: StoredEmailDispatch[]): Promise<void>;
  /** In the order they were added; saving a stored dispatch keeps its place. */
  listDispatches(owner: OwnerScope): Promise<StoredEmailDispatch[]>;
  getDispatch(owner: OwnerScope, dispatchKey: string): Promise<StoredEmailDispatch | undefined>;
  saveDispatch(owner: OwnerScope, dispatch: StoredEmailDispatch): Promise<void>;
  /** Whether the key belonged to a dispatch that was retired. */
  isHandled(owner: OwnerScope, dispatchKey: string): Promise<boolean>;
  /** Atomically marks the keys handled and removes their dispatches. */
  retireDispatches(owner: OwnerScope, dispatchKeys: string[]): Promise<void>;
}

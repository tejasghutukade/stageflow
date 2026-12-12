import type { OwnerScope } from "../owner/ownerScope.js";

export type QueueEntry = {
  runId: string;
  projectRoot: string;
  callerId: string | null;
  createdAt: string;
};

export type ClaimSkip = {
  projectRoots?: ReadonlySet<string>;
  callerIds?: ReadonlySet<string>;
};

export type ClaimedEntry = {
  entry: QueueEntry;
  owner: OwnerScope;
  leaseId: string;
};

export type ReleaseOutcome = "started" | "requeue_front" | "removed";

/**
 * Queue of admitted-but-waiting runs. Entries are served fairly across
 * `(owner, projectRoot)` keys (round-robin) and FIFO within a key. A claimed
 * entry is invisible to other claims until it is released or its lease expires,
 * and an expired lease puts the entry back at the front of its key.
 */
export interface RunQueue {
  enqueue(owner: OwnerScope, entry: QueueEntry): Promise<{ position: number }>;
  claim(input: {
    holderId: string;
    leaseMs: number;
    skip?: ClaimSkip;
  }): Promise<ClaimedEntry | undefined>;
  release(leaseId: string, outcome: ReleaseOutcome): Promise<void>;
  remove(owner: OwnerScope, runId: string): Promise<boolean>;
  position(owner: OwnerScope, runId: string): Promise<number | undefined>;
  size(): Promise<number>;
}

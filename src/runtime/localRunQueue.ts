import { randomUUID } from "node:crypto";
import { AdmissionQueue } from "./admissionQueue.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import type {
  ClaimedEntry,
  ClaimSkip,
  QueueEntry,
  ReleaseOutcome,
  RunQueue,
} from "./runQueue.js";

type KeyInfo = { owner: OwnerScope; projectRoot: string };

type Lease = {
  entry: QueueEntry;
  key: string;
  expiresAt: number;
};

function queueKey(owner: OwnerScope, projectRoot: string): string {
  return `${owner.id}\u0000${projectRoot}`;
}

/**
 * In-memory `RunQueue`: per-`(owner, projectRoot)` lists served round-robin
 * (today's `AdmissionQueue`). Lease expiry is evaluated against `now` on each
 * call, so no timer is needed.
 */
export class LocalRunQueue implements RunQueue {
  private readonly inner = new AdmissionQueue();
  private readonly keys = new Map<string, KeyInfo>();
  private readonly entryKeys = new Map<string, string>();
  private readonly leases = new Map<string, Lease>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  async enqueue(owner: OwnerScope, entry: QueueEntry): Promise<{ position: number }> {
    this.reap();
    const key = queueKey(owner, entry.projectRoot);
    this.keys.set(key, { owner, projectRoot: entry.projectRoot });
    this.entryKeys.set(entry.runId, key);
    const position = this.inner.enqueue(key, {
      runId: entry.runId,
      createdAt: entry.createdAt,
      callerId: entry.callerId,
    });
    return { position };
  }

  async claim(input: {
    holderId: string;
    leaseMs: number;
    skip?: ClaimSkip;
  }): Promise<ClaimedEntry | undefined> {
    this.reap();
    const skipRoots = input.skip?.projectRoots;
    const skipKeys =
      skipRoots === undefined || skipRoots.size === 0
        ? undefined
        : {
            has: (key: string) => {
              const info = this.keys.get(key);
              return info !== undefined && skipRoots.has(info.projectRoot);
            },
          };
    const next = this.inner.dequeueNext(skipKeys, input.skip?.callerIds);
    if (next === undefined) return undefined;
    const info = this.keys.get(next.projectRoot);
    if (info === undefined) return undefined;
    const entry: QueueEntry = {
      runId: next.entry.runId,
      projectRoot: info.projectRoot,
      callerId: next.entry.callerId ?? null,
      createdAt: next.entry.createdAt,
    };
    const leaseId = randomUUID();
    this.leases.set(leaseId, {
      entry,
      key: next.projectRoot,
      expiresAt: this.now() + input.leaseMs,
    });
    return { entry, owner: info.owner, leaseId };
  }

  async release(leaseId: string, outcome: ReleaseOutcome): Promise<void> {
    this.reap();
    const lease = this.leases.get(leaseId);
    if (lease === undefined) return;
    this.leases.delete(leaseId);
    if (outcome === "requeue_front") {
      this.putFront(lease);
      return;
    }
    this.forget(lease.entry.runId, lease.key);
  }

  async remove(owner: OwnerScope, runId: string): Promise<boolean> {
    this.reap();
    const key = this.entryKeys.get(runId);
    if (key === undefined || this.keys.get(key)?.owner.id !== owner.id) return false;
    for (const [leaseId, lease] of this.leases) {
      if (lease.entry.runId === runId) {
        this.leases.delete(leaseId);
        this.forget(runId, key);
        return true;
      }
    }
    const removed = this.inner.remove(runId);
    if (removed) this.forget(runId, key);
    return removed;
  }

  async position(owner: OwnerScope, runId: string): Promise<number | undefined> {
    this.reap();
    const key = this.entryKeys.get(runId);
    if (key === undefined || this.keys.get(key)?.owner.id !== owner.id) return undefined;
    return this.inner.positionOf(runId);
  }

  async size(): Promise<number> {
    this.reap();
    return this.inner.size;
  }

  private putFront(lease: Lease): void {
    this.inner.requeueFront(lease.key, {
      runId: lease.entry.runId,
      createdAt: lease.entry.createdAt,
      callerId: lease.entry.callerId,
    });
  }

  private forget(runId: string, key: string): void {
    this.entryKeys.delete(runId);
    const stillUsed = [...this.entryKeys.values()].includes(key);
    if (!stillUsed) this.keys.delete(key);
  }

  private reap(): void {
    if (this.leases.size === 0) return;
    const now = this.now();
    const expired = [...this.leases.entries()]
      .filter(([, lease]) => lease.expiresAt <= now)
      .sort((a, b) => b[1].expiresAt - a[1].expiresAt);
    for (const [leaseId, lease] of expired) {
      this.leases.delete(leaseId);
      this.putFront(lease);
    }
  }
}

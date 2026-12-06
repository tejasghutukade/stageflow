export type RetryStartGatePorts = {
  isCoordinatorActive: (runId: string) => boolean;
  raceTimeout: (promise: Promise<void>) => Promise<boolean>;
};

export class RetryStartGate {
  private readonly owner = new Map<string, string>();
  private readonly waiters = new Map<string, Set<() => void>>();

  constructor(private readonly ports: RetryStartGatePorts) {}

  claim(runId: string, stageId: string): boolean {
    const owner = this.owner.get(runId);
    if (owner !== undefined && owner !== stageId) return false;
    this.owner.set(runId, stageId);
    return true;
  }

  release(runId: string, stageId: string): void {
    if (this.owner.get(runId) !== stageId) return;
    this.owner.delete(runId);
    this.notifyWaiters(runId);
  }

  notifyWaiters(runId: string): void {
    const waiters = this.waiters.get(runId);
    if (waiters === undefined) return;
    this.waiters.delete(runId);
    for (const resolve of waiters) resolve();
  }

  async waitForCoordinatorOrOwnerRelease(runId: string): Promise<void> {
    if (this.ports.isCoordinatorActive(runId) || !this.owner.has(runId)) {
      return;
    }
    let onReady: (() => void) | undefined;
    const watched = new Promise<void>((resolve) => {
      const list = this.waiters.get(runId) ?? new Set();
      onReady = () => resolve();
      list.add(onReady);
      this.waiters.set(runId, list);
      if (this.ports.isCoordinatorActive(runId) || !this.owner.has(runId)) {
        resolve();
      }
    });
    try {
      await this.ports.raceTimeout(watched);
    } finally {
      if (onReady !== undefined) {
        const list = this.waiters.get(runId);
        if (list !== undefined) {
          list.delete(onReady);
          if (list.size === 0) this.waiters.delete(runId);
        }
      }
    }
  }
}

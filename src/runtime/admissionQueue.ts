export type AdmissionQueueEntry = {
  runId: string;
  createdAt: string;
  callerId?: string | null;
};

export class AdmissionQueue {
  private readonly byRoot = new Map<string, AdmissionQueueEntry[]>();
  private rrOrder: string[] = [];
  private rrIndex = 0;

  get size(): number {
    let n = 0;
    for (const list of this.byRoot.values()) n += list.length;
    return n;
  }

  clear(): void {
    this.byRoot.clear();
    this.rrOrder = [];
    this.rrIndex = 0;
  }

  enqueue(projectRoot: string, entry: AdmissionQueueEntry): number {
    let list = this.byRoot.get(projectRoot);
    if (list === undefined) {
      list = [];
      this.byRoot.set(projectRoot, list);
      this.rrOrder.push(projectRoot);
    }
    list.push(entry);
    return this.size;
  }

  requeueFront(projectRoot: string, entry: AdmissionQueueEntry): void {
    let list = this.byRoot.get(projectRoot);
    if (list === undefined) {
      list = [];
      this.byRoot.set(projectRoot, list);
      this.rrOrder.push(projectRoot);
    }
    list.unshift(entry);
  }

  remove(runId: string): boolean {
    for (const [root, list] of this.byRoot) {
      const idx = list.findIndex((e) => e.runId === runId);
      if (idx < 0) continue;
      list.splice(idx, 1);
      if (list.length === 0) {
        this.byRoot.delete(root);
        const orderIdx = this.rrOrder.indexOf(root);
        if (orderIdx >= 0) {
          this.rrOrder.splice(orderIdx, 1);
          if (this.rrOrder.length === 0) {
            this.rrIndex = 0;
          } else if (orderIdx < this.rrIndex) {
            this.rrIndex -= 1;
          } else if (this.rrIndex >= this.rrOrder.length) {
            this.rrIndex = 0;
          }
        }
      }
      return true;
    }
    return false;
  }

  positionOf(runId: string): number | undefined {
    let position = 0;
    const rootCount = this.rrOrder.length;
    if (rootCount === 0) return undefined;
    const heads = this.rrOrder.map((root) => ({
      root,
      list: this.byRoot.get(root) ?? [],
      i: 0,
    }));
    let rr = this.rrIndex % rootCount;
    let remaining = this.size;
    while (remaining > 0) {
      let advanced = false;
      for (let step = 0; step < rootCount; step++) {
        const slot = heads[(rr + step) % rootCount];
        if (slot === undefined || slot.i >= slot.list.length) continue;
        const entry = slot.list[slot.i];
        slot.i += 1;
        remaining -= 1;
        position += 1;
        advanced = true;
        if (entry?.runId === runId) return position;
        rr = (rr + step + 1) % rootCount;
        break;
      }
      if (!advanced) break;
    }
    return undefined;
  }

  dequeueNext(
    skipRoots?: { has(root: string): boolean },
    skipCallers?: ReadonlySet<string>,
  ): { projectRoot: string; entry: AdmissionQueueEntry } | undefined {
    if (this.rrOrder.length === 0) return undefined;
    const start = this.rrIndex % this.rrOrder.length;
    for (let step = 0; step < this.rrOrder.length; step++) {
      const idx = (start + step) % this.rrOrder.length;
      const root = this.rrOrder[idx];
      if (root === undefined) continue;
      if (skipRoots?.has(root)) continue;
      const list = this.byRoot.get(root);
      if (list === undefined || list.length === 0) continue;
      let pickIdx = 0;
      if (skipCallers !== undefined && skipCallers.size > 0) {
        pickIdx = list.findIndex((e) => {
          const c = e.callerId;
          if (c === undefined || c === null || c === "") return true;
          return !skipCallers.has(c.toLowerCase());
        });
        if (pickIdx < 0) continue;
      }
      const [entry] = list.splice(pickIdx, 1);
      if (entry === undefined) continue;
      if (list.length === 0) {
        this.byRoot.delete(root);
        this.rrOrder.splice(idx, 1);
        if (this.rrOrder.length === 0) {
          this.rrIndex = 0;
        } else {
          this.rrIndex = idx % this.rrOrder.length;
        }
      } else {
        this.rrIndex = (idx + 1) % this.rrOrder.length;
      }
      return { projectRoot: root, entry };
    }
    return undefined;
  }
}

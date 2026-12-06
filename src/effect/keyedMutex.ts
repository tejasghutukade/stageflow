import { Effect, Semaphore } from "effect";

type Entry = {
  readonly semaphore: Semaphore.Semaphore;
  holders: number;
};

export class KeyedMutex {
  private readonly entries = new Map<string, Entry>();

  withLock<A, E, R>(key: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
    return Effect.acquireUseRelease(
      Effect.sync(() => {
        let entry = this.entries.get(key);
        if (entry === undefined) {
          entry = { semaphore: Semaphore.makeUnsafe(1), holders: 0 };
          this.entries.set(key, entry);
        }
        entry.holders += 1;
        return entry;
      }),
      (entry) => entry.semaphore.withPermits(1)(effect),
      (entry) =>
        Effect.sync(() => {
          entry.holders -= 1;
          if (entry.holders === 0 && this.entries.get(key) === entry) {
            this.entries.delete(key);
          }
        }),
    );
  }

  get size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}

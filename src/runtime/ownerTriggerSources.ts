import type { OwnerScope } from "../owner/ownerScope.js";
import type { TimerRecord } from "../timers/timerStore.js";
import type { TriggerFireEvent, TriggerSourcePort } from "./triggerPort.js";

export type OwnerTriggerSourcesOptions<S extends TriggerSourcePort> = {
  /** Every owner whose triggers fire on this Host (`OwnerRoots.owners`). Read again on each `refresh`. */
  owners: () => Promise<OwnerScope[]>;
  /** One source for `owner`'s triggers, reading only the roots `owner` owns. */
  make: (owner: OwnerScope) => S;
  logError?: (message: string) => void;
};

/**
 * One trigger source per owner, so each owner's schedule, GitHub poll and email triggers fire in that owner's scope
 * from the roots it owns. A source keeps its timers under its own owner, so a timer is handed to the source of the
 * timer's owner. A plain local Host has one owner and so exactly one source, as before.
 */
export class OwnerTriggerSources<S extends TriggerSourcePort> {
  private readonly options: OwnerTriggerSourcesOptions<S>;
  private readonly logError: (message: string) => void;
  private readonly sources = new Map<string, S>();
  private onFire: ((event: TriggerFireEvent) => Promise<void>) | undefined;
  private refreshing: Promise<void> | undefined;

  constructor(options: OwnerTriggerSourcesOptions<S>) {
    this.options = options;
    this.logError = options.logError ?? ((message: string) => console.error(message));
  }

  async start(onFire: (event: TriggerFireEvent) => Promise<void>): Promise<void> {
    this.onFire = onFire;
    await this.refresh();
  }

  async stop(): Promise<void> {
    this.onFire = undefined;
    const sources = [...this.sources.values()];
    this.sources.clear();
    await Promise.all(sources.map((source) => source.stop()));
  }

  /** Read the owner list again: start a source for each new owner and stop those of owners no longer listed. */
  refresh(): Promise<void> {
    return (this.refreshing ??= this.doRefresh().finally(() => {
      this.refreshing = undefined;
    }));
  }

  private async doRefresh(): Promise<void> {
    const onFire = this.onFire;
    if (onFire === undefined) return;
    let owners: OwnerScope[];
    try {
      owners = await this.options.owners();
    } catch (err) {
      // Keep the sources already running rather than stop every owner's triggers on one failed read.
      this.logError(`trigger owners could not be read: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    const wanted = new Map(owners.map((owner) => [owner.id, owner]));
    for (const [id, source] of [...this.sources]) {
      if (wanted.has(id)) continue;
      this.sources.delete(id);
      await source.stop().catch(() => undefined);
    }
    for (const [id, owner] of wanted) {
      if (this.sources.has(id) || this.onFire === undefined) continue;
      const source = this.options.make(owner);
      this.sources.set(id, source);
      try {
        await source.start(onFire);
      } catch (err) {
        // Forget it, so the next refresh starts that owner's source again.
        this.sources.delete(id);
        this.logError(`trigger source start failed for an owner: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  /** The source of `owner`, if that owner's triggers are served. */
  forOwner(owner: OwnerScope): S | undefined {
    return this.sources.get(owner.id);
  }

  /** The source that set `timer`: the one of the timer's owner. */
  forTimer(timer: TimerRecord): S | undefined {
    return this.forOwner(timer.owner);
  }

  all(): S[] {
    return [...this.sources.values()];
  }
}

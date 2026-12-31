import type { OperatorActor } from "../types/operatorActor.js";
import type { HostWorkRefusal } from "./hostWorkGate.js";

export type SchedulingHalt = {
  halted: boolean;
  hostShutdown: boolean;
  abandoned?: Map<string, { reason: string; actor?: OperatorActor }>;
  /** Set by an operator cancel, so the failures the scheduler records name who did it. */
  cancelled?: { actor?: OperatorActor };
  /** Live stages whose loop runs in the Host (`inprocess` mode); aborting one stops its session and its tool processes. */
  stageAborts?: Map<string, AbortController>;
};

export type WorkGatePorts = {
  hostRefusal: () => HostWorkRefusal | null;
};

export class WorkGate {
  private accepting = true;
  private shutdownStarted = false;
  private pausedForUpdate = false;
  private readonly updateHeldRuns = new Set<string>();
  private readonly shutdownListeners = new Set<() => void>();
  private readonly halts = new Map<string, SchedulingHalt>();

  constructor(private readonly ports: WorkGatePorts) {}

  get acceptingWork(): boolean {
    return this.accepting;
  }

  isAccepting(): boolean {
    return this.accepting && this.ports.hostRefusal() === null;
  }

  refuse(): HostWorkRefusal | null {
    const refused = this.ports.hostRefusal();
    if (refused) return refused;
    if (!this.accepting) {
      return { ok: false, reason: "Host is shutting down", status: 503, code: "shutting_down" };
    }
    return null;
  }

  onShutdown(listener: () => void): () => void {
    this.shutdownListeners.add(listener);
    return () => {
      this.shutdownListeners.delete(listener);
    };
  }

  stop(): void {
    this.shutdownStarted = true;
    const wasAccepting = this.accepting;
    this.accepting = false;
    if (wasAccepting) {
      for (const listener of [...this.shutdownListeners]) {
        try {
          listener();
        } catch {}
      }
    }
    this.haltAll();
  }

  pauseForUpdate(): void {
    this.pausedForUpdate = true;
    this.accepting = false;
    for (const [runId, halt] of this.halts) {
      if (!halt.halted) {
        halt.halted = true;
        halt.hostShutdown = true;
        this.updateHeldRuns.add(runId);
      }
    }
  }

  resumeAfterUpdate(): boolean {
    if (!this.pausedForUpdate || this.shutdownStarted) return false;
    this.pausedForUpdate = false;
    this.accepting = true;
    for (const runId of this.updateHeldRuns) {
      const halt = this.halts.get(runId);
      if (halt?.hostShutdown) {
        halt.halted = false;
        halt.hostShutdown = false;
      }
    }
    this.updateHeldRuns.clear();
    return true;
  }

  haltAll(): void {
    for (const halt of this.halts.values()) {
      halt.halted = true;
      halt.hostShutdown = true;
    }
  }

  haltFor(runId: string): SchedulingHalt | undefined {
    return this.halts.get(runId);
  }

  ensureHalt(runId: string): SchedulingHalt {
    let halt = this.halts.get(runId);
    if (halt === undefined) {
      halt = {
        halted: !this.accepting,
        hostShutdown: !this.accepting,
      };
      this.halts.set(runId, halt);
    }
    return halt;
  }

  dropHalt(runId: string): void {
    this.halts.delete(runId);
  }
}

/** The operator whose abandon or cancel is stopping this stage. */
export function stopActor(halt: Pick<SchedulingHalt, "abandoned" | "cancelled"> | undefined, stageId: string): OperatorActor | undefined {
  return halt?.abandoned?.get(stageId)?.actor ?? halt?.cancelled?.actor;
}

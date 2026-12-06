import type { PipelineRunResult } from "./pipelineRunner.js";

type QueuedDoneDeferred = {
  promise: Promise<PipelineRunResult>;
  resolve: (result: PipelineRunResult) => void;
};

export type QueuedDonePorts = {
  runDir: (runId: string) => string;
};

export class QueuedDoneRegistry {
  private readonly deferreds = new Map<string, QueuedDoneDeferred>();

  constructor(private readonly ports: QueuedDonePorts) {}

  ensure(runId: string): Promise<PipelineRunResult> {
    const existing = this.deferreds.get(runId);
    if (existing !== undefined) return existing.promise;
    let resolve!: (result: PipelineRunResult) => void;
    const promise = new Promise<PipelineRunResult>((res) => {
      resolve = res;
    });
    this.deferreds.set(runId, { promise, resolve });
    return promise;
  }

  resolve(runId: string, result: PipelineRunResult): void {
    const deferred = this.deferreds.get(runId);
    if (deferred === undefined) return;
    this.deferreds.delete(runId);
    deferred.resolve(result);
  }

  attach(runId: string, done: Promise<PipelineRunResult>): void {
    void done.then(
      (result) => this.resolve(runId, result),
      (err) =>
        this.resolve(runId, {
          ok: false,
          outcome: "failed",
          runDir: this.ports.runDir(runId),
          runId,
          reason: err instanceof Error ? err.message : String(err),
        }),
    );
  }
}

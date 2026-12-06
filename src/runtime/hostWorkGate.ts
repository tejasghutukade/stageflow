import { defineErrorTag } from "../effect/errorTag.js";
export type HostWorkBlock = "updating" | "shutdown";

export type HostWorkRefusal = {
  ok: false;
  status: 503;
  code: "host_updating" | "shutting_down";
  reason: string;
};

let block: HostWorkBlock | null = null;

export function hostWorkBlock(): HostWorkBlock | null {
  return block;
}

export function hostWorkRefusal(): HostWorkRefusal | null {
  if (block === "updating") {
    return { ok: false, status: 503, code: "host_updating", reason: "Host is updating" };
  }
  if (block === "shutdown") {
    return { ok: false, status: 503, code: "shutting_down", reason: "Host is shutting down" };
  }
  return null;
}

export function stopHostWork(reason: HostWorkBlock): void {
  if (block === "shutdown") return;
  block = reason;
}

export function resumeHostWorkAfterUpdate(): void {
  if (block === "updating") block = null;
}

export function resetHostWorkGateForTests(): void {
  block = null;
}

export class HostNotAcceptingError extends Error {
  declare readonly _tag: "HostNotAcceptingError";
  readonly status = 503;
  readonly code: HostWorkRefusal["code"];

  constructor(refusal: HostWorkRefusal) {
    super(refusal.reason);
    this.name = "HostNotAcceptingError";
    this.code = refusal.code;
  }
}

defineErrorTag(HostNotAcceptingError, "HostNotAcceptingError");

export function assertHostAcceptingWork(): void {
  const refusal = hostWorkRefusal();
  if (refusal) throw new HostNotAcceptingError(refusal);
}

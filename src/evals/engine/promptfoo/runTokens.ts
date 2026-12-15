import { createHash, randomBytes } from "node:crypto";
import { getRequestOwner } from "../../../owner/context.js";
import type { OwnerScope } from "../../../owner/ownerScope.js";
import type { EvalPlan, RunCaseRequest, RunCaseResult } from "../../types.js";

export type RunCaseHandler = (req: RunCaseRequest) => Promise<RunCaseResult>;

export type RunTokenBinding = {
  plan?: EvalPlan;
  runCase?: RunCaseHandler;
};

/** `owner`: the eval run's owner, whose work every callback with this token is. */
export type RunTokenEntry = { evalRunId: string; owner: OwnerScope; binding: RunTokenBinding };

function digest(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export class RunTokenRegistry {
  private readonly byDigest = new Map<string, RunTokenEntry>();
  private readonly byRun = new Map<string, string>();

  /** Issued while the eval run's work is in progress, so the token carries that run's owner. */
  issue(evalRunId: string, binding: RunTokenBinding = {}, owner: OwnerScope = getRequestOwner()): string {
    this.revoke(evalRunId);
    const token = randomBytes(32).toString("base64url");
    const key = digest(token);
    this.byDigest.set(key, { evalRunId, owner, binding });
    this.byRun.set(evalRunId, key);
    return token;
  }

  verify(token: string | undefined): RunTokenEntry | undefined {
    if (token === undefined || token.length === 0) return undefined;
    return this.byDigest.get(digest(token));
  }

  revoke(evalRunId: string): void {
    const key = this.byRun.get(evalRunId);
    if (key === undefined) return;
    this.byRun.delete(evalRunId);
    this.byDigest.delete(key);
  }

  has(evalRunId: string): boolean {
    return this.byRun.has(evalRunId);
  }
}

export type BusyCode = "busy_capacity" | "busy_checkout" | "busy_caller_quota";

export type BusyExtras = {
  conflictingRunId?: string;
  conflictingCheckout?: string;
  scope?: "global" | "project" | "caller";
  project_root?: string;
  caller_id?: string;
  activeCount?: number;
  maxConcurrent?: number;
};

export type AdmissionInput = {
  checkout?: { key: string; heldBy: string | undefined; heldByProvisional: boolean };
  projectRoot: string;
  callerId: string | null | undefined;
  activeTotal: number;
  activeForProject: number;
  activeForCaller: number;
  queued: number;
  limits: {
    maxConcurrent: number;
    maxConcurrentPerProject?: number;
    callerQuota?: number;
    maxQueued: number;
  };
};

export type AdmissionDecision =
  | { action: "reserve" }
  | { action: "enqueue"; reason: "capacity" | "caller_quota" }
  | { action: "reject"; code: BusyCode; extras?: BusyExtras };

export function decideAdmission(input: AdmissionInput): AdmissionDecision {
  const { checkout, limits } = input;
  if (checkout?.heldBy !== undefined) {
    return {
      action: "reject",
      code: "busy_checkout",
      extras: {
        conflictingRunId: checkout.heldByProvisional ? undefined : checkout.heldBy,
        conflictingCheckout: checkout.key,
      },
    };
  }

  if (
    limits.maxConcurrentPerProject !== undefined &&
    input.activeForProject >= limits.maxConcurrentPerProject
  ) {
    return {
      action: "reject",
      code: "busy_capacity",
      extras: {
        scope: "project",
        project_root: input.projectRoot,
        activeCount: input.activeForProject,
        maxConcurrent: limits.maxConcurrentPerProject,
      },
    };
  }

  if (input.activeTotal < limits.maxConcurrent) {
    const { callerId } = input;
    if (
      limits.callerQuota !== undefined &&
      callerId !== undefined &&
      callerId !== null &&
      input.activeForCaller >= limits.callerQuota
    ) {
      if (input.queued < limits.maxQueued) {
        return { action: "enqueue", reason: "caller_quota" };
      }
      return {
        action: "reject",
        code: "busy_caller_quota",
        extras: {
          scope: "caller",
          caller_id: callerId,
          activeCount: input.activeForCaller,
          maxConcurrent: limits.callerQuota,
        },
      };
    }
    return { action: "reserve" };
  }

  if (input.queued < limits.maxQueued) {
    return { action: "enqueue", reason: "capacity" };
  }

  return { action: "reject", code: "busy_capacity", extras: { scope: "global" } };
}

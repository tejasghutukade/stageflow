import { describe, expect, it } from "vitest";
import { decideAdmission, type AdmissionInput } from "../src/runtime/admission.js";

function input(over: Partial<AdmissionInput> = {}, limits: Partial<AdmissionInput["limits"]> = {}): AdmissionInput {
  return {
    projectRoot: "/p",
    callerId: null,
    activeTotal: 0,
    activeForProject: 0,
    activeForCaller: 0,
    queued: 0,
    ...over,
    limits: { maxConcurrent: 3, maxQueued: 2, ...limits },
  };
}

describe("decideAdmission", () => {
  it("reserves when there is room", () => {
    expect(decideAdmission(input())).toEqual({ action: "reserve" });
  });

  it("rejects a held checkout first, naming the holder", () => {
    const decision = decideAdmission(
      input({
        checkout: { key: "k", heldBy: "run-1", heldByProvisional: false },
        activeTotal: 99,
        activeForProject: 99,
      }, { maxConcurrentPerProject: 1 }),
    );
    expect(decision).toEqual({
      action: "reject",
      code: "busy_checkout",
      extras: { conflictingRunId: "run-1", conflictingCheckout: "k" },
    });
  });

  it("hides a provisional holder id", () => {
    const decision = decideAdmission(
      input({ checkout: { key: "k", heldBy: "tmp", heldByProvisional: true } }),
    );
    expect(decision).toMatchObject({
      code: "busy_checkout",
      extras: { conflictingRunId: undefined, conflictingCheckout: "k" },
    });
  });

  it("lets a free checkout through", () => {
    expect(
      decideAdmission(input({ checkout: { key: "k", heldBy: undefined, heldByProvisional: false } })),
    ).toEqual({ action: "reserve" });
  });

  it("rejects a project at its limit even when the Host has room", () => {
    expect(decideAdmission(input({ activeForProject: 1 }, { maxConcurrentPerProject: 1 }))).toEqual({
      action: "reject",
      code: "busy_capacity",
      extras: { scope: "project", project_root: "/p", activeCount: 1, maxConcurrent: 1 },
    });
  });

  it("checks the project limit before the Host limit", () => {
    const decision = decideAdmission(
      input({ activeTotal: 3, activeForProject: 1 }, { maxConcurrentPerProject: 1 }),
    );
    expect(decision).toMatchObject({ code: "busy_capacity", extras: { scope: "project" } });
  });

  it("enqueues a caller at its quota", () => {
    expect(
      decideAdmission(input({ callerId: "alice", activeForCaller: 1 }, { callerQuota: 1 })),
    ).toEqual({ action: "enqueue", reason: "caller_quota" });
  });

  it("rejects a caller at its quota when the queue is full", () => {
    expect(
      decideAdmission(input({ callerId: "alice", activeForCaller: 1, queued: 2 }, { callerQuota: 1 })),
    ).toEqual({
      action: "reject",
      code: "busy_caller_quota",
      extras: { scope: "caller", caller_id: "alice", activeCount: 1, maxConcurrent: 1 },
    });
  });

  it("ignores a quota for a caller that has none", () => {
    expect(decideAdmission(input({ callerId: null, activeForCaller: 5 }, { callerQuota: 1 }))).toEqual({
      action: "reserve",
    });
  });

  it("applies the caller quota only while the Host has room", () => {
    expect(
      decideAdmission(input({ callerId: "alice", activeTotal: 3, activeForCaller: 1 }, { callerQuota: 1 })),
    ).toEqual({ action: "enqueue", reason: "capacity" });
  });

  it("enqueues at the Host limit while the queue has room", () => {
    expect(decideAdmission(input({ activeTotal: 3, queued: 1 }))).toEqual({
      action: "enqueue",
      reason: "capacity",
    });
  });

  it("rejects at the Host limit with a full queue", () => {
    expect(decideAdmission(input({ activeTotal: 3, queued: 2 }))).toEqual({
      action: "reject",
      code: "busy_capacity",
      extras: { scope: "global" },
    });
  });

  it("rejects at the Host limit when nothing may queue", () => {
    expect(decideAdmission(input({ activeTotal: 3 }, { maxQueued: 0 }))).toMatchObject({
      action: "reject",
      code: "busy_capacity",
    });
  });
});

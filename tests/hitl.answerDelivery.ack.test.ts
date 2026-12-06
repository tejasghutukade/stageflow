import { describe, expect, it, vi } from "vitest";
import {
  deliverOperatorAnswer,
  ResumeGuard,
  type AnswerDeliveryPorts,
  type AnswerResumeAdapterResult,
} from "../src/hitl/answerDelivery.js";

function ports(
  resume: () => Promise<AnswerResumeAdapterResult>,
  overrides: Partial<AnswerDeliveryPorts> = {},
): AnswerDeliveryPorts {
  return {
    store: {
      readRun: async () => ({ stages: [{ stage_id: "s", status: "waiting_for_input" }] }),
    } as unknown as AnswerDeliveryPorts["store"],
    hitl: {
      hasLiveWait: () => false,
      deliverAnswerPrefix: async () => ({ ok: true, mode: "restart" }),
    } as unknown as AnswerDeliveryPorts["hitl"],
    guard: new ResumeGuard(),
    executionMode: "process",
    resumeAckMs: 50,
    isRunActive: () => true,
    ensureResumeTracked: async () => ({ ok: true }),
    removeInsertedResume: () => undefined,
    notifyGateClosed: () => undefined,
    registerResumeUntrack: () => undefined,
    resumeViaSubprocess: resume,
    reconstructAndContinue: resume,
    ...overrides,
  };
}

const answer = { promptId: "q", kind: "free_text", text: "x" } as never;

describe("deliverOperatorAnswer acknowledgement", () => {
  it("returns ok before a slow resumed turn finishes and keeps the resume guard until it does", async () => {
    let finish!: (r: AnswerResumeAdapterResult) => void;
    const turn = new Promise<AnswerResumeAdapterResult>((resolve) => {
      finish = resolve;
    });
    const p = ports(() => turn);
    const started = Date.now();
    const result = await deliverOperatorAnswer(p, "r", "s", answer);
    expect(result).toEqual({ ok: true });
    expect(Date.now() - started).toBeLessThan(1000);

    const second = await deliverOperatorAnswer(p, "r", "s", answer);
    expect(second).toMatchObject({ ok: false, status: 409 });

    finish({ ok: true });
    await vi.waitFor(() => expect(p.guard.claim("r\0s")).toBe(true));
  });

  it("still reports a failure that arrives within the acknowledgement window", async () => {
    const p = ports(async () => ({ ok: false, reason: "boom" }));
    const result = await deliverOperatorAnswer(p, "r", "s", answer);
    expect(result).toMatchObject({ ok: false, status: 500, reason: "boom" });
  });

  it("still reports verification=failed_retrying that arrives within the window", async () => {
    const p = ports(async () => ({ ok: true, verification: "failed_retrying" }));
    const result = await deliverOperatorAnswer(p, "r", "s", answer);
    expect(result).toEqual({ ok: true, verification: "failed_retrying" });
  });
});

import { describe, expect, it } from "vitest";
import { formatActivityDescription, formatActivityLabel } from "./activityCopy";

describe("formatActivityLabel", () => {
  it("labels Q&A and lifecycle events", () => {
    expect(formatActivityLabel({ event: "operator_prompt" })).toBe("Operator prompt");
    expect(formatActivityLabel({ event: "operator_answer" })).toBe("Operator answer");
    expect(formatActivityLabel({ event: "started" })).toBe("Stage started");
  });

  it("describes a remapped model", () => {
    const event = { event: "model_remapped", authored: "openrouter/tencent/hy4", resolved: "tencent/hy4-preview" };
    expect(formatActivityLabel(event)).toBe("Model remapped");
    expect(formatActivityDescription(event)).toBe("openrouter/tencent/hy4 → tencent/hy4-preview");
  });

  it("labels a turn retried after a Host restart", () => {
    expect(formatActivityLabel({ event: "turn_retried_after_restart", from: "last_message" })).toBe(
      "Turn retried after Host restart",
    );
    expect(formatActivityLabel({ event: "turn_retried_after_restart", from: "tool_call" })).toBe(
      "Open tool call closed after Host restart",
    );
    expect(formatActivityLabel({ event: "turn_retried_after_restart", from: "start" })).toBe(
      "Attempt restarted after Host restart",
    );
  });

  it("describes context compaction", () => {
    const event = {
      event: "context_compacted",
      tokensBefore: 148200,
      tokensAfter: 31000,
      summaryChars: 3100,
      costUsd: 0.004,
    };
    expect(formatActivityLabel(event)).toBe("Context compacted");
    expect(formatActivityDescription(event)).toBe("148.2k -> 31k tokens, summary 3.1k chars, $0.004");
  });
});

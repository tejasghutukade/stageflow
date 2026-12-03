import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { runEffect } from "../src/effect/runEffect.js";

class CodedError extends Error {
  readonly code = "CODED";

  constructor() {
    super("CODED");
    this.name = "CodedError";
  }
}

describe("effect bridge", () => {
  it("rethrows an Error subclass as the same instance", async () => {
    const error = new CodedError();
    await expect(runEffect(Effect.fail(error))).rejects.toBe(error);
  });

  it("wraps a string failure in an Error", async () => {
    try {
      await runEffect(Effect.fail("code"));
      expect.fail("expected the effect to reject");
    } catch (error) {
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBe("code");
      expect((error as Error).message).toBe("code");
    }
  });

  it("rejects when the effect is interrupted", async () => {
    await expect(runEffect(Effect.interrupt)).rejects.toBeInstanceOf(Error);
  });
});

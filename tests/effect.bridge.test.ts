import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { defineErrorTag, isTagged, toUntypedFailure, UntypedFailure } from "../src/effect/errorTag.js";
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

  it("defineErrorTag adds a non-enumerable _tag and keeps the class shape", async () => {
    class TaggedCoded extends Error {
      declare readonly _tag: "TaggedCoded";
      readonly code = "TAGGED";

      constructor() {
        super("TAGGED");
        this.name = "TaggedCoded";
      }
    }
    defineErrorTag(TaggedCoded, "TaggedCoded");
    const error = new TaggedCoded();
    expect(error._tag).toBe("TaggedCoded");
    expect(Object.keys(error)).not.toContain("_tag");
    expect(JSON.stringify(error)).toBe('{"code":"TAGGED","name":"TaggedCoded"}');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("TaggedCoded");
    expect(error.message).toBe("TAGGED");
    expect(isTagged(error, "TaggedCoded")).toBe(true);
    expect(isTagged(error, "Other")).toBe(false);
    expect(isTagged("TaggedCoded", "TaggedCoded")).toBe(false);
    await expect(runEffect(Effect.fail(error))).rejects.toBe(error);
  });

  it("toUntypedFailure returns an Error as the same instance", async () => {
    const error = new CodedError();
    expect(toUntypedFailure(error)).toBe(error);
    await expect(runEffect(Effect.fail(toUntypedFailure(error)))).rejects.toBe(error);
  });

  it("toUntypedFailure wraps a non-Error with the plain Error shape", async () => {
    const failure = toUntypedFailure("boom");
    expect(failure).toBeInstanceOf(UntypedFailure);
    expect(failure).toBeInstanceOf(Error);
    expect(failure._tag).toBe("UntypedFailure");
    expect(failure.name).toBe("Error");
    expect(failure.message).toBe("boom");
    await expect(runEffect(Effect.fail(failure))).rejects.toBe(failure);
    expect(toUntypedFailure(42).message).toBe("42");
  });
});

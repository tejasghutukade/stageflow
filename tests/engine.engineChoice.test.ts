import { describe, expect, it } from "vitest";
import { engineFromEnv } from "../src/runtime/engineChoice.js";

describe("engineFromEnv", () => {
  it("selects next only for the exact value", () => {
    expect(engineFromEnv({})).toBe("current");
    expect(engineFromEnv({ SF_ENGINE: undefined })).toBe("current");
    expect(engineFromEnv({ SF_ENGINE: "" })).toBe("current");
    expect(engineFromEnv({ SF_ENGINE: "current" })).toBe("current");
    expect(engineFromEnv({ SF_ENGINE: "NEXT" })).toBe("current");
    expect(engineFromEnv({ SF_ENGINE: "next " })).toBe("next");
    expect(engineFromEnv({ SF_ENGINE: "next" })).toBe("next");
  });
});

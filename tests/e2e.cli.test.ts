import { describe, expect, it } from "vitest";
import { parseOptions, readKey, selectScenarios, UsageError } from "../e2e/lib/cli.js";
import { buildRunArgs, freeGbFromDf } from "../e2e/lib/docker.js";
import { assertKeyUsable } from "../e2e/lib/openrouter.js";
import { SCENARIOS } from "../e2e/scenarios/index.js";

const ids = (suite: "boot" | "smoke" | "full", only: string[] = []) =>
  selectScenarios(SCENARIOS, { suite, only }).map((s) => s.id);

describe("options", () => {
  it("runs the full suite by default", () => {
    expect(parseOptions([]).suite).toBe("full");
  });

  it("rejects unknown flags, suites and scenarios", () => {
    expect(() => parseOptions(["--nope"])).toThrow(UsageError);
    expect(() => parseOptions(["--suite", "huge"])).toThrow(UsageError);
    expect(() => ids("full", ["nope"])).toThrow(UsageError);
  });

  it("keeps the boot suite free of model scenarios and adds the canary to any selection that needs one", () => {
    const tiers = (suite: "boot" | "smoke") => selectScenarios(SCENARIOS, { suite, only: [] }).map((s) => s.tier);
    expect(Math.max(...tiers("boot"))).toBe(0);
    expect(Math.max(...tiers("smoke"))).toBe(1);
    expect(ids("smoke")).toContain("canary");
    expect(ids("full", ["memory-across-runs"])).toEqual(["canary", "memory-across-runs"]);
  });

  it("names both accepted variables when the key is missing", () => {
    expect(() => readKey({})).toThrow(/OPENROUTER_API_KEY.*STAGEFLOW_PROVIDER_OPENROUTER_API_KEY/);
    expect(readKey({ STAGEFLOW_PROVIDER_OPENROUTER_API_KEY: "k" })).toBe("k");
  });

  it("refuses a key without a credit limit", () => {
    expect(() => assertKeyUsable({ usage: 0, limit_remaining: null })).toThrow(/no credit limit/);
    expect(() => assertKeyUsable({ usage: 1, limit_remaining: 4 })).not.toThrow();
  });
});

describe("disk check", () => {
  it("reads the available column of df", () => {
    const df = "Filesystem 1024-blocks Used Available Capacity Mounted on\noverlay 61255492 52428800 6291456 90% /";
    expect(freeGbFromDf(df)).toBeCloseTo(6);
  });
});

describe("buildRunArgs", () => {
  it("passes secrets by name and publishes an ephemeral loopback port", () => {
    const args = buildRunArgs({
      name: "n",
      volume: "v",
      image: "i",
      secretEnvNames: ["STAGEFLOW_PROVIDER_OPENROUTER_API_KEY"],
      env: {},
    });
    expect(args).toContain("STAGEFLOW_PROVIDER_OPENROUTER_API_KEY");
    expect(args.join(" ")).not.toContain("STAGEFLOW_PROVIDER_OPENROUTER_API_KEY=");
    expect(args).toContain("127.0.0.1:0:3847");
    expect(args[0]).toBe("create");
  });
});

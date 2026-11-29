import { describe, expect, it } from "vitest";
import { runUpdateCommand, UPDATE_USAGE } from "../src/cli/updateCommand.js";
import { updateCheckExitCode } from "../src/update/updateService.js";
import type { UpdateStatus } from "../src/update/statusTypes.js";

describe("sf update --check", () => {
  it("prints usage", async () => {
    const lines: string[] = [];
    const code = await runUpdateCommand(["--help"], (line) => lines.push(line));
    expect(code).toBe(0);
    expect(lines.join("\n")).toContain(UPDATE_USAGE.trim().split("\n")[0]);
  });

  it("maps exit codes from status", () => {
    const upToDate: UpdateStatus = {
      current: "1.0.0",
      latest: "1.0.0",
      available: false,
      kind: null,
      skipped: false,
      installMethod: "npm-global",
      capability: { kind: "auto" },
      nodeOk: true,
      enginesNode: null,
      nodeUnsupportedReason: null,
      releases: [],
      checkedAt: null,
      lastCheckError: null,
      checksEnabled: true,
      checksDisabledReason: null,
      apply: null,
      lastOutcome: null,
    };
    expect(updateCheckExitCode(upToDate)).toBe(0);
    expect(updateCheckExitCode({ ...upToDate, available: true, latest: "1.0.1" })).toBe(10);
    expect(updateCheckExitCode({ ...upToDate, checksEnabled: false, checksDisabledReason: "env" })).toBe(11);
    expect(updateCheckExitCode({ ...upToDate, lastCheckError: "update_check_failed" })).toBe(1);
  });
});
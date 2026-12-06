import { describe, expect, it } from "vitest";
import { runRestoreCommand } from "../src/cli/restoreCommand.js";

function capture() {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    stdout,
    stderr,
    io: {
      log: (line: string) => {
        stdout.push(line);
      },
      error: (line: string) => {
        stderr.push(line);
      },
    },
  };
}

describe("sf restore refusal output", () => {
  it("--json without a file prints a JSON error and exits 1", async () => {
    const cap = capture();
    const code = await runRestoreCommand(["--json"], { io: cap.io, probe: async () => "down" });
    expect(code).toBe(1);
    expect(cap.stderr).toEqual([]);
    const body = JSON.parse(cap.stdout.join("\n")) as { ok: boolean; code: string; error: string };
    expect(body).toEqual({ ok: false, error: "Missing <file>", code: "restore_file_missing" });
  });

  it("without --json a missing file keeps the usage text", async () => {
    const cap = capture();
    const code = await runRestoreCommand([], { io: cap.io, probe: async () => "down" });
    expect(code).toBe(1);
    expect(cap.stdout).toEqual([]);
    expect(cap.stderr.join("\n")).toContain("Usage:");
  });

  it("--json prints one JSON error with the code once", async () => {
    const cap = capture();
    const code = await runRestoreCommand(["/tmp/none.tar.gz", "--json"], {
      io: cap.io,
      probe: async () => "up",
    });
    expect(code).toBe(1);
    expect(cap.stderr).toEqual([]);
    const body = JSON.parse(cap.stdout.join("\n")) as { ok: boolean; code: string; error: string };
    expect(body.ok).toBe(false);
    expect(body.code).toBe("restore_host_live");
    expect(body.error).not.toContain("restore_host_live");
  });

  it("human output repeats the code only once", async () => {
    const cap = capture();
    const code = await runRestoreCommand(["/tmp/none.tar.gz"], {
      io: cap.io,
      probe: async () => "up",
    });
    expect(code).toBe(1);
    expect(cap.stdout).toEqual([]);
    const text = cap.stderr.join("\n");
    expect(text.match(/restore_host_live/g)?.length).toBe(1);
  });
});

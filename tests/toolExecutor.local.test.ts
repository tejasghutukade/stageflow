import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { SHELL_COMMAND_ENV_VAR, type ShellConfig } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { localExecutorFor } from "./helpers/toolExecutors.js";

const shell = vi.hoisted(() => ({ config: undefined as ShellConfig | undefined }));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, getShellConfig: () => shell.config ?? actual.getShellConfig() };
});

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "sf-local-executor-"));
});

afterEach(async () => {
  shell.config = undefined;
  await rm(dir, { recursive: true, force: true });
});

async function waitForPid(file: string): Promise<number> {
  for (let i = 0; i < 200; i += 1) {
    const text = await readFile(file, "utf8").catch(() => "");
    if (text.trim().length > 0) return Number(text.trim());
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("pid file never written");
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("local tool executor files", () => {
  it("writes, reads, creates directories and checks access", async () => {
    const executor = localExecutorFor(dir);
    expect(executor.kind).toBe("host");
    expect(executor.workspace.root).toBe(dir);
    const nested = path.join(dir, "a", "b");
    await executor.mkdir(nested);
    await executor.mkdir(nested);
    const file = path.join(nested, "note.txt");
    await executor.writeFile(file, "héllo\n");
    expect((await executor.readFile(file)).toString("utf8")).toBe("héllo\n");
    expect(await readFile(file, "utf8")).toBe("héllo\n");
    await expect(executor.access(file)).resolves.toBeUndefined();
    await expect(executor.access(file, "readwrite")).resolves.toBeUndefined();
  });

  it("rejects like fs when a path is missing", async () => {
    const executor = localExecutorFor(dir);
    await expect(executor.access(path.join(dir, "nope"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(executor.readFile(path.join(dir, "nope"))).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("local tool executor exec", () => {
  it("runs in the workspace root and keeps stdout, stderr and the exit code apart", async () => {
    const executor = localExecutorFor(dir);
    const result = await executor.exec({ command: "pwd; echo oops >&2; exit 3" });
    expect(result.exitCode).toBe(3);
    expect(result.stdout.trim()).toBe(await realpath(dir));
    expect(result.stderr).toBe("oops\n");
  });

  it("honours an explicit cwd", async () => {
    const executor = localExecutorFor(dir);
    await executor.mkdir(path.join(dir, "sub"));
    const result = await executor.exec({ command: "basename \"$PWD\"", cwd: path.join(dir, "sub") });
    expect(result.stdout.trim()).toBe("sub");
  });

  it("applies the spawn hook to every command", async () => {
    const executor = localExecutorFor(dir, (context) => ({
      ...context,
      env: { ...context.env, SF_TEST_BROWSER: "from-hook" },
    }));
    for (const command of ["printf %s \"$SF_TEST_BROWSER\"", "printf %s \"$SF_TEST_BROWSER\"; true"]) {
      const result = await executor.exec({ command });
      expect(result.stdout).toBe("from-hook");
    }
  });

  it("starts from the given env instead of the default and still applies the hook", async () => {
    const executor = localExecutorFor(dir, (context) => ({
      ...context,
      env: { ...context.env, SF_HOOKED: "2" },
    }));
    const result = await executor.exec({
      command: "printf '%s|%s' \"$SF_BASE\" \"$SF_HOOKED\"",
      env: { PATH: process.env.PATH, SF_BASE: "1" },
    });
    expect(result.stdout).toBe("1|2");
  });

  it("streams output through onData and returns it only there", async () => {
    const executor = localExecutorFor(dir);
    const chunks: string[] = [];
    const result = await executor.exec({
      command: "echo out; echo err >&2",
      onData: (chunk) => chunks.push(chunk.toString("utf8")),
    });
    expect(chunks.join("").split("\n").filter(Boolean).sort()).toEqual(["err", "out"]);
    expect(result).toEqual({ stdout: "", stderr: "", exitCode: 0 });
  });

  it("kills the command when the signal aborts", async () => {
    const executor = localExecutorFor(dir);
    const pidFile = path.join(dir, "pid");
    const controller = new AbortController();
    const pending = executor.exec({
      command: `echo $$ > ${pidFile}; sleep 30`,
      signal: controller.signal,
    });
    for (let i = 0; i < 100; i += 1) {
      if (await readFile(pidFile, "utf8").then((text) => text.trim().length > 0, () => false)) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    expect(alive(pid)).toBe(true);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ message: "aborted", code: "aborted" });
    for (let i = 0; i < 100 && alive(pid); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(alive(pid)).toBe(false);
  });

  it("rejects at once when the signal is already aborted", async () => {
    const executor = localExecutorFor(dir);
    const controller = new AbortController();
    controller.abort();
    await expect(executor.exec({ command: "touch ran", signal: controller.signal })).rejects.toMatchObject({
      code: "aborted",
    });
    await expect(readFile(path.join(dir, "ran"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("kills the command and fails with a timeout error when the deadline passes", async () => {
    const executor = localExecutorFor(dir);
    const pidFile = path.join(dir, "pid");
    await expect(
      executor.exec({ command: `echo $$ > ${pidFile}; sleep 30`, timeoutMs: 300 }),
    ).rejects.toMatchObject({ code: "timeout", message: "timeout:0.3" });
    const pid = await waitForPid(pidFile);
    for (let i = 0; i < 100 && alive(pid); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(alive(pid)).toBe(false);
  });

  it("fails with an output-limit error and kills the command when stdout passes 8 MiB", async () => {
    const executor = localExecutorFor(dir);
    await expect(executor.exec({ command: "head -c 9000000 /dev/zero | tr '\\0' x" })).rejects.toThrow(
      "stdout maxBuffer length exceeded",
    );
    await expect(executor.exec({ command: "head -c 9000000 /dev/zero | tr '\\0' x >&2" })).rejects.toThrow(
      "stderr maxBuffer length exceeded",
    );
  });

  it("does not wait for a background process that holds the pipes open", async () => {
    const executor = localExecutorFor(dir);
    const started = Date.now();
    const result = await executor.exec({ command: "(sleep 5 &) ; echo done" });
    expect(result.stdout).toBe("done\n");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("fails clearly when the working directory is missing", async () => {
    const executor = localExecutorFor(path.join(dir, "gone"));
    await expect(executor.exec({ command: "true" })).rejects.toThrow(/^Working directory does not exist: /);
  });

  it("reports a command killed by a signal with a shell-style exit code", async () => {
    const executor = localExecutorFor(dir);
    const result = await executor.exec({ command: "kill -9 $$" });
    expect(result.exitCode).toBe(137);
  });
});

describe("how the command reaches the shell", () => {
  const command = "printf '%s' \"a  b\"; exit 3";

  it.each<[string, ShellConfig]>([
    ["as an argument", { shell: "/bin/bash", args: ["-c"] }],
    ["on stdin", { shell: "/bin/bash", args: ["-s"], commandTransport: "stdin" }],
    // Git Bash on Windows: the arguments hold a fixed runner that evaluates this variable.
    ["in the environment", { shell: "/bin/bash", args: ["-c", `eval -- "$${SHELL_COMMAND_ENV_VAR}"`], commandTransport: "env" }],
  ])("runs the same command %s", async (_name, config) => {
    shell.config = config;
    expect(await localExecutorFor(dir).exec({ command })).toMatchObject({ stdout: "a  b", exitCode: 3 });
  });
});

import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { containerExecutorFor } from "./helpers/toolExecutors.js";

const argvLogDocker = fileURLToPath(new URL("./fixtures/argvLogDocker.mjs", import.meta.url));

let dir: string;
let logFile: string;
const previousLog = process.env.ARGV_LOG_FILE;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "sf-container-executor-"));
  logFile = path.join(dir, "argv.log");
  process.env.ARGV_LOG_FILE = logFile;
});

afterEach(async () => {
  if (previousLog === undefined) delete process.env.ARGV_LOG_FILE;
  else process.env.ARGV_LOG_FILE = previousLog;
  await rm(dir, { recursive: true, force: true });
});

async function argvs(): Promise<string[][]> {
  const text = await readFile(logFile, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string[]);
}

const READ_COMMAND = (file: string) =>
  `if [ ! -f '${file}' ]; then echo "No such file: ${file}" >&2; exit 1; fi; base64 < '${file}'`;

describe("container tool executor docker argv", () => {
  it("reads a file with the same docker exec the sandbox always used", async () => {
    const executor = containerExecutorFor({ containerName: "box", dockerBin: argvLogDocker });
    expect(executor.kind).toBe("container");
    expect(executor.workspace.root).toBe("/workspace");
    const buffer = await executor.readFile("/workspace/work/a.txt");
    expect(buffer.toString("utf8")).toBe("hello world\n");
    expect(await argvs()).toEqual([
      ["exec", "-w", "/workspace", "box", "bash", "-c", READ_COMMAND("/workspace/work/a.txt")],
    ]);
  });

  it("makes a directory and copies a file in", async () => {
    const executor = containerExecutorFor({ containerName: "box", dockerBin: argvLogDocker });
    await executor.mkdir("/workspace/work");
    await executor.writeFile("/workspace/work/a.txt", "x");
    const calls = await argvs();
    expect(calls[0]).toEqual(["exec", "-w", "/workspace", "box", "bash", "-c", "mkdir -p -- '/workspace/work'"]);
    expect(calls[1]?.slice(0, 1)).toEqual(["cp"]);
    expect(calls[1]?.[1]).toMatch(/sf-sandbox-write-[^/]+\/payload$/);
    expect(calls[1]?.[2]).toBe("box:/workspace/work/a.txt");
    expect(calls).toHaveLength(2);
  });

  it("runs a command with a timeout and no env", async () => {
    const executor = containerExecutorFor({ containerName: "box", dockerBin: argvLogDocker });
    await executor.exec({ command: "echo hi", timeoutMs: 5000 });
    // A timed command records its pid so a timeout can stop it inside the container.
    const [call] = await argvs();
    expect(call?.slice(0, 6)).toEqual(["exec", "-w", "/workspace", "box", "sh", "-c"]);
    expect(call?.[6]).toMatch(/echo \$\$ > \/tmp\/sf-proc-[0-9a-f-]+\.pid; exec "\$@"/);
    expect(call?.slice(7)).toEqual(["sh", "bash", "-c", "echo hi"]);
  });

  it("passes the shell env by name and prepends the browser preamble", async () => {
    const executor = containerExecutorFor({
      containerName: "box",
      dockerBin: argvLogDocker,
      shellEnv: { AGENT_BROWSER_CDP: "ws://remote:1", AGENT_BROWSER_CONFIG: "/tmp/sf-agent-browser/empty.json" },
    });
    await executor.exec({ command: "echo hi" });
    const [call] = await argvs();
    expect(call?.slice(0, 7)).toEqual([
      "exec", "-e", "AGENT_BROWSER_CDP", "-e", "AGENT_BROWSER_CONFIG", "-w", "/workspace",
    ]);
    expect(call?.slice(7, 11)).toEqual(["box", "bash", "-c", expect.stringContaining("agent-browser()")]);
    expect(call?.at(-1)?.endsWith("echo hi")).toBe(true);
    expect(JSON.stringify(call)).not.toContain("ws://remote:1");
  });

  it("does not give file operations the shell env", async () => {
    const executor = containerExecutorFor({
      containerName: "box",
      dockerBin: argvLogDocker,
      shellEnv: { AGENT_BROWSER_CONFIG: "/tmp/sf-agent-browser/empty.json" },
    });
    await executor.readFile("/workspace/a.txt");
    expect(await argvs()).toEqual([
      ["exec", "-w", "/workspace", "box", "bash", "-c", READ_COMMAND("/workspace/a.txt")],
    ]);
  });
});

describe("container tool executor with an injected execute", () => {
  it("sends every operation through execute with the container, docker binary and command", async () => {
    const execute = vi.fn().mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });
    const executor = containerExecutorFor({ containerName: "box", dockerBin: "dk", execute });
    await executor.exec({ command: "ls", timeoutMs: 100 });
    await executor.mkdir("/workspace/d");
    await executor.access("/workspace/d", "readwrite");
    expect(execute.mock.calls.map(([params]) => params)).toEqual([
      { containerName: "box", dockerBin: "dk", command: "ls", timeoutMs: 100 },
      { containerName: "box", dockerBin: "dk", command: "mkdir -p -- '/workspace/d'" },
      {
        containerName: "box",
        dockerBin: "dk",
        command: "test -r '/workspace/d' && test -w '/workspace/d'",
      },
    ]);
  });

  it("keeps the shell error text for a missing file and a failed mkdir", async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ stdout: "", stderr: "No such file: /workspace/x\n", exitCode: 1 })
      .mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 1 });
    const executor = containerExecutorFor({ containerName: "box", execute });
    await expect(executor.readFile("/workspace/x")).rejects.toThrow("No such file: /workspace/x");
    await expect(executor.mkdir("/workspace/y")).rejects.toThrow("failed to create /workspace/y");
  });

  it("rejects access like fs.access when the path is missing", async () => {
    const execute = vi.fn().mockResolvedValue({ stdout: "", stderr: "", exitCode: 1 });
    const executor = containerExecutorFor({ containerName: "box", execute });
    await expect(executor.access("/workspace/gone")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("runs a command in another directory with cd, and leaves the workspace root alone", async () => {
    const execute = vi.fn().mockResolvedValue({ stdout: "", stderr: "", exitCode: 0 });
    const executor = containerExecutorFor({ containerName: "box", execute });
    await executor.exec({ command: "ls", cwd: "/workspace/sub dir" });
    await executor.exec({ command: "ls", cwd: "/workspace" });
    expect(execute.mock.calls.map(([params]) => params.command)).toEqual(["cd '/workspace/sub dir' && ls", "ls"]);
  });

  it("tells a permission failure from a missing path in access", async () => {
    const execute = vi
      .fn()
      .mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 1 })
      .mockResolvedValueOnce({ stdout: "", stderr: "", exitCode: 0 });
    const executor = containerExecutorFor({ containerName: "box", execute });
    await expect(executor.access("/workspace/locked", "readwrite")).rejects.toMatchObject({ code: "EACCES" });
    expect(execute.mock.calls[0]?.[0].command).toBe("test -r '/workspace/locked' && test -w '/workspace/locked'");
  });

  it("streams a command's output through onData", async () => {
    const execute = vi.fn().mockResolvedValue({ stdout: "out", stderr: "err", exitCode: 2 });
    const executor = containerExecutorFor({ containerName: "box", execute });
    const chunks: string[] = [];
    const result = await executor.exec({ command: "x", onData: (chunk) => chunks.push(chunk.toString()) });
    expect(chunks).toEqual(["out", "err"]);
    expect(result.exitCode).toBe(2);
  });
});

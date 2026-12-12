import { execFileSync } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { createContainerToolExecutor } from "../src/toolExecutor/container.js";
import { createLocalToolExecutor } from "../src/toolExecutor/local.js";
import type { ToolExecutor, ToolProcess } from "../src/toolExecutor/types.js";

const fakeDockerBin = fileURLToPath(new URL("./fixtures/fakeSandboxDocker.mjs", import.meta.url));

function readAll(stream: NodeJS.ReadableStream): Promise<string> {
  return new Promise((resolve) => {
    let text = "";
    stream.on("data", (chunk: Buffer | string) => {
      text += chunk.toString();
    });
    stream.once("end", () => resolve(text));
  });
}

function hasSetsid(): boolean {
  try {
    execFileSync("setsid", ["-w", "true"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

type Subject = {
  name: string;
  executor: () => Promise<ToolExecutor>;
  /** The program path as the executor sees it. */
  sh: string;
};

const subjects: Subject[] = [
  {
    name: "local",
    sh: "/bin/sh",
    executor: async () => {
      const root = await mkdtemp(path.join(tmpdir(), "sf-spawn-local-"));
      return createLocalToolExecutor({ workspace: { owner: LOCAL_OWNER, id: "local", root } });
    },
  },
  {
    name: "container",
    sh: "sh",
    executor: async () =>
      createContainerToolExecutor({
        workspace: { owner: LOCAL_OWNER, id: "container", root: "/workspace" },
        containerName: `sf-spawn-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        dockerBin: fakeDockerBin,
      }),
  },
];

describe.skipIf(process.platform === "win32").each(subjects)("ToolExecutor.spawn ($name)", (subject) => {
  it("round-trips stdin to stdout", async () => {
    const executor = await subject.executor();
    const child: ToolProcess = executor.spawn({ command: "cat", args: [], env: { PATH: process.env.PATH } });
    const out = readAll(child.stdout);
    child.stdin.write("hello\n");
    child.stdin.write("world\n");
    child.stdin.end();
    expect(await out).toBe("hello\nworld\n");
    expect(await child.wait()).toMatchObject({ exitCode: 0 });
  });

  it("reports the exit code and stderr", async () => {
    const executor = await subject.executor();
    const child = executor.spawn({ command: subject.sh, args: ["-c", "echo oops >&2; exit 3"] });
    const err = readAll(child.stderr);
    child.stdin.end();
    expect(await child.wait()).toMatchObject({ exitCode: 3 });
    expect((await err).trim()).toBe("oops");
  });

  // The fake docker runs the container's processes on this machine; a group kill there needs `setsid`.
  it.skipIf(subject.name === "container" && !hasSetsid())("kills a running process and what it started", async () => {
    const executor = await subject.executor();
    const dir = await mkdtemp(path.join(tmpdir(), "sf-spawn-kill-"));
    const pidFile = path.join(dir, "sleeper.pid");
    const child = executor.spawn({
      command: subject.sh,
      args: ["-c", `sleep 30 & echo $! > ${pidFile}; wait`],
    });
    await vi.waitFor(async () => expect(Number(await readFile(pidFile, "utf8"))).toBeGreaterThan(0), {
      timeout: 5000,
    });
    const sleeper = Number(await readFile(pidFile, "utf8"));
    child.kill();
    const exit = await child.wait();
    expect(exit.exitCode === 0).toBe(false);
    await vi.waitFor(() => expect(pidAlive(sleeper)).toBe(false), { timeout: 5000 });
  });

  it("kills the process when its signal aborts", async () => {
    const executor = await subject.executor();
    const controller = new AbortController();
    const child = executor.spawn({ command: "cat", args: [], env: { PATH: process.env.PATH }, signal: controller.signal });
    controller.abort();
    const exit = await child.wait();
    expect(exit.exitCode === 0).toBe(false);
  });
});

describe.skipIf(process.platform === "win32")("ToolExecutor.spawn: a missing program", () => {
  it("local: reports the start error", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-spawn-missing-"));
    const executor = createLocalToolExecutor({ workspace: { owner: LOCAL_OWNER, id: "m", root } });
    const exit = await executor.spawn({ command: "/no/such/program-anywhere", args: [] }).wait();
    expect(exit.error?.code).toBe("ENOENT");
  });

  it("container: exits 127", async () => {
    const executor = createContainerToolExecutor({
      workspace: { owner: LOCAL_OWNER, id: "m", root: "/workspace" },
      containerName: `sf-spawn-missing-${Date.now()}`,
      dockerBin: fakeDockerBin,
    });
    const child = executor.spawn({ command: "no-such-program-anywhere", args: [] });
    child.stdin.end();
    expect(await child.wait()).toMatchObject({ exitCode: 127 });
  });
});

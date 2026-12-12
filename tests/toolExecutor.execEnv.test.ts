import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { withExecEnv } from "../src/toolExecutor/execEnv.js";
import { localExecutorFor } from "./helpers/toolExecutors.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "sf-exec-env-"));
});

afterEach(async () => {
  delete process.env.SF_TEST_HOST_ONLY;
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

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 100; i += 1) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

describe("withExecEnv", () => {
  it("runs every command with the curated environment, not the Host's", async () => {
    process.env.SF_TEST_HOST_ONLY = "host-secret";
    const executor = withExecEnv(localExecutorFor(dir), {
      PATH: process.env.PATH ?? "",
      DECLARED: "granted",
    });
    // Pi hands the executor an environment built from the Host's; the wrapper replaces it.
    const piEnv = { ...process.env, PI_SESSION_ID: "session-1", PI_MODEL: "m" };
    const result = await executor.exec({
      command: 'echo "[$SF_TEST_HOST_ONLY][$DECLARED][$PI_SESSION_ID][$HOME_IS_HOST]"',
      env: piEnv,
    });
    expect(result.stdout.trim()).toBe("[][granted][session-1][]");
  });

  it("applies when the caller passes no environment", async () => {
    process.env.SF_TEST_HOST_ONLY = "host-secret";
    const executor = withExecEnv(localExecutorFor(dir), { PATH: process.env.PATH ?? "" });
    const result = await executor.exec({ command: 'echo "[$SF_TEST_HOST_ONLY]"' });
    expect(result.stdout.trim()).toBe("[]");
  });
});

describe("local executor process groups", () => {
  it("kills a background process the command left behind", async () => {
    const executor = localExecutorFor(dir);
    const pidFile = path.join(dir, "bg.pid");
    await executor.exec({ command: `sleep 300 & echo $! > ${pidFile}` });
    const pid = await waitForPid(pidFile);
    expect(alive(pid)).toBe(true);
    executor.killProcessGroups();
    expect(await gone(pid)).toBe(true);
  });

  it("kills a running command's children when the signal aborts", async () => {
    const executor = localExecutorFor(dir);
    const pidFile = path.join(dir, "child.pid");
    const controller = new AbortController();
    const running = executor.exec({
      command: `sleep 300 & echo $! > ${pidFile}; wait`,
      signal: controller.signal,
    });
    const pid = await waitForPid(pidFile);
    controller.abort();
    await expect(running).rejects.toBeDefined();
    expect(await gone(pid)).toBe(true);
  });
});

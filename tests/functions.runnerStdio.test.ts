import { execFileSync } from "node:child_process";
import { mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeAll, describe, expect, vi } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { FunctionExecutor } from "../src/functions/executor.js";
import type { FunctionCapabilityRequest } from "../src/functions/protocol.js";
import { createFunctionRunnerLauncher, FunctionRuntimeUnavailableError } from "../src/functions/runnerLauncher.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { createLocalToolExecutor } from "../src/toolExecutor/local.js";
import type { ToolExecutor, ToolProcess, ToolSpawnInput } from "../src/toolExecutor/types.js";
import { fakeChild, launcher } from "./helpers/fakeFunctionRunner.js";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const READ_REPORT = `export default async function execute(context) {
  return { text: await context.artifacts.readText("report.md") };
}`;

function answerReads(seen: FunctionCapabilityRequest[]) {
  return async (_invocationId: string, request: FunctionCapabilityRequest) => {
    seen.push(request);
    return { type: "capability_result" as const, requestId: request.requestId, ok: true, value: "from the Host" };
  };
}

/** A Host executor that calls itself a container, so the launcher takes the bundle path. */
function containerLike(root: string): ToolExecutor & { spawned: ToolSpawnInput[]; writes: string[] } {
  const host = createLocalToolExecutor({ workspace: { owner: LOCAL_OWNER, id: "box", root } });
  const spawned: ToolSpawnInput[] = [];
  const writes: string[] = [];
  return {
    ...host,
    kind: "container",
    spawned,
    writes,
    writeFile: (file, content) => {
      writes.push(file);
      return host.writeFile(file, content);
    },
    spawn: (input) => {
      spawned.push(input);
      return host.spawn({ ...input, env: { PATH: process.env.PATH } });
    },
  };
}

describe.skipIf(process.platform === "win32")("function runner over stdio", () => {
  it("answers a capability request from the Host", async () => {
    const seen: FunctionCapabilityRequest[] = [];
    const executor = new FunctionExecutor({ onCapability: answerReads(seen) });
    const result = await executor.invoke({ invocationId: "cap", source: READ_REPORT, context: {} });
    expect(result).toMatchObject({ ok: true, value: { text: "from the Host" } });
    expect(seen).toMatchObject([{ type: "capability", op: "readText", root: "artifacts", path: "report.md" }]);
  });

  it("stops code that runs past its timeout", async () => {
    const executor = new FunctionExecutor();
    const result = await executor.invoke({
      invocationId: "loop",
      source: "export default function execute(){ while (true) {} }",
      context: {},
      timeoutMs: 1500,
    });
    expect(result).toMatchObject({ ok: false, code: "timeout" });
  });

  it("kills a runner that does not answer by the deadline", async () => {
    const child = fakeChild(4242);
    child.kill = () => {
      child.killed = true;
      child.emit("exit", null, "SIGKILL");
    };
    const executor = new FunctionExecutor({ launchRunner: launcher(() => child) });
    const result = await executor.invoke({
      invocationId: "silent",
      source: "export default function execute(){ return 1; }",
      context: {},
      timeoutMs: 20,
    });
    expect(child.killed).toBe(true);
    expect(result).toMatchObject({ ok: false, code: "killed", pid: 4242 });
  });
});

describe.skipIf(process.platform === "win32")("function runner in a container", () => {
  let bundlePath = "";

  beforeAll(async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "sf-runner-bundle-"));
    bundlePath = path.join(dir, "runner.bundle.mjs");
    execFileSync(process.execPath, [path.join(repoRoot, "scripts", "bundle-function-runner.mjs"), bundlePath]);
  }, 60_000);

  it("copies the bundle in once and runs it with the image's node through spawn", async () => {
    const box = containerLike(await mkdtemp(path.join(tmpdir(), "sf-runner-box-")));
    const containerDir = await mkdtemp(path.join(tmpdir(), "sf-runner-tmp-"));
    const seen: FunctionCapabilityRequest[] = [];
    const executor = new FunctionExecutor({
      launchRunner: createFunctionRunnerLauncher({ owner: LOCAL_OWNER, bundlePath, containerDir }),
      onCapability: answerReads(seen),
    });
    const first = await executor.invoke({ invocationId: "c1", source: READ_REPORT, context: {} }, box);
    const second = await executor.invoke({ invocationId: "c2", source: READ_REPORT, context: {} }, box);

    expect(first).toMatchObject({ ok: true, value: { text: "from the Host" }, wasmFile: "inline" });
    expect(second).toMatchObject({ ok: true, value: { text: "from the Host" } });
    expect(seen).toHaveLength(2);
    expect(box.spawned.map((input) => input.command)).toEqual(["node", "node"]);
    expect(box.writes).toHaveLength(1);
    expect(await readdir(containerDir)).toEqual([path.basename(box.spawned[0]!.args[0]!)]);
  });

  it("fails with runtime_unavailable when the image has no node", async () => {
    const box = containerLike(await mkdtemp(path.join(tmpdir(), "sf-runner-box-")));
    const executor = new FunctionExecutor({
      launchRunner: async () =>
        box.spawn({ command: "/bin/sh", args: ["-c", "echo 'sh: exec: node: not found' >&2; exit 127"] }),
    });
    const result = await executor.invoke({ invocationId: "no-node", source: READ_REPORT, context: {} }, box);
    expect(result).toMatchObject({ ok: false, code: "runtime_unavailable" });
    expect(result.message).toContain("node: not found");
  });

  it("fails with runtime_unavailable when there is no bundle to copy in", async () => {
    const box = containerLike(await mkdtemp(path.join(tmpdir(), "sf-runner-box-")));
    const executor = new FunctionExecutor({
      launchRunner: createFunctionRunnerLauncher({ owner: LOCAL_OWNER, bundlePath: path.join(tmpdir(), "no-such-runner.mjs") }),
    });
    const result = await executor.invoke({ invocationId: "no-bundle", source: READ_REPORT, context: {} }, box);
    expect(result).toMatchObject({ ok: false, code: "runtime_unavailable" });
    expect(box.spawned).toEqual([]);
  });
});

describe("function runner launch", () => {
  function deferred<T>() {
    let resolve: (value: T) => void = () => {};
    let reject: (error: unknown) => void = () => {};
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  it("cancels a call whose runner is still starting and kills the runner it later gets", async () => {
    const pending = deferred<ToolProcess>();
    const executor = new FunctionExecutor({ launchRunner: () => pending.promise });
    const call = executor.invoke({ invocationId: "cancel-launch", source: READ_REPORT, context: {} });
    await executor.cancel("cancel-launch");
    await expect(call).resolves.toMatchObject({ ok: false, code: "cancelled" });
    const child = fakeChild(7);
    pending.resolve(child);
    await vi.waitFor(() => expect(child.killed).toBe(true));
  });

  it("reports cancelled, not runtime_unavailable, when the launch fails after a cancel", async () => {
    const pending = deferred<ToolProcess>();
    const executor = new FunctionExecutor({ launchRunner: () => pending.promise });
    const call = executor.invoke({ invocationId: "cancel-fail", source: READ_REPORT, context: {} });
    const cancelled = executor.cancel("cancel-fail");
    pending.reject(new FunctionRuntimeUnavailableError("no node"));
    await cancelled;
    await expect(call).resolves.toMatchObject({ ok: false, code: "cancelled" });
  });

  it("gives up on a launch that outlasts the time limit and frees the slot", async () => {
    const pending = deferred<ToolProcess>();
    let launches = 0;
    const executor = new FunctionExecutor({
      launchRunner: () => {
        launches += 1;
        return launches === 1 ? pending.promise : createFunctionRunnerLauncher({ owner: LOCAL_OWNER })(undefined);
      },
    });
    await expect(
      executor.invoke({ invocationId: "stuck", source: READ_REPORT, context: {}, timeoutMs: 20 }),
    ).resolves.toMatchObject({ ok: false, code: "timeout" });
    const next = await executor.invoke({
      invocationId: "after-stuck",
      source: "export default function execute(){ return 1; }",
      context: {},
    });
    expect(next).toMatchObject({ ok: true, value: 1 });
  });
});

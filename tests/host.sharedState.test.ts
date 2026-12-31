import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { createChannelHost } from "../src/channels/host.js";
import { bindHostFunctionRuntime, createHostFunctionRuntime } from "../src/functions/hostExecutor.js";
import { SqliteFunctionStore } from "../src/runstore/sqlite/functionStore.js";
import { createFunctionInvoker } from "../src/functions/invoke.js";
import { StageProcessLauncher } from "../src/runtime/stageProcessLauncher.js";
import { RunManager } from "../src/runtime/runManager.js";
import { createRunStore } from "../src/runstore/createStore.js";

describe("shared Host objects", () => {
  it("function invokers on one function store share the Host executor, others do not", () => {
    const store = new SqliteFunctionStore(new Database(":memory:"));
    const other = new SqliteFunctionStore(new Database(":memory:"));
    const runtime = createHostFunctionRuntime();
    bindHostFunctionRuntime(store, runtime);
    const runtimeOf = (invoker: unknown) =>
      (invoker as { broker: { hostRuntime?: unknown } }).broker.hostRuntime;
    expect(runtimeOf(createFunctionInvoker({ store }))).toBe(runtime);
    expect(runtimeOf(createFunctionInvoker({ store }))).toBe(runtime);
    expect(runtimeOf(createFunctionInvoker({ store: other }))).not.toBe(runtime);
  });

  it("a launcher reloads and stops the private channel hosts it created", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "sf-launcher-"));
    const launcher = new StageProcessLauncher({});
    const host = (launcher as unknown as { channelHostForCwd(cwd: string, owner: OwnerScope): ReturnType<typeof createChannelHost> }).channelHostForCwd(dir, LOCAL_OWNER);
    const before = (await host.open()).registry;
    await launcher.reloadChannelHosts();
    expect(host.registry).not.toBe(before);
    await launcher.stopChannelHosts();
    const again = (launcher as unknown as { channelHostForCwd(cwd: string, owner: OwnerScope): unknown }).channelHostForCwd(dir, LOCAL_OWNER);
    expect(again).not.toBe(host);
  });

  it("a run manager hands the Host email host to every stage attempt", () => {
    const email = { cwd: "/x" } as never;
    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, cwd: "/x", store: createRunStore({ rootDir: mkdtempSync(path.join(tmpdir(), "sf-rm-")) }), emailHost: email } as never);
    const fields = (manager as unknown as { hostStageFields(): { email?: unknown } }).hostStageFields();
    expect(fields.email).toBe(email);
  });

  it("a run manager always passes one browser support to the scheduler", () => {
    const manager = new RunManager({
  entryOwner: LOCAL_OWNER, cwd: "/x", store: createRunStore({ rootDir: mkdtempSync(path.join(tmpdir(), "sf-rm-")) }) } as never);
    const option = (manager as unknown as { browserOption(): { browser: unknown } });
    expect(option.browserOption().browser).toBeDefined();
    expect(option.browserOption().browser).toBe(option.browserOption().browser);
  });
});

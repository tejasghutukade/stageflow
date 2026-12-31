import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createProfileMetaStore, profileMetaFor } from "../src/browser/profileMeta.js";
import { defaultStageBrowserSupport } from "../src/browser/stageBrowserEnv.js";
import { stageProfileLock } from "../src/browser/stageProfileLock.js";
import { createChannelHost } from "../src/channels/host.js";
import { createHostFunctionRuntime } from "../src/functions/hostExecutor.js";
import { createCardRateLimiter } from "../src/genui/budget.js";
import { SESSION_ARTIFACT_RATE_LIMIT } from "../src/artifacts/sessionScope.js";
import { createStarterInstalls } from "../src/project/starters.js";
import { createWorkspaceCatalogState, ensureWorkspaceCatalog } from "../src/project/workspaceCatalog.js";
import { createConsoleLogin } from "../src/server/consoleLogin.js";
import { STARTERS_PENDING_FILE } from "../src/project/starters.js";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

describe("owner state isolation", () => {
  it("keeps console login codes and failures on the instance that recorded them", async () => {
    const a = createConsoleLogin();
    const b = createConsoleLogin();
    const code = a.mint();
    expect(b.redeem(code)).toBe(false);
    expect(a.redeem(code)).toBe(true);
    const denied = () => {
      let status = 0;
      const res = { writeHead(code: number) { status = code; return res; }, end() {} } as unknown as ServerResponse;
      return { res, status: () => status };
    };
    const request = { socket: { remoteAddress: "127.0.0.1" }, async *[Symbol.asyncIterator]() { yield Buffer.from("{}"); } } as unknown as IncomingMessage;
    for (let i = 0; i < 10; i++) await a.handleLogin(request, denied().res, () => "token-token-token-token-token-token");
    const locked = denied();
    await a.handleLogin(request, locked.res, () => "token-token-token-token-token-token");
    expect(locked.status()).toBe(429);
    const open = denied();
    const minted = b.mint();
    await b.handleLogin(
      { socket: { remoteAddress: "127.0.0.1" }, async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ code: minted })); } } as unknown as IncomingMessage,
      open.res,
      () => "token-token-token-token-token-token",
    );
    expect(open.status()).toBe(200);
  });

  it("keeps card rate counts on the limiter that recorded them", () => {
    const now = 1_700_000_000_000;
    const a = createCardRateLimiter();
    const b = createCardRateLimiter();
    for (let i = 0; i < SESSION_ARTIFACT_RATE_LIMIT; i++) expect(a.take("guide:one", now).ok).toBe(true);
    expect(a.take("guide:one", now).ok).toBe(false);
    expect(b.take("guide:one", now).ok).toBe(true);
  });

  it("keeps the last workspace provision on the state that recorded it", async () => {
    const homeA = await tempDir("sf-ws-a-");
    const homeB = await tempDir("sf-ws-b-");
    const a = createWorkspaceCatalogState();
    const b = createWorkspaceCatalogState();
    expect(a.ensure(homeA).ok).toBe(true);
    expect(b.last()).toBeUndefined();
    expect(ensureWorkspaceCatalog(homeB).path).toBe(path.join(homeB, "workspace"));
    expect(a.last()?.path).toBe(path.join(homeA, "workspace"));
  });

  it("does not share an in-flight starter install across installers", async () => {
    const ws = await tempDir("sf-starters-");
    await writeFile(path.join(ws, STARTERS_PENDING_FILE), "");
    let calls = 0;
    const catalog = {
      snapshot: () => {
        calls += 1;
        return new Promise(() => undefined);
      },
      refresh: () => catalog.snapshot(),
      defaultModel: async () => "model",
    };
    const pending = { cwd: ws, workspacePath: ws, catalog, env: {} };
    void createStarterInstalls().whenConnected(pending);
    void createStarterInstalls().whenConnected(pending);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(2);
  });

  it("keeps channel sends and stop state on the host that recorded them", async () => {
    const root = await tempDir("sf-ch-");
    await writeFile(path.join(root, "connections.yaml"), "version: 1\n");
    const left = await createChannelHost(root, { owner: LOCAL_OWNER }).open();
    const right = await createChannelHost(root, { owner: LOCAL_OWNER }).open();
    expect(left.registry).not.toBe(right.registry);
    const identity = { connectionId: "c", operationKey: "op-1", hash: "h" };
    await left.sends.send(identity, async () => ({ id: "m1" }) as never);
    expect(await left.sends.list()).toHaveLength(1);
    expect(await right.sends.list()).toHaveLength(0);
    await left.stop();
    await expect(left.sends.send({ ...identity, operationKey: "op-2" }, async () => ({ id: "m2" }) as never)).rejects.toThrow();
    await expect(right.sends.send({ ...identity, operationKey: "op-2" }, async () => ({ id: "m2" }) as never)).resolves.toBeDefined();
    expect(await right.sends.list()).toHaveLength(1);
  });

  it("keeps function call owners on the runtime that bound them", () => {
    const left = createHostFunctionRuntime();
    const right = createHostFunctionRuntime();
    expect(left.executor).not.toBe(right.executor);
    left.bind("call-a", {
      answer: async () => ({ type: "capability_result", requestId: "r", ok: true }),
      sideEffect: () => true,
    });
    const request = { requestId: "r" } as never;
    const sideEffect = (runtime: typeof left) =>
      (runtime.executor as unknown as { sideEffect(id: string, request: never): boolean }).sideEffect("call-a", request);
    expect(sideEffect(left)).toBe(true);
    expect(sideEffect(right)).toBe(false);
    left.unbind("call-a");
    expect(sideEffect(left)).toBe(false);
  });

  it("does not share browser profile meta or locks across supports", async () => {
    const left = defaultStageBrowserSupport({ entryOwner: LOCAL_OWNER, ownerScope: () => LOCAL_OWNER });
    const right = defaultStageBrowserSupport({ entryOwner: LOCAL_OWNER, ownerScope: () => LOCAL_OWNER });
    expect(stageProfileLock(left)).not.toBe(stageProfileLock(right));
    expect(stageProfileLock(left)).toBe(stageProfileLock(left));
    const profile = { key: { scope: "local", name: "shared-name" } };
    await profileMetaFor(left).record(profile, { sites: ["left.example"] });
    expect(await profileMetaFor(right).get(profile)).toBeUndefined();
    expect((await profileMetaFor(left).get(profile))?.sites).toEqual(["left.example"]);
    const loose = createProfileMetaStore();
    expect(await loose.get(profile)).toBeUndefined();
  });
});

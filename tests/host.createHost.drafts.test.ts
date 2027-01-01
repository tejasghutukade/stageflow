import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { MemoryDraftStore } from "../src/drafts/draftStore.js";
import { createFileDraftStore } from "../src/drafts/fileDraftStore.js";
import type { CreateHostOptions, StageflowHost } from "../src/host/index.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import {
  ALICE,
  BOB,
  HOST_OWNER,
  caller,
  MODEL,
  PROVIDER,
  memoryStores,
  project,
  resolveOwner,
  runCleanups,
  scratch,
  startHost,
} from "./helpers/multiOwnerHost.js";

const HOME_ENV = ["STAGEFLOW_HOME", "STAGEFLOW_CREDENTIAL_HOME", "PI_CODING_AGENT_DIR"] as const;
let home: string;
let priorEnv: Array<[string, string | undefined]> = [];

beforeEach(async () => {
  home = await realpath(await mkdtemp(path.join(tmpdir(), "sf-drafts-home-")));
  priorEnv = HOME_ENV.map((name) => [name, process.env[name]]);
  process.env.STAGEFLOW_HOME = home;
  process.env.STAGEFLOW_CREDENTIAL_HOME = home;
  process.env.PI_CODING_AGENT_DIR = path.join(home, "agent");
  resetGlobalStageflowHomeForTests();
  // The Workshop Author asks for stored provider auth before a turn; the model itself is the stubbed one.
  await mkdir(path.join(home, "agent"), { recursive: true });
  await writeFile(path.join(home, "agent", "auth.json"), JSON.stringify({ [PROVIDER]: { type: "api_key", key: "test" } }));
});

afterEach(async () => {
  await runCleanups();
  for (const [name, value] of priorEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  resetGlobalStageflowHomeForTests();
  await rm(home, { recursive: true, force: true });
});

const model = `${PROVIDER}/${MODEL}`;
const draft = { pipeline: { id: "mine", stages: [] } };

async function start(options: Partial<CreateHostOptions> = {}): Promise<StageflowHost> {
  const agents = new MemoryAgentStore();
  const timers = new MemoryTimerStore();
  const stores = { ...memoryStores(await scratch("sf-drafts-ws-"), agents, timers), ...options.stores };
  return startHost(await project("sf-drafts-host-"), agents, timers, { resolveOwner, ...options, stores });
}

/** ALICE's Workshop chat and Guide thread, each with one turn. */
async function aliceChats(host: StageflowHost): Promise<{ session: string; thread: string }> {
  const alice = caller(host, ALICE);
  expect((await alice("POST", "/api/workshop/sessions", { id: "plans" })).status).toBe(201);
  const chat = await alice("POST", "/api/workshop/chat", { sessionId: "plans", message: "alice secret plan", draft, model });
  expect(chat.status, JSON.stringify(chat.body)).toBe(200);
  const thread = (await alice("POST", "/api/guide/threads", {})).body.thread.id as string;
  await sendGuide(host, ALICE.id, thread, "alice guide question");
  return { session: "plans", thread };
}

async function sendGuide(host: StageflowHost, owner: string, thread: string, text: string): Promise<{ status: number; body: string }> {
  const response = await fetch(`${host.url}/api/guide/threads/${thread}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: host.url, "x-test-owner": owner },
    body: JSON.stringify({ text, model }),
  });
  return { status: response.status, body: await response.text() };
}

describe.each([
  { kept: "files", options: (): Partial<CreateHostOptions> => ({}) },
  { kept: "a drafts store", options: (): Partial<CreateHostOptions> => ({ stores: { drafts: new MemoryDraftStore() } }) },
])("Workshop chat and Guide threads kept in $kept, on a Host with two owners", ({ options }) => {
  it("shows neither owner the other's, and lets neither continue them", async () => {
    const host = await start(options());
    const { session, thread } = await aliceChats(host);
    for (const other of [BOB, HOST_OWNER]) {
      const call = caller(host, other);
      expect((await call("GET", "/api/workshop/sessions")).body.sessions).toEqual([]);
      expect((await call("GET", "/api/guide/threads")).body.threads).toEqual([]);
      expect((await call("GET", `/api/workshop/sessions/${session}`)).status).toBe(404);
      expect((await call("PATCH", `/api/workshop/sessions/${session}`, { activeBuildId: null })).status).toBe(404);
      expect((await call("POST", `/api/workshop/sessions/${session}/undo`, { draft })).status).toBe(404);
      expect((await call("POST", `/api/workshop/sessions/${session}/accept`, { draft })).status).toBe(404);
      expect((await call("POST", "/api/workshop/chat", { sessionId: session, message: "go on", draft })).status).toBe(404);
      expect((await call("POST", "/api/workshop/chat/stop", { sessionId: session })).body).toMatchObject({ stopped: false, draft: null });
      expect((await call("GET", `/api/guide/threads/${thread}`)).status).toBe(404);
      expect((await call("PATCH", `/api/guide/threads/${thread}`, { model })).status).toBe(404);
      expect((await call("POST", `/api/guide/threads/${thread}/stop`, {})).status).toBe(404);
      expect((await sendGuide(host, other.id, thread, "go on")).status).toBe(404);
    }

    // The same id is each owner's own session, with its own live agent.
    const bob = caller(host, BOB);
    expect((await bob("POST", "/api/workshop/sessions", { id: session })).status).toBe(201);
    expect((await bob("POST", "/api/workshop/chat/stop", { sessionId: session })).body).toMatchObject({ draft: null });
    expect((await bob("GET", `/api/workshop/sessions/${session}`)).body.session.transcript).toEqual([]);

    const alice = caller(host, ALICE);
    const mine = (await alice("GET", `/api/workshop/sessions/${session}`)).body.session;
    expect(mine.transcript.map((row: { text: string }) => row.text)).toEqual(["alice secret plan", "hello back"]);
    expect((await alice("GET", `/api/guide/threads/${thread}`)).body.messages).toHaveLength(2);
  });

  it("keeps the Workshop model of an owner that is not the Host's to that owner", async () => {
    const host = await start(options());
    const value = async (owner: typeof ALICE) => (await caller(host, owner)("GET", "/api/settings")).body.workshopModel;
    expect((await caller(host, HOST_OWNER)("POST", "/api/settings", { workshopModel: "host/model" })).status).toBe(200);
    expect(await value(ALICE)).toBe("host/model");
    const posted = await caller(host, ALICE)("POST", "/api/settings", { workshopModel: "alice/model" });
    expect(posted.body).toMatchObject({ workshopModel: "alice/model", defaultModel: "alice/model" });
    expect(await value(ALICE)).toBe("alice/model");
    expect(await value(HOST_OWNER)).toBe("host/model");
    expect(await value(BOB)).toBe("host/model");
    expect((await caller(host, BOB)("GET", "/api/settings")).body.defaultModel).toBe("host/model");
  });
});

describe("a local Host started on files written before drafts were kept per owner", () => {
  it("still has its Workshop chats, builds, autosave and Guide threads", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    const write = async (file: string, value: unknown) => {
      await mkdir(path.dirname(path.join(home, file)), { recursive: true });
      await writeFile(path.join(home, file), JSON.stringify(value));
    };
    await write("workshop/sessions/old/session.json", { version: 1, id: "old", title: "Old chat", createdAt: at, updatedAt: at, transcript: [], piSessionId: null });
    await write("workshop/builds/built.json", { version: 1, id: "built", createdAt: at, updatedAt: at, draft, projectRoot: null, relativePath: null });
    await write(`workshop/autosave/${Buffer.from("__untitled__").toString("base64url")}.json`, { version: 1, key: "__untitled__", updatedAt: at, draft, messages: [], autoApply: false });
    await write("guide/threads/earlier/thread.json", { version: 1, id: "earlier", title: "Earlier", createdAt: at, updatedAt: at, messages: [] });

    const host = await start({ resolveOwner: () => LOCAL_OWNER });
    const call = caller(host);
    expect((await call("GET", "/api/workshop/sessions")).body.sessions).toMatchObject([{ id: "old", title: "Old chat" }]);
    expect((await call("GET", "/api/workshop/builds")).body.builds).toMatchObject([{ id: "built" }]);
    expect((await call("GET", "/api/workshop/autosave")).body.autosave).toMatchObject({ key: "__untitled__" });
    expect((await call("GET", "/api/guide/threads")).body.threads).toMatchObject([{ id: "earlier", title: "Earlier" }]);
  });
});

describe("a Host given createFileDraftStore(), whose Host owner is not the local one", () => {
  it("still shows that owner the files already under the Stageflow home", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    const write = async (file: string, value: unknown) => {
      await mkdir(path.dirname(path.join(home, file)), { recursive: true });
      await writeFile(path.join(home, file), JSON.stringify(value));
    };
    await write("workshop/sessions/old/session.json", { version: 1, id: "old", title: "Old chat", createdAt: at, updatedAt: at, transcript: [], piSessionId: null });
    await write("workshop/builds/built.json", { version: 1, id: "built", createdAt: at, updatedAt: at, draft, projectRoot: null, relativePath: null });
    await write("guide/threads/earlier/thread.json", { version: 1, id: "earlier", title: "Earlier", createdAt: at, updatedAt: at, messages: [] });

    const host = await start({ stores: { drafts: createFileDraftStore() } });
    const call = caller(host, HOST_OWNER);
    expect((await call("GET", "/api/workshop/sessions")).body.sessions).toMatchObject([{ id: "old" }]);
    expect((await call("GET", "/api/workshop/builds")).body.builds).toMatchObject([{ id: "built" }]);
    expect((await call("GET", "/api/guide/threads")).body.threads).toMatchObject([{ id: "earlier" }]);
    expect((await caller(host, ALICE)("GET", "/api/guide/threads")).body.threads).toEqual([]);
  });
});

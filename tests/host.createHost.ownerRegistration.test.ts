import { mkdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import {
  ALICE,
  BOB,
  HOST_OWNER,
  caller,
  project,
  resolveOwner,
  runCleanups,
  scratch,
  startHost,
  type Caller,
} from "./helpers/multiOwnerHost.js";
import type { CreateHostOptions } from "../src/host/index.js";

const previousHome = process.env.STAGEFLOW_HOME;
const previousRoots = process.env.STAGEFLOW_ENSURE_PROJECT_ROOTS;
let workspace: string;

beforeEach(async () => {
  const home = await realpath(await scratch("sf-reg-home-"));
  process.env.STAGEFLOW_HOME = home;
  resetGlobalStageflowHomeForTests();
  workspace = path.join(home, "workspace");
});

afterEach(async () => {
  await runCleanups();
  if (previousHome === undefined) delete process.env.STAGEFLOW_HOME;
  else process.env.STAGEFLOW_HOME = previousHome;
  if (previousRoots === undefined) delete process.env.STAGEFLOW_ENSURE_PROJECT_ROOTS;
  else process.env.STAGEFLOW_ENSURE_PROJECT_ROOTS = previousRoots;
  resetGlobalStageflowHomeForTests();
});

async function host(options: Partial<CreateHostOptions> & { named?: (base: string) => CreateHostOptions["defaultProjectRoot"] } = {}) {
  const { named, ...rest } = options;
  const hostRoot = await project("sf-reg-host-");
  const base = await realpath(await scratch("sf-reg-owners-"));
  const folder = async (...parts: string[]) => {
    const dir = path.join(base, ...parts);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "stageflow.yaml"), "version: 1\ncatalog:\n  pipelines: [pipelines]\n  tasks: [tasks]\n  patterns:\n    pipeline: \"*.pipeline.yaml\"\n    task: \"*.task.yaml\"\n");
    return dir;
  };
  const running = await startHost(hostRoot, new MemoryAgentStore(), new MemoryTimerStore(), {
    resolveOwner,
    ...(named ? { defaultProjectRoot: named(base) } : {}),
    ...rest,
  });
  return { running, hostRoot, base, folder, asHost: caller(running, HOST_OWNER), asAlice: caller(running, ALICE), asBob: caller(running, BOB) };
}

const register = (call: Caller, root: string) => call("POST", "/api/projects", { project_root: root });
const write = (call: Caller, root: string, id: string): ReturnType<Caller> =>
  call("POST", "/api/tasks", { project_root: root, directory: "tasks", id, goal: id });
const overlaps = async (call: Caller, root: string) => {
  const response = await register(call, root);
  expect(response.body.code, `${root} ${JSON.stringify(response.body)}`).toBe("project_root_overlaps");
  expect(response.status).toBe(400);
  expect(JSON.stringify(response.body)).not.toMatch(/alice|host/i);
};

describe("registering a folder on a Host that serves several owners", () => {
  it("refuses another owner a folder that is, holds or sits inside another owner's", async () => {
    const { asAlice, asBob, folder, base, hostRoot } = await host();
    const own = await folder("one", "alice");
    expect((await register(asAlice, own)).status).toBe(200);
    await mkdir(workspace, { recursive: true });
    const link = path.join(base, "link");
    await symlink(own, link);
    const inside = await folder("one", "alice", "deep");
    for (const root of [own, inside, path.join(base, "one"), base, link, path.join(link, "deep"), workspace, hostRoot, path.dirname(hostRoot)]) {
      await overlaps(asBob, root);
    }
    // Alice keeps her folder, may register it again, and nests her own.
    expect((await register(asAlice, own)).status).toBe(200);
    expect((await register(asAlice, inside)).status).toBe(200);
    const mine = await write(asAlice, own, "mine");
    expect(mine.status, JSON.stringify(mine.body)).toBe(201);
    expect((await register(asBob, await folder("two", "bob"))).status).toBe(200);
  });

  it("lets the Host owner register any folder, which shares another owner's", async () => {
    const { asHost, asAlice, folder, base } = await host();
    const own = await folder("alice");
    expect((await register(asAlice, own)).status).toBe(200);
    expect((await register(asHost, own)).status).toBe(200);
    expect((await register(asHost, base)).status).toBe(200);
    expect((await write(asAlice, own, "a")).body.code).toBe("project_root_not_owned");
    expect((await write(asHost, own, "h")).body.code).toBe("project_root_not_owned");
  });

  it("refuses the default root the Host names another owner it has seen, before it is used or exists", async () => {
    const { asAlice, asBob, base } = await host({ named: (dir) => (owner) => path.join(dir, "defaults", owner.id) });
    expect((await asAlice("GET", "/api/health")).status).toBe(200);
    await mkdir(path.join(base, "defaults", "alice", "sub"), { recursive: true });
    for (const root of [path.join(base, "defaults", "alice"), path.join(base, "defaults", "alice", "sub"), path.join(base, "defaults")]) {
      await overlaps(asBob, root);
    }
    await mkdir(path.join(base, "defaults", "bob"), { recursive: true });
    expect((await register(asBob, path.join(base, "defaults", "bob"))).status).toBe(200);
  });

  it("keeps the named default an owner's when the Host owner registers a folder around it", async () => {
    const { asHost, asAlice, base } = await host({ named: (dir) => (owner) => path.join(dir, "defaults", owner.id) });
    await mkdir(path.join(base, "defaults"), { recursive: true });
    expect((await register(asHost, path.join(base, "defaults"))).status).toBe(200);
    const written = await asAlice("POST", "/api/tasks", { directory: "tasks", id: "mine", goal: "mine" });
    expect(written.status, JSON.stringify(written.body)).toBe(201);
  });

  it("gives no write access through overlapping registrations already stored", async () => {
    const { running, asAlice, asBob, folder } = await host();
    const outer = await folder("outer");
    const inner = await folder("outer", "inner");
    const apart = await folder("apart");
    // Stored before the rule: written to the store directly.
    await running.store.ensureProject(ALICE, inner);
    await running.store.ensureProject(BOB, outer);
    await running.store.ensureProject(BOB, apart);
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    for (const [call, root] of [[asBob, outer], [asAlice, inner]] as const) {
      expect((await write(call, root, "added")).body.code).toBe("project_root_not_owned");
      const listed = (await call("GET", "/api/health")).body.catalog_roots as Array<{ project_root: string; read_only: boolean }>;
      expect(listed.find((entry) => entry.project_root === root)?.read_only).toBe(true);
      expect((await register(call, root)).status).toBe(200);
    }
    expect((await write(asBob, apart, "kept")).status).toBe(201);
    // Removing the overlapping one gives the other its folder back.
    expect((await asBob("DELETE", `/api/projects?project_root=${encodeURIComponent(outer)}`)).status).toBe(200);
    expect((await write(asAlice, inner, "back")).status).toBe(201);
  });

  it("registers STAGEFLOW_ENSURE_PROJECT_ROOTS for the Host owner, which overlap does not refuse", async () => {
    const shared = await realpath(await scratch("sf-reg-env-"));
    process.env.STAGEFLOW_ENSURE_PROJECT_ROOTS = shared;
    const { running, asBob } = await host();
    expect(await running.store.listRegisteredProjects(HOST_OWNER)).toContain(shared);
    await overlaps(asBob, shared);
    expect(await readFile(path.join(shared, "stageflow.yaml")).catch(() => "none")).toBe("none");
  });
});

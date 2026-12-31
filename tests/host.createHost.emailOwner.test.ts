import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import type { StagePort, StageRunInput } from "../src/agent/port.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { MemoryHostConfigStore } from "../src/config/memoryHostConfigStore.js";
import type { StageflowHost } from "../src/host/index.js";
import { runInHost } from "../src/owner/context.js";
import { LOCAL_OWNER, type OwnerScope } from "../src/owner/ownerScope.js";
import { StageProcessLauncher } from "../src/runtime/stageProcessLauncher.js";
import { MemorySecretSource } from "../src/secrets/memorySecretSource.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { ALICE, caller, HOST_OWNER, memoryStores, poll, project, resolveOwner, runCleanups, scratch, startHost } from "./helpers/multiOwnerHost.js";
import { withEnv } from "./helpers/withEnv.js";

afterEach(runCleanups);

const connection = { host: "127.0.0.1", port: 1, username: "agent@example.com", tls: "none", auth: { type: "password", secretRef: "env:MAIL_PASSWORD" } };
const account = { displayName: "Inbox", address: "agent@example.com", imap: connection, smtp: connection, allowInsecureLocalDevelopment: true };

const ROUTES = [
  ["GET", "/api/email/accounts"],
  ["POST", "/api/email/accounts"],
  ["GET", "/api/email/accounts/ID"],
  ["PATCH", "/api/email/accounts/ID"],
  ["DELETE", "/api/email/accounts/ID"],
  ["GET", "/api/email/accounts/ID/health"],
  ["POST", "/api/email/accounts/ID/test"],
  ["GET", "/api/email/triggers"],
  ["POST", "/api/email/triggers"],
  ["GET", "/api/email/triggers/rule"],
  ["PATCH", "/api/email/triggers/rule"],
  ["DELETE", "/api/email/triggers/rule"],
  ["GET", "/api/email/dispatches"],
  ["GET", "/api/email/dispatches/health"],
  ["POST", "/api/email/dispatches/key/resume"],
  ["POST", "/api/email/dispatches/key/cancel"],
  ["POST", "/api/email/replay/preview"],
  ["POST", "/api/email/replay/execute"],
  ["GET", "/api/email/events"],
  ["GET", "/api/email/watchers"],
  ["GET", "/api/email/submissions"],
] as const;

async function pipelineProject(host: StageflowHost, owner: OwnerScope, accountId: string, root: string): Promise<string> {
  await writeFile(path.join(root, "stageflow.yaml"), "version: 1\ncatalog:\n  pipelines: [pipelines]\n  tasks: [tasks]\n");
  for (const dir of ["pipelines", "tasks"]) await mkdir(path.join(root, dir));
  await writeFile(path.join(root, "pipelines", "mail.pipeline.yaml"), `id: mail\nmodel: faux-embedded/agent-model\nstages:\n  - id: s\n    system_prompt: Read mail.\n    email:\n      - accountId: ${accountId}\n        operations: [search]\n    io:\n      input: { schema: { type: object } }\n      output: { schema: { type: object } }\n`);
  await writeFile(path.join(root, "tasks", "work.task.yaml"), "id: work\ngoal: Do the work.\n");
  expect((await caller(host, owner)("POST", "/api/projects", { project_root: root })).status).toBe(200);
  return root;
}

describe("the Host's email accounts on a Host serving several owners", () => {
  async function start() {
    const opened: StageRunInput[] = [];
    const inner = scriptedFakeAgent([]);
    const record = (input: StageRunInput): never => {
      opened.push(input);
      throw new Error("recorded");
    };
    const agent: StagePort = { ...inner, openStage: (input) => record(input), runStage: async (input) => record(input) };
    const agents = new MemoryAgentStore();
    const timers = new MemoryTimerStore();
    const hostRoot = await project("sf-email-host-");
    const host = await startHost(hostRoot, agents, timers, {
      resolveOwner,
      agent,
      secrets: new MemorySecretSource(),
      stores: { ...memoryStores(await scratch("sf-email-ws-"), agents, timers), config: new MemoryHostConfigStore() },
    });
    const created = await caller(host, HOST_OWNER)("POST", "/api/email/accounts", account);
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    return { host, hostRoot, id: created.body.accountId as string, opened };
  }

  it("are the Host owner's on every route: another owner gets a 403 and changes nothing", async () => {
    const { host, id } = await start();
    for (const owner of [ALICE, LOCAL_OWNER]) {
      for (const [method, route] of ROUTES) {
        const refused = await caller(host, owner)(method, route.replace("ID", id), method === "GET" ? undefined : account);
        expect([refused.status, refused.body.code], `${owner.id} ${method} ${route}`).toEqual([403, "host_owner_only"]);
      }
    }
    expect((await caller(host, HOST_OWNER)("GET", "/api/email/accounts")).body.accounts.map((row: { accountId: string }) => row.accountId)).toEqual([id]);
  });

  it("are not used by another owner's stage", () => withEnv({ STAGEFLOW_TRIGGER_TICK_INTERVAL_MS: "0" }, async () => {
    const { host, hostRoot, id, opened } = await start();
    const run = async (owner: OwnerScope) => {
      // The Host owner's accounts are those of its own project.
      const root = await pipelineProject(host, owner, id, owner === HOST_OWNER ? hostRoot : await project("sf-email-owner-"));
      const started = await caller(host, owner)("POST", "/api/runs", { pipeline: "pipelines/mail.pipeline.yaml", task: "tasks/work.task.yaml", project_root: root });
      expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
      const runId = started.body.run_id ?? started.body.runId;
      await poll(async () => (await host.store.readRun(owner, runId)).status === "failed", "the run fails");
      await new Promise((resolve) => setTimeout(resolve, 300));
      return host.store.readRun(owner, runId);
    };
    expect(JSON.stringify(await run(ALICE))).toContain("EMAIL_UNAUTHORIZED");
    expect(opened).toEqual([]);
    await run(HOST_OWNER);
    expect(opened).toHaveLength(1);
  }));

  it("are not handed to another owner's stage worker", async () => {
    const root = await project("sf-email-worker-");
    const fork = vi.fn(() => { throw new Error("forked"); });
    const launcher = new StageProcessLauncher({ forkFn: fork as never });
    const stage = { id: "s", system_prompt: "Read mail.", model: "m", email: [{ accountId: "any", operations: ["search" as const] }] };
    const launched = await runInHost(HOST_OWNER, () => launcher.launch({ owner: ALICE, runId: "run-mail", stageId: "s", stage, rootDir: root, factoryCwd: root }));
    expect(launched).toMatchObject({ type: "failed", reason: "EMAIL_UNAUTHORIZED" });
    expect(fork).not.toHaveBeenCalled();
  });
});

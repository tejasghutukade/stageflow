import { mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import type { StagePort } from "../src/agent/port.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { buildAgentToolEnv, createAgentToolExecutor } from "../src/agents/runtime/agentExecutor.js";
import { ChannelRegistry } from "../src/channels/registry.js";
import { importTaskFromIssue } from "../src/config/importTask.js";
import { resolveTriggerSecret } from "../src/config/triggerSecret.js";
import { FunctionBroker } from "../src/functions/broker.js";
import { createFunctionRunnerLauncher } from "../src/functions/runnerLauncher.js";
import { hostGitAskpassEnv } from "../src/git/credentials.js";
import { buildEnv } from "../src/git/exec.js";
import { runInHost, runWithOwner } from "../src/owner/context.js";
import { LOCAL_OWNER, type OwnerScope } from "../src/owner/ownerScope.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { buildStageEnvironment } from "../src/runtime/stageEnvironment.js";
import { loadSecretRegistry, resolveStageSecrets } from "../src/runtime/stageSecrets.js";
import { claimSecretSource } from "../src/secrets/hostSecretSource.js";
import { MemorySecretSource } from "../src/secrets/memorySecretSource.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import {
  ALICE,
  HOST_OWNER,
  caller,
  onCleanup,
  poll,
  project,
  resolveOwner,
  runCleanups,
  scratch,
  startHost,
} from "./helpers/multiOwnerHost.js";

/** Only the Host owner's work uses the Host's environment and secret files. */

const saved = { ...process.env };

beforeEach(async () => {
  process.env.STAGEFLOW_HOME = await realpath(await scratch("sf-hostsec-home-"));
  resetGlobalStageflowHomeForTests();
});

afterEach(async () => {
  await runCleanups();
  for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
  Object.assign(process.env, saved);
  resetGlobalStageflowHomeForTests();
});

const hostEnv: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  GITHUB_TOKEN: "host-github-value",
  EXTRA_NAME: "extra-value",
  ALLOWED_NAME: "allowed-value",
  STAGEFLOW_SECRET_REGISTRY: "EXTRA_NAME",
  STAGEFLOW_STAGE_ENV_ALLOW: "ALLOWED_NAME",
};

const asWork = <T>(owner: OwnerScope, fn: () => T): T => runInHost(HOST_OWNER, () => runWithOwner(owner, fn));

async function homeWithFileSecret(): Promise<string> {
  const home = process.env.STAGEFLOW_HOME!;
  await writeFile(path.join(home, "token.txt"), "file-value", { mode: 0o600 });
  await mkdir(path.join(home, "secrets"), { recursive: true });
  await writeFile(
    path.join(home, "secrets", "file-credentials.json"),
    JSON.stringify({ FILE_CRED: { source: path.join(home, "token.txt"), pointerVar: "FILE_CRED_PATH" } }),
    { mode: 0o600 },
  );
  return home;
}

describe("stage secrets", () => {
  it("registers the Host's secrets for the Host owner only", async () => {
    const home = await homeWithFileSecret();
    const source = new MemorySecretSource();
    await source.set(ALICE, "mcp", "OWN_SECRET", "own-value");
    onCleanup(claimSecretSource(source));
    const host = await asWork(HOST_OWNER, () => loadSecretRegistry(hostEnv, home, HOST_OWNER));
    const alice = await asWork(ALICE, () => loadSecretRegistry(hostEnv, home, ALICE));
    expect([...host.keys()]).toEqual(expect.arrayContaining(["FILE_CRED", "GITHUB_TOKEN", "EXTRA_NAME"]));
    expect([...alice.keys()]).toEqual(["OWN_SECRET"]);
  });

  it("refuses another owner a Host secret by name", async () => {
    const home = await homeWithFileSecret();
    for (const name of ["GITHUB_TOKEN", "EXTRA_NAME", "FILE_CRED"]) {
      const resolve = async (owner: OwnerScope) =>
        resolveStageSecrets({
          decls: [{ name, as: "env" }],
          registry: await loadSecretRegistry(hostEnv, home, owner),
          hostEnv,
          attemptDir: await scratch("sf-hostsec-attempt-"),
          home,
        });
      await expect(asWork(ALICE, () => resolve(ALICE))).rejects.toThrow(`stage.unknown_secret: "${name}"`);
      expect((await asWork(HOST_OWNER, () => resolve(HOST_OWNER))).knownValues).toHaveLength(1);
    }
  });
});

describe("the Host's environment", () => {
  it("passes allowed and passthrough names to the Host owner's stages and agents only", () => {
    for (const env of [hostEnv, { ...hostEnv, STAGEFLOW_STAGE_ENV_PASSTHROUGH: "all" }]) {
      const stage = (owner: OwnerScope) => asWork(owner, () => buildStageEnvironment({ hostEnv: env, owner }).env);
      const agent = (owner: OwnerScope) => asWork(owner, () => buildAgentToolEnv(env, undefined, owner));
      for (const build of [stage, agent]) {
        expect(build(HOST_OWNER).ALLOWED_NAME).toBe("allowed-value");
        expect(build(ALICE).ALLOWED_NAME).toBeUndefined();
        expect(build(ALICE).EXTRA_NAME).toBeUndefined();
        expect(build(ALICE).PATH).toBe(process.env.PATH);
      }
    }
  });

  it("gives another owner's agent a HOME of its own", () => {
    const home = (owner: OwnerScope) =>
      asWork(owner, () => {
        const tools = createAgentToolExecutor({ owner, sessionId: "s", projectRoot: process.env.STAGEFLOW_HOME!, stageflowHome: process.env.STAGEFLOW_HOME!, hostEnv: { ...hostEnv, HOME: "/host/home" } });
        return tools.env.HOME;
      });
    expect(home(HOST_OWNER)).toBe("/host/home");
    expect(home(ALICE)).toContain(path.join(process.env.STAGEFLOW_HOME!, "owners"));
  });

  it("is unchanged on a single-owner install", () => {
    expect(runWithOwner(LOCAL_OWNER, () => buildStageEnvironment({ hostEnv }).env.ALLOWED_NAME)).toBe("allowed-value");
    expect(buildStageEnvironment({ hostEnv }).env.ALLOWED_NAME).toBe("allowed-value");
  });

  it("fills a connection's env: reference for the Host owner only, the local owner included", async () => {
    const connect = async (owner: OwnerScope, serving: OwnerScope) =>
      runInHost(serving, () =>
        runWithOwner(owner, async () => {
          const registry = await ChannelRegistry.open({
            cwd: await scratch("sf-hostsec-conn-"),
            owner,
            env: hostEnv,
            parsed: {
              credentials: [],
              connections: [{ id: "mail", provider: "agentmail", enabled: true, config: { inbox: "a@b.test" }, secrets: { apiKey: "env:EXTRA_NAME" } }],
            } as never,
          });
          return (await registry.resolve("mail")).secrets.apiKey;
        }),
      );
    await expect(connect(LOCAL_OWNER, HOST_OWNER)).rejects.toMatchObject({ code: "CHANNEL_SECRET_UNAVAILABLE" });
    expect(await connect(LOCAL_OWNER, LOCAL_OWNER)).toBe("extra-value");
  });

  it("answers a trigger's plain secretRef for the Host owner only", async () => {
    const read = (owner: OwnerScope) => asWork(HOST_OWNER, () => resolveTriggerSecret("EXTRA_NAME", { env: hostEnv, owner }));
    expect(await read(HOST_OWNER)).toBe("extra-value");
    expect(await read(ALICE)).toBeUndefined();
    expect(await asWork(ALICE, () => resolveTriggerSecret("EXTRA_NAME", { env: hostEnv }))).toBeUndefined();
  });

  it("fills a function's env binding for the Host owner only", async () => {
    const broker = new FunctionBroker({
      env: hostEnv,
      stageflowHome: process.env.STAGEFLOW_HOME!,
      launchRunner: () => createFunctionRunnerLauncher({ owner: LOCAL_OWNER })(undefined),
    });
    const invoke = (owner: OwnerScope) =>
      asWork(owner, () =>
        broker.invoke({
          invocationId: `env-${owner.id}`,
          owner,
          kind: "tool",
          source: "export default async function execute(context) { return { value: context.env.VALUE }; }",
          grants: { env: [{ alias: "VALUE", name: "ALLOWED_NAME" }] },
          context: {},
          projectRoot: process.env.STAGEFLOW_HOME!,
          timeoutMs: 20_000,
        }),
      );
    expect(await invoke(HOST_OWNER)).toMatchObject({ ok: true, value: { value: "allowed-value" } });
    expect(await invoke(ALICE)).toMatchObject({ ok: false, code: "missing_binding" });
  });
});

describe("the Host's own GitHub sign-in", () => {
  it("is not used by another owner's git commands", () => {
    const env = (owner: OwnerScope, args: string[]) => asWork(owner, () => buildEnv(args, { GITHUB_TOKEN: "host-github-value", GIT_ASKPASS: "/host/askpass" }));
    expect(env(HOST_OWNER, ["fetch"])).toMatchObject({ GITHUB_TOKEN: "host-github-value", GIT_ASKPASS: "/host/askpass" });
    expect(env(ALICE, ["fetch"])).toMatchObject({ GITHUB_TOKEN: "", GH_TOKEN: "", GIT_ASKPASS: "", GIT_CONFIG_GLOBAL: "/dev/null" });
    expect(env(ALICE, ["fetch"]).HOME).toContain(process.env.STAGEFLOW_HOME!);
    const askpass = (owner: OwnerScope) => asWork(owner, () => hostGitAskpassEnv({ env: hostEnv }));
    expect(askpass(HOST_OWNER).GITHUB_TOKEN).toBe("host-github-value");
    expect(askpass(ALICE).GITHUB_TOKEN).toBeUndefined();
  });

  it("is not sent when another owner imports a task from an issue", async () => {
    process.env.GITHUB_TOKEN = "host-github-value";
    const sent = async (owner: OwnerScope) => {
      let authorization: string | undefined;
      await asWork(owner, async () =>
        importTaskFromIssue(await project("sf-hostsec-import-"), { repo: "a/b", number: 1, directory: "tasks" }, async (_url, init) => {
          authorization = (init?.headers as Record<string, string> | undefined)?.Authorization;
          return new Response("{}", { status: 404 });
        }),
      );
      return authorization;
    };
    expect(await sent(HOST_OWNER)).toBe("Bearer host-github-value");
    expect(await sent(ALICE)).toBeUndefined();
  });
});

describe("a run on a Host serving several owners", () => {
  const IO = "    io:\n      input: { schema: { type: object } }\n      output: { schema: { type: object } }\n";

  async function seed(root: string): Promise<void> {
    const files: Record<string, string> = {
      "stageflow.yaml": 'version: 1\ncatalog:\n  pipelines: [pipelines]\n  tasks: [tasks]\n  patterns:\n    pipeline: "*.pipeline.yaml"\n    task: "*.task.yaml"\n',
      "pipelines/plain.pipeline.yaml": `id: plain\nstages:\n  - id: work\n    system_prompt: x\n    model: anthropic/claude-sonnet-4-5\n${IO}`,
      "tasks/t.task.yaml": "id: t\ngoal: g\n",
    };
    for (const [relative, content] of Object.entries(files)) {
      await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
      await writeFile(path.join(root, relative), content);
    }
  }

  it("gives an allowed Host name to the Host owner's stage and not to another's", async () => {
    process.env.STAGEFLOW_STAGE_ENV_ALLOW = "ALLOWED_NAME";
    process.env.ALLOWED_NAME = "allowed-value";
    const seen = new Map<string, NodeJS.ProcessEnv | undefined>();
    const inner = scriptedFakeAgent([]);
    const agent: StagePort = {
      openStage: (input) => {
        seen.set(input.owner.id, input.execEnv);
        return inner.openStage(input);
      },
      runStage: (input) => inner.runStage(input),
    };
    const hostRoot = await project("sf-hostsec-host-");
    const aliceRoot = await project("sf-hostsec-alice-");
    await seed(hostRoot);
    await seed(aliceRoot);
    const running = await startHost(hostRoot, new MemoryAgentStore(), new MemoryTimerStore(), { resolveOwner, agent });
    expect((await caller(running, HOST_OWNER)("POST", "/api/projects", { project_root: hostRoot })).status).toBe(200);
    expect((await caller(running, ALICE)("POST", "/api/projects", { project_root: aliceRoot })).status).toBe(200);
    for (const [owner, root] of [[HOST_OWNER, hostRoot], [ALICE, aliceRoot]] as const) {
      const started = await caller(running, owner)("POST", "/api/runs", { project_root: root, pipeline: "pipelines/plain.pipeline.yaml", task: "tasks/t.task.yaml" });
      expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
      await poll(async () => seen.has(owner.id), `stage of ${owner.id}`);
    }
    expect(seen.get(HOST_OWNER.id)?.ALLOWED_NAME).toBe("allowed-value");
    expect(seen.get(ALICE.id)).toBeDefined();
    expect(seen.get(ALICE.id)?.ALLOWED_NAME).toBeUndefined();

    // An embedding Host calling the manager outside a request is held to the same rule.
    const [run] = (await caller(running, ALICE)("GET", "/api/runs")).body.runs as Array<{ run_id: string }>;
    await poll(async () => (await caller(running, ALICE)("GET", `/api/runs/${run!.run_id}`)).body.status === "failed", "alice's run fails");
    seen.clear();
    const retried = await runWithOwner(ALICE, () => running.manager.retryStage(run!.run_id, "work"));
    expect(retried.ok, JSON.stringify(retried)).toBe(true);
    await poll(async () => seen.has(ALICE.id), "retried stage of alice");
    expect(seen.get(ALICE.id)?.ALLOWED_NAME).toBeUndefined();
  });
});

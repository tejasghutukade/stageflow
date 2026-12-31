import { afterEach, describe, expect, it } from "vitest";
import { runWithAccess, type ControlScope } from "../src/owner/access.js";
import { getRunDiff, readCheckoutFileBytes } from "../src/runread/checkout.js";
import { buildToolkit } from "../src/toolkit/index.js";
import { publishChannel } from "../src/runtime/publishChannel.js";
import { runPublishCommand } from "../src/cli/publishCommand.js";
import { createRunStore } from "../src/runstore/createStore.js";
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { agentInput, agentsFixture, type AgentsFixture } from "./helpers/agentsHarness.js";
import { initTempGitRepo } from "./helpers/projectContext.js";

const fixtures: AgentsFixture[] = [];
afterEach(async () => {
  await Promise.all(fixtures.splice(0).map((fixture) => fixture.cleanup()));
});

async function setup() {
  const fixture = await agentsFixture();
  fixtures.push(fixture);
  return fixture;
}

const as = <T>(scope: ControlScope, work: () => Promise<T>) => runWithAccess({ scope }, work);
const by = { source: "console" } as const;
const refused = { code: "agent.insufficient_scope", httpStatus: 403 };
const connections = { tools: { stageflow: { tools: ["get_connection"] } } };

describe("authoring an agent that holds manage tools", () => {
  it("needs manage to create, save, enable and restore it, and drive may still turn it off", async () => {
    const { service, project } = await setup();
    await expect(as("drive", () => service.create(project, agentInput("a", connections), by))).rejects.toMatchObject(refused);
    await as("manage", () => service.create(project, agentInput("a", connections), by));
    await expect(as("drive", () => service.setEnabled(project, "a", true, by))).rejects.toMatchObject(refused);
    await expect(
      as("drive", () => service.save(project, "a", { baseRevision: 1, definition: agentInput("a", { ...connections, instructions: "Other." }) }, by)),
    ).rejects.toMatchObject(refused);
    await as("manage", () => service.setEnabled(project, "a", true, by));
    await as("drive", () => service.setEnabled(project, "a", false, by));
    await as("drive", () => service.save(project, "a", { baseRevision: 3, definition: agentInput("a") }, by));
    await expect(as("drive", () => service.restore(project, "a", { revision: 1, baseRevision: 4 }, by))).rejects.toMatchObject(refused);
  });

  it("counts the tools of the agents it delegates to", async () => {
    const { service, project } = await setup();
    await service.create(project, agentInput("helper", connections), by);
    await expect(as("drive", () => service.create(project, agentInput("boss", { sub_agents: ["helper"] }), by))).rejects.toMatchObject(refused);
  });

  it("leaves other agents to drive", async () => {
    const { service, project } = await setup();
    await as("drive", () => service.create(project, agentInput("plain", { tools: { stageflow: { tools: ["start_run"] } } }), by));
    await as("drive", () => service.setEnabled(project, "plain", true, by));
  });
});

describe("publishing an agent that holds manage tools", () => {
  it("needs manage, also for a stored revision and through sf publish", async () => {
    const { service, store, project, home } = await setup();
    await service.create(project, agentInput("a", connections), by);
    await service.create(project, agentInput("plain"), by);
    const runs = createRunStore({ rootDir: home });
    const publish = (agentId: string, revision?: number) =>
      publishChannel(
        { store: runs, agents: store },
        { owner: LOCAL_OWNER, target: { kind: "agent", projectRoot: project, agentId }, channel: "stable", revision },
      );
    for (const revision of [undefined, 1]) {
      expect(await as("drive", () => publish("a", revision))).toMatchObject({ ok: false, code: "insufficient_scope", status: 403 });
    }
    expect(await as("drive", () => publish("plain"))).toMatchObject({ ok: true });
    expect(await as("manage", () => publish("a"))).toMatchObject({ ok: true });
    const errors: string[] = [];
    const io = { log: () => {}, error: (line: string) => errors.push(line) };
    const code = await as("drive", () => runPublishCommand(["a", "--channel", "beta"], { cwd: project, projectRoot: project, store: runs, io }));
    expect(code).toBe(1);
    expect(errors.join("\n")).toContain("insufficient_scope");
  });
});

describe("tool calls of a turn no person started", () => {
  async function connectionCall(grants: string[], scope?: ControlScope) {
    const { service, project } = await setup();
    await service.create(project, agentInput("a", { tools: { stageflow: { tools: grants } } }), by);
    const definition = await service.definitionAt(project, "a", 1);
    const tool = buildToolkit({ cwd: project, store: {} as never, manager: {} as never, agentService: service }).find((t) => t.name === "validate")!;
    const run = () => tool.run({ kind: "connection_recipient", id: "c", to: "x" }, { signal: new AbortController().signal, caller: { agentId: "a", definition: definition! } });
    return (await (scope ? as(scope, run) : run())).text;
  }

  it("stay at drive for an agent that holds no manage tool", async () => {
    expect(await connectionCall(["validate"])).toContain("insufficient_scope");
  });

  it("keep manage for an agent that holds one", async () => {
    expect(await connectionCall(["validate", "get_connection"])).not.toContain("insufficient_scope");
  });

  it("keep a manage person's scope", async () => {
    expect(await connectionCall(["validate"], "manage")).not.toContain("insufficient_scope");
  });
});

describe("approving a pending action", () => {
  async function pending(tool: string, grants: string[]) {
    const { service, project } = await setup();
    await service.create(project, agentInput("a", { tools: { stageflow: { tools: grants } }, approvals: { ask_first: [`stageflow.${tool}`] } }), by);
    await service.setEnabled(project, "a", true, by);
    const session = await service.openSession(project, "a", { source: "console" });
    await service.requestApproval(project, session.id, { tool: `stageflow.${tool}`, payload: {} });
    return (scope: ControlScope, decision: "approve" | "deny") => as(scope, () => service.decideApproval(project, session.id, decision, { kind: "operator" }));
  }

  it("needs the scope of the tool it lets run, and denying does not", async () => {
    const decide = await pending("save_connection", ["save_connection"]);
    await expect(decide("drive", "approve")).rejects.toMatchObject(refused);
    await expect(decide("drive", "deny")).resolves.toMatchObject({ status: "denied" });
  });

  it("needs manage to let an agent with manage tools change agents", async () => {
    const decide = await pending("save_agent", ["save_agent", "get_connection"]);
    await expect(decide("drive", "approve")).rejects.toMatchObject(refused);
    await expect(decide("manage", "approve")).resolves.toMatchObject({ status: "approved" });
  });

  it("stays with drive for a drive tool", async () => {
    const decide = await pending("start_run", ["start_run"]);
    await expect(decide("drive", "approve")).resolves.toMatchObject({ status: "approved" });
  });
});

describe("a checkout's connections.yaml", () => {
  async function checkout() {
    const repo = await initTempGitRepo();
    const git = (...args: string[]) => execFileSync("git", ["-C", repo.root, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args]);
    await writeFile(path.join(repo.root, "connections.yaml"), "first\n");
    git("add", "connections.yaml");
    git("commit", "-qm", "add");
    await writeFile(path.join(repo.root, "connections.yaml"), "SECRET-REF\n");
    const store = { readRunMeta: async () => ({ project_root: repo.root, checkout_root: repo.root }) } as never;
    return { repo, store };
  }

  it("is read only with manage, as a file and in a diff", async () => {
    const { repo, store } = await checkout();
    try {
      for (const scope of ["read", "drive"] as const) {
        const file = await as(scope, () => readCheckoutFileBytes(store, LOCAL_OWNER, "run1", "connections.yaml"));
        expect(file).toMatchObject({ ok: false, code: "insufficient_scope", status: 403 });
        for (const filter of [undefined, "connections.yaml"]) {
          const diff = await as(scope, () => getRunDiff(store, LOCAL_OWNER, "run1", { mode: "patch", ...(filter ? { path: filter } : {}) }));
          expect(diff).toMatchObject({ ok: true });
          expect((diff as { content: string }).content).not.toContain("SECRET-REF");
        }
      }
      const diff = await as("manage", () => getRunDiff(store, LOCAL_OWNER, "run1", { mode: "patch" }));
      expect((diff as { content: string }).content).toContain("SECRET-REF");
      expect(await as("manage", () => readCheckoutFileBytes(store, LOCAL_OWNER, "run1", "connections.yaml"))).toMatchObject({ ok: true });
    } finally {
      await repo.cleanup();
    }
  });

  it("is left out of the diff when it sits above a checkout inside a repository", async () => {
    const { repo } = await checkout();
    try {
      const sub = path.join(repo.root, "sub");
      await mkdir(sub);
      const store = { readRunMeta: async () => ({ project_root: sub, checkout_root: sub }) } as never;
      const patch = (scope: ControlScope) => as(scope, () => getRunDiff(store, LOCAL_OWNER, "run1", { mode: "patch" }));
      expect(((await patch("manage")) as { content: string }).content).toContain("SECRET-REF");
      const limited = await patch("drive");
      expect(limited).toMatchObject({ ok: true });
      expect((limited as { content: string }).content).not.toContain("SECRET-REF");
    } finally {
      await repo.cleanup();
    }
  });
});

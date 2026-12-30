import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { access, mkdir, readFile, realpath, symlink, writeFile, readdir } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { createWorkshopAuthorTools } from "../src/operatorAgent/profiles/workshopAuthor.js";
import { runInHost, runWithOwner } from "../src/owner/context.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import {
  ALICE,
  BOB,
  HOST_OWNER,
  caller,
  mcpAs,
  project,
  resolveOwner,
  runCleanups,
  scratch,
  startHost,
  type Caller,
} from "./helpers/multiOwnerHost.js";

const previousHome = process.env.STAGEFLOW_HOME;
let workspace = "";

/** A fresh Stageflow home, and so a workspace of its own. */
async function freshHome(): Promise<void> {
  const home = await realpath(await scratch("sf-cat-home-"));
  process.env.STAGEFLOW_HOME = home;
  resetGlobalStageflowHomeForTests();
  workspace = path.join(home, "workspace");
}

const previousStateless = process.env.STAGEFLOW_MCP_STATELESS;

beforeEach(freshHome);

afterEach(async () => {
  await runCleanups();
  if (previousHome === undefined) delete process.env.STAGEFLOW_HOME;
  else process.env.STAGEFLOW_HOME = previousHome;
  resetGlobalStageflowHomeForTests();
  if (previousStateless === undefined) delete process.env.STAGEFLOW_MCP_STATELESS;
  else process.env.STAGEFLOW_MCP_STATELESS = previousStateless;
});

const IO = { input: { schema: { type: "object" } }, output: { schema: { type: "object" } } };
const STAGE = { id: "work", system_prompt: "x", model: "anthropic/claude-sonnet-4-5", io: IO };
const exists = (file: string) => access(file).then(() => true, () => false);
const at = (root: string) => `?project_root=${encodeURIComponent(root)}`;

const MANIFEST = `version: 1
catalog:
  pipelines: [pipelines]
  tasks: [tasks]
  triggers: [triggers]
  evals: [evals]
  datasets: [datasets]
  patterns:
    pipeline: "*.pipeline.yaml"
    task: "*.task.yaml"
    trigger: "*.trigger.yaml"
    eval: "*.eval.yaml"
    dataset: ["*.dataset.jsonl"]
`;

/** A catalog holding one of each kind, every id and goal marked with `tag`. */
async function seed(root: string, tag: string, options: { schedule?: boolean } = {}): Promise<void> {
  const files: Record<string, string> = {
    "stageflow.yaml": MANIFEST,
    [`pipelines/${tag}-pipe.pipeline.yaml`]: `id: ${tag}-pipe\nstages:\n  - id: work\n    system_prompt: Secret prompt of ${tag}.\n    model: anthropic/claude-sonnet-4-5\n    io:\n      input: { schema: { type: object } }\n      output: { schema: { type: object } }\n`,
    [`tasks/${tag}-task.task.yaml`]: `id: ${tag}-task\ngoal: Secret goal of ${tag}\n`,
    [`triggers/${tag}-trigger.trigger.yaml`]: options.schedule
      ? `id: ${tag}-trigger\npipeline: ${tag}-pipe\ntask: ${tag}-task\nkind: schedule\nschedule:\n  cron: "0 3 * * *"\nenabled: true\n`
      : `id: ${tag}-trigger\npipeline: ${tag}-pipe\ntask: ${tag}-task\nkind: manual\nenabled: true\n`,
    [`evals/${tag}-eval.eval.yaml`]: `version: 1\nid: ${tag}-eval\nname: Secret eval of ${tag}\ntype: capability\ntarget:\n  kind: stage\n  pipeline: ../pipelines/${tag}-pipe.pipeline.yaml\n  stage: work\ndataset: ../datasets/${tag}-data.dataset.jsonl\ngraders:\n  - id: shape\n    type: schema\n`,
    [`datasets/${tag}-data.dataset.jsonl`]: `{"id":"c001","title":"Secret case of ${tag}","input":{"goal":"Secret input of ${tag}"}}\n`,
  };
  for (const [relative, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), content);
  }
}

async function host(options: { defaults?: boolean; blobs?: MemoryBlobStore } = {}) {
  const hostRoot = await project("sf-cat-host-");
  const base = await realpath(await scratch("sf-cat-owners-"));
  const rootA = path.join(base, "alice");
  const rootB = path.join(base, "bob");
  await mkdir(rootA);
  await mkdir(rootB);
  await seed(rootA, "alice");
  await seed(rootB, "bob");
  process.env.STAGEFLOW_MCP_STATELESS = "1";
  const running = await startHost(hostRoot, new MemoryAgentStore(), new MemoryTimerStore(), {
    resolveOwner,
    ...(options.blobs ? { blobs: options.blobs } : {}),
    ...(options.defaults ? { defaultProjectRoot: (owner) => path.join(base, owner.id) } : {}),
  });
  await seed(workspace, "host");
  const asHost = caller(running, HOST_OWNER);
  const asAlice = caller(running, ALICE);
  const asBob = caller(running, BOB);
  if (!options.defaults) {
    expect((await asAlice("POST", "/api/projects", { project_root: rootA })).status).toBe(200);
    expect((await asBob("POST", "/api/projects", { project_root: rootB })).status).toBe(200);
  }
  return { running, hostRoot, base, rootA, rootB, asHost, asAlice, asBob };
}

const LISTS = ["/api/pipelines", "/api/tasks", "/api/triggers", "/api/evals", "/api/datasets"] as const;
const MCP_LISTS: Array<[string, Record<string, unknown>]> = [
  ["list_catalog", { kind: "pipelines" }],
  ["list_catalog", { kind: "tasks" }],
  ["get_trigger", {}],
  ["get_eval", {}],
];

const rootsOf = async (call: Caller) =>
  ((await call("GET", "/api/health")).body.catalog_roots as Array<{ project_root: string; read_only: boolean }>);

/** Every HTTP write of a catalog file, aimed at `root` (no `project_root` when undefined). */
function httpWrites(root: string | undefined): Array<[string, string, Record<string, unknown>]> {
  const to = root === undefined ? {} : { project_root: root };
  const draft = { directory: "pipelines", draft: { pipeline: { id: "added", stages: [STAGE] } }, pipelineFilename: "added.pipeline.yaml" };
  return [
    ["POST", "/api/tasks", { ...to, directory: "tasks", id: "added", goal: "added" }],
    ["POST", "/api/tasks/import", { ...to, repo: "o/r", number: 1, directory: "tasks" }],
    ["POST", "/api/stages", { ...to, pipeline_directory: "pipelines", filename: "added.yaml", id: "added", system_prompt: "x" }],
    ["POST", "/api/pipelines", { ...to, directory: "pipelines", id: "added", stages: [STAGE] }],
    ["PUT", "/api/catalog/file", { ...to, path: "tasks/added.task.yaml", content: "id: added\ngoal: added\n", create: true }],
    ["POST", "/api/drafts/create", { ...to, ...draft }],
    ["POST", "/api/drafts/overwrite", { ...to, ...draft }],
    ["POST", "/api/triggers", { ...to, id: "added", pipeline: "host-pipe", task: "host-task", kind: "schedule", schedule: { cron: "* * * * *" }, enabled: true }],
    ["POST", "/api/evals", { ...to, definition: { version: 1, id: "added" } }],
    ["POST", "/api/evals/sample", { ...to }],
    ["POST", "/api/datasets", { ...to, cases: [], directory: "datasets", id: "added" }],
  ];
}

/** Every MCP write of a catalog file. */
function mcpWrites(root: string | undefined): Array<[string, Record<string, unknown>]> {
  const to = root === undefined ? {} : { project_root: root };
  return [
    ["write_task", { ...to, mode: "create", directory: "tasks", id: "added", goal: "added" }],
    ["write_pipeline", { ...to, mode: "create", directory: "pipelines", id: "added", stages: [STAGE] }],
    ["write_stage", { ...to, mode: "update", path: "tasks/added.task.yaml", content: "id: added\ngoal: added\n" }],
    ["save_trigger", { ...to, mode: "create", id: "added", pipeline: "host-pipe", task: "host-task", kind: "manual", enabled: true }],
    ["save_eval", { ...to, mode: "create", definition: { version: 1, id: "added" } }],
    ["save_dataset", { ...to, mode: "create", cases: [{ id: "c1", input: {} }], name: "added" }],
  ];
}

/** Changes of items that exist, named by id in `root`. */
function httpChanges(root: string | undefined, tag: string): Array<[string, string, Record<string, unknown>]> {
  const to = root === undefined ? {} : { project_root: root };
  const query = root === undefined ? "" : at(root);
  return [
    ["PUT", `/api/tasks/${tag}-task${query}`, { goal: "changed" }],
    ["PATCH", `/api/triggers/${tag}-trigger`, { enabled: false }],
    ["PUT", `/api/triggers/${tag}-trigger`, { ...to, pipeline: `${tag}-pipe`, task: `${tag}-task`, kind: "manual", enabled: false }],
    ["PUT", `/api/evals/${tag}-eval`, { ...to, yaml: "version: 1\n", base_hash: "x" }],
    ["PATCH", `/api/datasets/${tag}-data/cases`, { ...to, base_hash: "x", ops: [{ op: "delete", id: "c001" }] }],
    ["POST", `/api/datasets/${tag}-data/convert`, { ...to, base_hash: "x" }],
  ];
}

const snapshot = async (root: string, tag: string) =>
  Promise.all(
    [
      `tasks/${tag}-task.task.yaml`,
      `triggers/${tag}-trigger.trigger.yaml`,
      `evals/${tag}-eval.eval.yaml`,
      `datasets/${tag}-data.dataset.jsonl`,
      `pipelines/${tag}-pipe.pipeline.yaml`,
    ].map((file) => readFile(path.join(root, file), "utf8")),
  );

const PLANTED = ["tasks/added.task.yaml", "pipelines/added.pipeline.yaml", "pipelines/added.yaml", "triggers/added.trigger.yaml", "evals/added.eval.yaml"];
const expectNothingAdded = async (root: string) => {
  for (const file of PLANTED) expect(await exists(path.join(root, file)), `${root}/${file}`).toBe(false);
};

describe("the catalog of a Host that serves several owners", () => {
  it("keeps one owner's workspace task out of reach of another", async () => {
    const { asAlice, asBob } = await host();
    const written = await asAlice("POST", "/api/tasks", { project_root: "workspace", directory: "tasks", id: "added", goal: "Alice only" });
    expect(written.body.code).toBe("project_root_not_owned");
    expect(written.status).toBe(400);
    expect(JSON.stringify((await asBob("GET", "/api/tasks")).body)).not.toContain("Alice only");
    await expectNothingAdded(workspace);
  });

  it("shows the workspace read-only to other owners when the Host names no default root, and lets them run from it", async () => {
    const { asAlice, rootA, running } = await host();
    const roots = await rootsOf(asAlice);
    expect(roots.map((root) => [root.project_root, root.read_only])).toEqual([[rootA, false], ["workspace", true]]);
    expect(JSON.stringify((await asAlice("GET", "/api/tasks?project_root=workspace")).body)).toContain("Secret goal of host");
    // Shared content stays readable: evals, datasets, skills and a project check.
    expect(JSON.stringify((await asAlice("GET", "/api/evals")).body)).toContain("host-eval");
    expect(JSON.stringify((await asAlice("GET", "/api/datasets")).body)).toContain("host-data");
    expect((await asAlice("GET", "/api/skills")).status).toBe(200);
    expect((await asAlice("POST", "/api/catalog/validate", {})).status).toBe(200);

    const before = await snapshot(workspace, "host");
    for (const [method, route, body] of [...httpWrites("workspace"), ...httpChanges("workspace", "host")]) {
      const refused = await asAlice(method, route, body);
      expect([400, 403], `${method} ${route} ${JSON.stringify(refused.body)}`).toContain(refused.status);
      expect(JSON.stringify(refused.body), `${method} ${route}`).toContain("project_root_not_owned");
    }
    for (const [name, args] of mcpWrites("workspace")) {
      const refused = await mcpAs(running, ALICE, name, args);
      expect(refused.isError, `${name} ${JSON.stringify(refused.payload)}`).toBe(true);
      expect(JSON.stringify(refused.payload), name).toContain("project_root_not_owned");
    }
    // A change named by id alone finds the shared item and is refused too.
    for (const [method, route, body] of httpChanges(undefined, "host")) {
      const refused = await asAlice(method, route, body);
      expect(refused.status, `${method} ${route} ${JSON.stringify(refused.body)}`).toBeGreaterThanOrEqual(400);
    }
    // No default root to write to: a write with no project_root is refused, never sent to the workspace.
    for (const [method, route, body] of httpWrites(undefined)) {
      const refused = await asAlice(method, route, body);
      expect(refused.status, `${method} ${route} ${JSON.stringify(refused.body)}`).toBeGreaterThanOrEqual(400);
    }
    for (const [name, args] of mcpWrites(undefined)) {
      const refused = await mcpAs(running, ALICE, name, args);
      expect(refused.isError, `${name} ${JSON.stringify(refused.payload)}`).toBe(true);
    }
    await expectNothingAdded(workspace);
    await expectNothingAdded(rootA);
    expect(await snapshot(workspace, "host")).toEqual(before);

    const started = await asAlice("POST", "/api/runs", { project_root: "workspace", pipeline: "pipelines/host-pipe.pipeline.yaml", task: "tasks/host-task.task.yaml" });
    expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
    // A shared trigger fired by hand runs as the caller, never as the Host owner.
    const fired = await asAlice("POST", "/api/triggers/host-trigger/fire?project_root=workspace");
    expect(fired.status, JSON.stringify(fired.body)).toBe(202);
    await expect(running.store.readRunMeta(HOST_OWNER, String(fired.body.runId))).rejects.toThrow(/Run not found/);
    await expect(running.store.readRunMeta(ALICE, String(fired.body.runId))).resolves.toBeDefined();
  });

  it("lists each owner's default root alone, from its first request, and hides the workspace by name", async () => {
    const { asAlice, asBob, asHost, rootA, rootB, running } = await host({ defaults: true });
    for (const [call, root] of [[asAlice, rootA], [asBob, rootB]] as const) {
      expect((await rootsOf(call)).map((entry) => [entry.project_root, entry.read_only])).toEqual([[root, false]]);
    }
    expect((await rootsOf(asHost)).some((entry) => entry.project_root === "workspace" && !entry.read_only)).toBe(true);
    for (const list of LISTS) {
      const body = JSON.stringify((await asAlice("GET", `${list}?project_root=workspace`)).body);
      expect(body, list).not.toContain("Secret");
      expect(body, list).not.toContain("host-");
    }
  });

  it("lets neither owner list, read, run, change or delete what the other keeps, over HTTP and MCP", async () => {
    for (const defaults of [true, false]) {
      const { asBob, asAlice, rootA, running } = await host({ defaults });
      // Each owner sees its own.
      for (const list of LISTS) expect(JSON.stringify((await asAlice("GET", list)).body), list).toContain("alice-");
      const before = await snapshot(rootA, "alice");

      for (const list of [...LISTS, ...LISTS.map((list) => `${list}${at(rootA)}`)]) {
        const listed = JSON.stringify((await asBob("GET", list)).body);
        expect(listed, list).not.toContain("alice-");
        expect(listed, list).not.toContain("of alice");
      }
      for (const [name, args] of [...MCP_LISTS, ...MCP_LISTS.map(([name, args]) => [name, { ...args, project_root: rootA }] as const)]) {
        const listed = JSON.stringify((await mcpAs(running, BOB, name, args)).payload);
        expect(listed, name).not.toContain("Secret goal of alice");
        expect(listed, name).not.toContain("alice-pipe");
        expect(listed, name).not.toContain("Secret eval of alice");
      }

      const reads = (root: string | undefined): string[] => {
        const query = root === undefined ? "" : at(root);
        const amp = root === undefined ? "?" : `${query}&`;
        return [
          `/api/tasks/alice-task${query}`,
          `/api/triggers/alice-trigger${query}`,
          `/api/triggers/alice-trigger/status${query}`,
          `/api/evals/alice-eval${query}`,
          `/api/datasets/alice-data${query}`,
          `/api/catalog/file${amp}path=tasks/alice-task.task.yaml`,
          `/api/catalog/files${amp}ext=.yaml`,
        ];
      };
      for (const route of [...reads(rootA), ...reads(undefined)]) {
        const read = await asBob("GET", route);
        const body = JSON.stringify(read.body);
        expect(body, route).not.toContain("Secret");
        expect(body, route).not.toContain("alice-pipe");
      }
      for (const [name, args] of [
        ["read_pipeline", { view: "package", path: "pipelines/alice-pipe.pipeline.yaml" }],
        ["read_pipeline", { view: "dag", path: "pipelines/alice-pipe.pipeline.yaml" }],
        ["get_trigger", { id: "alice-trigger" }],
        ["get_eval", { eval_id: "alice-eval" }],
        ["validate", { kind: "task", task: "tasks/alice-task.task.yaml" }],
        ["validate", { kind: "catalog" }],
      ] as const) {
        for (const extra of [{}, { project_root: rootA }]) {
          const read = await mcpAs(running, BOB, name, { ...args, ...extra });
          expect(JSON.stringify(read.payload), name).not.toContain("Secret");
        }
      }

      // Run.
      for (const [method, route, body] of [
        ["POST", "/api/runs", { project_root: rootA, pipeline: "pipelines/alice-pipe.pipeline.yaml", task: "tasks/alice-task.task.yaml" }],
        ["POST", `/api/triggers/alice-trigger/fire${at(rootA)}`, {}],
        ["POST", "/api/triggers/alice-trigger/fire", {}],
        ["POST", "/api/evals/alice-eval/runs", { project_root: rootA }],
        ["POST", "/api/evals/alice-eval/runs", {}],
      ] as const) {
        const refused = await asBob(method, route, body);
        expect(refused.status, `${method} ${route}`).toBeGreaterThanOrEqual(400);
        expect(JSON.stringify(refused.body), route).not.toContain("Secret");
      }
      for (const [name, args] of [
        ["start_run", { project_root: rootA, pipeline: "pipelines/alice-pipe.pipeline.yaml", task_path: "tasks/alice-task.task.yaml" }],
        ["fire_trigger", { id: "alice-trigger" }],
        ["fire_trigger", { id: "alice-trigger", project_root: rootA }],
        ["run_eval", { eval_id: "alice-eval" }],
      ] as const) {
        const refused = await mcpAs(running, BOB, name, args);
        expect(refused.isError, `${name} ${JSON.stringify(refused.payload)}`).toBe(true);
      }

      // Change and delete.
      for (const [method, route, body] of [...httpWrites(rootA), ...httpChanges(rootA, "alice"), ...httpChanges(undefined, "alice")]) {
        const refused = await asBob(method, route, body);
        expect(refused.status, `${method} ${route} ${JSON.stringify(refused.body)}`).toBeGreaterThanOrEqual(400);
      }
      for (const [name, args] of [
        ...mcpWrites(rootA),
        ["save_trigger", { mode: "update", id: "alice-trigger", enabled: false }],
        ["save_trigger", { mode: "update", id: "alice-trigger", enabled: false, project_root: rootA }],
        ["write_task", { mode: "update", id: "alice-task", goal: "changed", project_root: rootA }],
      ] as const) {
        const refused = await mcpAs(running, BOB, name, args);
        expect(refused.isError, `${name} ${JSON.stringify(refused.payload)}`).toBe(true);
      }
      await expectNothingAdded(rootA);
      expect(await snapshot(rootA, "alice")).toEqual(before);
      await runCleanups();
      await freshHome();
    }
  }, 120_000);

  it("writes to the owner's own default root when no project_root is named", async () => {
    const { asAlice, rootA, running } = await host({ defaults: true });
    for (const [method, route, body] of httpWrites(undefined)) {
      if (route === "/api/tasks") {
        const written = await asAlice(method, route, body);
        expect(written.status, JSON.stringify(written.body)).toBe(201);
      }
    }
    const piped = await mcpAs(running, ALICE, "write_pipeline", { mode: "create", directory: "pipelines", id: "added", stages: [STAGE] });
    expect(piped.isError, JSON.stringify(piped.payload)).toBe(false);
    expect(await exists(path.join(rootA, "tasks", "added.task.yaml"))).toBe(true);
    expect(await exists(path.join(rootA, "pipelines", "added.pipeline.yaml"))).toBe(true);
    await expectNothingAdded(workspace);
  });

  it("makes a default root usable when its first write finds it empty", async () => {
    const { running, base } = await host({ defaults: true });
    const carol = caller(running, (await import("../src/owner/ownerScope.js")).ownerScope("carol"));
    const root = path.join(base, "carol");
    expect((await rootsOf(carol)).map((entry) => entry.project_root)).toEqual([root]);
    const written = await carol("POST", "/api/tasks", { directory: "tasks", id: "added", goal: "mine" });
    expect(written.status, JSON.stringify(written.body)).toBe(201);
    expect(JSON.stringify((await carol("GET", "/api/tasks")).body)).toContain("mine");
  });

  it("holds the Workshop's save to the chat owner's own root", async () => {
    for (const defaults of [true, false]) {
      const { running, hostRoot, rootA, rootB } = await host({ defaults });
      // The Host's cwd is the save tool's default root, as the operator host passes it.
      const save = createWorkshopAuthorTools(undefined, { projectRoot: hostRoot, hostStore: running.store })
        .find((tool) => tool.name === "save")!;
      const draft = { pipeline: { id: "added", stages: [STAGE] } };
      const saveAs = async (projectRoot?: string) => {
        let context: unknown = { draft, ...(projectRoot !== undefined ? { projectRoot } : {}) };
        return runInHost(HOST_OWNER, () => runWithOwner(ALICE, () => save.handler({ directory: "pipelines", mode: "create" }, {
          getContext: () => context,
          setContext: (next: unknown) => { context = next; },
        } as never)));
      };
      for (const root of ["workspace", workspace, rootB, hostRoot]) {
        expect((await saveAs(root)).ok, root).toBe(false);
      }
      await expectNothingAdded(workspace);
      await expectNothingAdded(hostRoot);
      await expectNothingAdded(rootB);
      // With nothing bound it goes to Alice's default root, and is refused when she has none.
      expect((await saveAs()).ok, String(defaults)).toBe(defaults);
      expect(await exists(path.join(rootA, "pipelines", "added.pipeline.yaml"))).toBe(defaults);
      await runCleanups();
      await freshHome();
    }
  }, 120_000);

  it("leaves the Host owner as it was", async () => {
    const { asHost, running } = await host({ defaults: true });
    const written = await asHost("POST", "/api/tasks", { directory: "tasks", id: "added", goal: "host" });
    expect(written.status, JSON.stringify(written.body)).toBe(201);
    expect(await exists(path.join(workspace, "tasks", "added.task.yaml"))).toBe(true);
    const piped = await mcpAs(running, HOST_OWNER, "write_pipeline", { mode: "create", directory: "pipelines", id: "added", stages: [STAGE] });
    expect(piped.isError, JSON.stringify(piped.payload)).toBe(false);
    expect((await asHost("PATCH", "/api/triggers/host-trigger", { enabled: false })).status).toBe(200);
  });

  it("gives another owner no root that reaches into the Host owner's folders", async () => {
    const { running, hostRoot, asAlice, asHost } = await host();
    await seed(hostRoot, "root");
    const home = process.env.STAGEFLOW_HOME!;
    const reaching = [path.join(workspace, "tasks"), home, path.join(hostRoot, "triggers"), path.dirname(hostRoot)];
    for (const folder of reaching) {
      await asAlice("POST", "/api/projects", { project_root: folder });
      expect((await rootsOf(asAlice)).map((entry) => entry.project_root), folder).not.toContain(folder);
      for (const [method, route, body] of httpWrites(folder)) {
        const refused = await asAlice(method, route, body);
        expect(refused.status, `${method} ${route} ${folder} ${JSON.stringify(refused.body)}`).toBeGreaterThanOrEqual(400);
      }
      for (const [name, args] of mcpWrites(folder)) {
        expect((await mcpAs(running, ALICE, name, args)).isError, `${name} ${folder}`).toBe(true);
      }
    }
    await expectNothingAdded(workspace);
    await expectNothingAdded(hostRoot);
    expect(JSON.stringify((await asHost("GET", "/api/triggers")).body)).not.toContain("added");
  });

  it("keeps what another owner's manifest or links point at inside that owner's root", async () => {
    for (const via of ["manifest", "links"] as const) {
      const { running, asBob, rootA, rootB, asHost } = await host();
      const kinds = ["pipelines", "tasks", "triggers", "evals", "datasets"];
      if (via === "manifest") {
        const up = (kind: string) => `[${kind}, ../alice/${kind}]`;
        await writeFile(path.join(rootB, "stageflow.yaml"), MANIFEST.replace(/(pipelines|tasks|triggers|evals|datasets): \[\1\]/g, (_, kind: string) => `${kind}: ${up(kind)}`));
      } else {
        for (const kind of kinds) {
          await symlink(path.join(rootA, kind), path.join(rootB, kind, "linked"));
          const files: Record<string, string> = { pipelines: "alice-pipe.pipeline.yaml", tasks: "alice-task.task.yaml", triggers: "alice-trigger.trigger.yaml", evals: "alice-eval.eval.yaml", datasets: "alice-data.dataset.jsonl" };
          await symlink(path.join(rootA, kind, files[kind]!), path.join(rootB, kind, files[kind]!));
        }
      }
      for (const list of LISTS) {
        const listed = JSON.stringify((await asBob("GET", list)).body);
        expect(listed, `${via} ${list}`).toContain("bob-");
        expect(listed, `${via} ${list}`).not.toContain("alice");
      }
      for (const [name, args] of MCP_LISTS) {
        expect(JSON.stringify((await mcpAs(running, BOB, name, args)).payload), `${via} ${name}`).not.toContain("Secret goal of alice");
      }
      for (const route of ["/api/tasks/alice-task", "/api/evals/alice-eval", "/api/datasets/alice-data", "/api/triggers/alice-trigger"]) {
        expect((await asBob("GET", route)).status, `${via} ${route}`).toBeGreaterThanOrEqual(400);
      }
      // An eval of Bob's own that names a dataset outside his root reads none of it.
      await writeFile(path.join(rootB, "evals", "bob-eval.eval.yaml"), (await readFile(path.join(rootB, "evals", "bob-eval.eval.yaml"), "utf8")).replace("../datasets/bob-data.dataset.jsonl", "../../alice/datasets/alice-data.dataset.jsonl"));
      // One case more than Bob's own, so a count of Alice's cases would show.
      await writeFile(path.join(rootA, "datasets", "alice-data.dataset.jsonl"), `{"id":"c001","input":{}}\n{"id":"c002","input":{}}\n`);
      const evalOfBob = (await asBob("GET", "/api/evals/bob-eval")).body;
      expect(JSON.stringify(evalOfBob)).not.toContain("c002");
      const listedEvals = (await asBob("GET", "/api/evals")).body.items as Array<{ id: string; cases?: number; dataset_cases?: number }>;
      expect(JSON.stringify(listedEvals.find((item) => item.id === "bob-eval")), via).not.toMatch(/cases":2/);
      // A target pipeline outside the root is not read either.
      await writeFile(path.join(rootB, "evals", "bob-eval.eval.yaml"), (await readFile(path.join(rootB, "evals", "bob-eval.eval.yaml"), "utf8")).replace("../pipelines/bob-pipe.pipeline.yaml", "../../alice/pipelines/alice-pipe.pipeline.yaml").replace("stage: work", "stage: missing"));
      expect(JSON.stringify((await asBob("GET", "/api/evals/bob-eval")).body)).not.toContain("stages: work");
      // The Host owner's scans are unchanged.
      await writeFile(path.join(workspace, "stageflow.yaml"), MANIFEST.replace("tasks: [tasks]", `tasks: [tasks, ${path.relative(workspace, path.join(rootA, "tasks"))}]`));
      expect(JSON.stringify((await asHost("GET", "/api/tasks")).body)).toContain("Secret goal of alice");
      await runCleanups();
      await freshHome();
    }
  }, 120_000);

  it("treats another letter case of a folder as that folder", async (context) => {
    const { asAlice, asBob, rootA, hostRoot } = await host();
    const upper = (folder: string) => path.join(path.dirname(folder), path.basename(folder).toUpperCase());
    // Only a case-insensitive filesystem has a second spelling.
    if (!(await exists(upper(workspace)))) context.skip();
    for (const folder of [workspace, hostRoot, rootA]) {
      await asBob("POST", "/api/projects", { project_root: upper(folder) });
      const refused = await asBob("POST", "/api/tasks", { project_root: upper(folder), directory: "tasks", id: "added", goal: "added" });
      expect(refused.body.code, folder).toBe("project_root_not_owned");
      await expectNothingAdded(folder);
    }
    expect(JSON.stringify(await rootsOf(asBob))).not.toContain("HOST");
    // The other spelling of the workspace is the workspace, not a second root.
    expect((await rootsOf(asAlice)).map((root) => root.project_root.toLowerCase())).not.toContain(workspace.toLowerCase());
  });

  it("writes nothing through a link that leads out of the owner's root", async () => {
    const { running, asBob, rootA, rootB } = await host();
    for (const folder of ["tasks", "pipelines", "triggers", "evals", "datasets"]) {
      await symlink(path.join(rootA, folder), path.join(rootB, folder, "out"));
    }
    // A link to a file that is not there yet would be created where it points.
    await symlink(path.join(rootA, "tasks", "added.task.yaml"), path.join(rootB, "tasks", "added.task.yaml"));
    const before = await Promise.all(["tasks", "pipelines", "triggers", "evals", "datasets"].map((folder) => readdir(path.join(rootA, folder))));
    const to = { project_root: rootB };
    const writes: Array<[string, Record<string, unknown>]> = [
      ["/api/tasks", { ...to, directory: "tasks/out", id: "added", goal: "added" }],
      ["/api/tasks", { ...to, directory: "tasks", id: "added", goal: "added" }],
      ["/api/pipelines", { ...to, directory: "pipelines/out", id: "added", stages: [STAGE] }],
      ["/api/stages", { ...to, pipeline_directory: "pipelines/out", filename: "added.yaml", id: "added", system_prompt: "x" }],
      ["/api/triggers", { ...to, directory: "triggers/out", id: "added", pipeline: "bob-pipe", task: "bob-task", kind: "manual", enabled: true }],
      ["/api/drafts/create", { ...to, directory: "pipelines/out", draft: { pipeline: { id: "added", stages: [STAGE] } }, pipelineFilename: "added.pipeline.yaml" }],
      ["/api/evals", { ...to, directory: "evals/out", definition: { version: 1, id: "added", name: "a", type: "capability", target: { kind: "stage", pipeline: "../../pipelines/bob-pipe.pipeline.yaml", stage: "work" }, dataset: "../../datasets/bob-data.dataset.jsonl", graders: [{ id: "shape", type: "schema" }] } }],
      ["/api/datasets", { ...to, directory: "datasets/out", name: "added", cases: [{ input: {} }] }],
    ];
    for (const [route, body] of writes) {
      const response = await asBob("POST", route, body);
      expect(response.status, `${route} ${JSON.stringify(response.body)}`).toBeGreaterThanOrEqual(400);
    }
    for (const [name, args] of [
      ["write_task", { ...to, mode: "create", directory: "tasks/out", id: "added", goal: "added" }],
      ["write_pipeline", { ...to, mode: "create", directory: "pipelines/out", id: "added", stages: [STAGE] }],
    ] as const) {
      const result = await mcpAs(running, BOB, name, args);
      expect(result.isError, `${name} ${JSON.stringify(result.payload)}`).toBe(true);
    }
    const after = await Promise.all(["tasks", "pipelines", "triggers", "evals", "datasets"].map((folder) => readdir(path.join(rootA, folder))));
    expect(after).toEqual(before);
  });

  it("confines by the Host serving the request, whatever other Hosts the process runs", async () => {
    const blobs = new MemoryBlobStore();
    const { asBob, rootB } = await host({ blobs });
    // A second Host whose Host owner is Bob does not unconfine Bob on the first.
    await startHost(await project("sf-cat-second-"), new MemoryAgentStore(), new MemoryTimerStore(), {
      blobs,
      resolveOwner: (input) => (input.surface === "system" ? BOB : resolveOwner(input)),
    });
    await writeFile(path.join(rootB, "stageflow.yaml"), MANIFEST.replace("tasks: [tasks]", "tasks: [../alice/tasks]"));
    expect(JSON.stringify((await asBob("GET", `/api/tasks${at(rootB)}`)).body)).not.toContain("alice");
  });

  it("gives an owner the default root the Host names inside the workspace catalog", async () => {
    const hostRoot = await project("sf-cat-host-");
    const running = await startHost(hostRoot, new MemoryAgentStore(), new MemoryTimerStore(), {
      resolveOwner,
      defaultProjectRoot: (owner) => path.join(workspace, "owners", owner.id),
    });
    await seed(workspace, "host");
    const asAlice = caller(running, ALICE);
    const own = path.join(workspace, "owners", "alice");
    const written = await asAlice("POST", "/api/tasks", { directory: "tasks", id: "added", goal: "added" });
    expect(written.status, JSON.stringify(written.body)).toBe(201);
    expect(await exists(path.join(own, "tasks", "added.task.yaml"))).toBe(true);
    expect((await rootsOf(asAlice)).map((root) => [root.project_root, root.read_only])).toEqual([[own, false]]);
    expect((await rootsOf(caller(running, BOB))).map((root) => root.project_root)).toEqual([path.join(workspace, "owners", "bob")]);
    expect((await caller(running, BOB)("POST", "/api/tasks", { project_root: own, directory: "tasks", id: "b", goal: "b" })).status).toBe(400);
  });
});

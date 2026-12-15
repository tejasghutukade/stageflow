import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRunStore } from "../src/runstore/createStore.js";

const { mockPullsList } = vi.hoisted(() => ({ mockPullsList: vi.fn() }));
vi.mock("octokit", () => ({
  Octokit: class {
    rest = { pulls: { list: mockPullsList } };
  },
}));

import {
  GithubPollSource,
  defaultCreateGithubClient,
  deriveGithubAction,
  type GithubPollClient,
  type GithubPollResponse,
  type GithubPullItem,
} from "../src/runtime/githubPollSource.js";
import type { TriggerFireEvent } from "../src/runtime/triggerPort.js";
import { clearFindManifestRootCacheForTests } from "../src/project/findManifestRoot.js";
import { clearFindProjectRootCacheForTests } from "../src/project/findProjectRoot.js";
import { initTempGitRepo } from "./helpers/projectContext.js";
import { bindStageflowHomeForTests } from "./helpers/workspaceTestHarness.js";

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const stageFixture = path.join(fixtures, "stages", "clarify.yaml");
const triggerFixture = (name: string) => path.join(fixtures, "triggers", name);

async function seedCatalog(root: string, triggerFixtureNames: string[]): Promise<void> {
  await mkdir(path.join(root, "pipelines"), { recursive: true });
  await mkdir(path.join(root, "stages"), { recursive: true });
  await mkdir(path.join(root, "tasks"), { recursive: true });
  await mkdir(path.join(root, "triggers"), { recursive: true });

  await writeFile(
    path.join(root, "stageflow.yaml"),
    "version: 1\ncatalog:\n  pipelines:\n    - pipelines\n  tasks:\n    - tasks\n  triggers:\n    - triggers\n",
  );
  await writeFile(
    path.join(root, "pipelines", "hello.pipeline.yaml"),
    "id: hello\nstages:\n  - id: clarify\n    uses: ../stages/clarify.yaml\n",
  );
  await writeFile(path.join(root, "stages", "clarify.yaml"), await readFile(stageFixture, "utf8"));
  await writeFile(
    path.join(root, "tasks", "my-task.task.yaml"),
    "id: my-task\ngoal: Say hello\n",
  );
  for (const name of triggerFixtureNames) {
    await writeFile(path.join(root, "triggers", name), await readFile(triggerFixture(name), "utf8"));
  }
}

async function mkdtempHome(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "sf-github-source-home-"));
}

async function storeForCatalog(catalogRoot: string) {
  const home = await mkdtempHome();
  bindStageflowHomeForTests(home);
  const store = createRunStore({ rootDir: home });
  await store.ensureProject(LOCAL_OWNER, catalogRoot);
  return store;
}

function makePr(overrides: Partial<GithubPullItem> & { number: number }): GithubPullItem {
  return {
    title: `PR #${overrides.number}`,
    html_url: `https://github.com/acme/repo/pull/${overrides.number}`,
    state: "open",
    merged_at: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    user: { login: "octocat" },
    ...overrides,
  };
}

function scriptedClient(responses: GithubPollResponse[]): {
  client: GithubPollClient;
  listPulls: ReturnType<typeof vi.fn>;
} {
  const listPulls = vi.fn();
  let call = 0;
  listPulls.mockImplementation(async () => {
    const response = responses[Math.min(call, responses.length - 1)];
    call += 1;
    return response;
  });
  return { client: { listPulls }, listPulls };
}

describe("GithubPollSource", () => {
  it("seeds the cursor on first sight without firing, then fires a dynamic-mode trigger for a new PR (single call per tick despite two triggers on the repo)", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await seedCatalog(root, ["github-dynamic.trigger.yaml", "github-catalog.trigger.yaml"]);
      clearFindProjectRootCacheForTests();

      const store = await storeForCatalog(root);
      const seedPr = makePr({ number: 1, updated_at: "2026-01-01T00:00:00.000Z" });
      const newPr = makePr({
        number: 2,
        title: "Add widget",
        created_at: "2026-01-02T00:00:00.000Z",
        updated_at: "2026-01-02T00:00:00.000Z",
      });

      const { client, listPulls } = scriptedClient([
        { status: 200, etag: "W/\"etag-1\"", items: [seedPr] },
        { status: 200, etag: "W/\"etag-2\"", items: [newPr, seedPr] },
      ]);

      const source = new GithubPollSource({
  owner: LOCAL_OWNER,
  timers: new MemoryTimerStore(),
        store,
        cwd: root,
        env: { GH_TOKEN: "test-token" },
        createGithubClient: () => client,
      });
      const onFire = vi.fn(async (_event: TriggerFireEvent) => {});

      await source.tick(onFire);
      expect(onFire).not.toHaveBeenCalled();
      expect(listPulls).toHaveBeenCalledTimes(1);

      await source.tick(onFire);

      expect(listPulls).toHaveBeenCalledTimes(2);
      expect(onFire).toHaveBeenCalledTimes(2);

      const dynamicCall = onFire.mock.calls.find((call) => call[0].triggerId === "github-dynamic");
      expect(dynamicCall?.[0].task).toMatchObject({
        goal: "Handle PR #2: Add widget",
        input: { number: 2, title: "Add widget", action: "opened", repo: "acme/widgets" },
      });

      const catalogCall = onFire.mock.calls.find((call) => call[0].triggerId === "github-catalog");
      expect(catalogCall?.[0]).toMatchObject({
        triggerId: "github-catalog",
        project_root: await realpath(root),
      });
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("discovers and fires triggers from a catalog root with no git repo at all", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-github-source-nogit-"));
    try {
      await seedCatalog(root, ["github-dynamic.trigger.yaml"]);
      clearFindProjectRootCacheForTests();
      clearFindManifestRootCacheForTests();

      const store = await storeForCatalog(root);
      const seedPr = makePr({ number: 1, updated_at: "2026-01-01T00:00:00.000Z" });
      const newPr = makePr({
        number: 2,
        title: "Add widget",
        created_at: "2026-01-02T00:00:00.000Z",
        updated_at: "2026-01-02T00:00:00.000Z",
      });

      const { client } = scriptedClient([
        { status: 200, etag: "W/\"etag-1\"", items: [seedPr] },
        { status: 200, etag: "W/\"etag-2\"", items: [newPr, seedPr] },
      ]);

      const source = new GithubPollSource({
  owner: LOCAL_OWNER,
  timers: new MemoryTimerStore(),
        store,
        cwd: root,
        env: { GH_TOKEN: "test-token" },
        createGithubClient: () => client,
      });
      const onFire = vi.fn(async (_event: TriggerFireEvent) => {});

      await source.tick(onFire);
      expect(onFire).not.toHaveBeenCalled();

      await source.tick(onFire);
      expect(onFire).toHaveBeenCalledTimes(1);
      expect(onFire.mock.calls[0][0].triggerId).toBe("github-dynamic");
    } finally {
      clearFindProjectRootCacheForTests();
      clearFindManifestRootCacheForTests();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not re-fire when the repo is unchanged (304)", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await seedCatalog(root, ["github-dynamic.trigger.yaml"]);
      clearFindProjectRootCacheForTests();

      const store = await storeForCatalog(root);
      const seedPr = makePr({ number: 1 });
      const newPr = makePr({
        number: 2,
        created_at: "2026-01-02T00:00:00.000Z",
        updated_at: "2026-01-02T00:00:00.000Z",
      });

      const { client, listPulls } = scriptedClient([
        { status: 200, etag: "W/\"etag-1\"", items: [seedPr] },
        { status: 200, etag: "W/\"etag-2\"", items: [newPr, seedPr] },
        { status: 304 },
      ]);

      const source = new GithubPollSource({
  owner: LOCAL_OWNER,
  timers: new MemoryTimerStore(),
        store,
        cwd: root,
        env: { GH_TOKEN: "test-token" },
        createGithubClient: () => client,
      });
      const onFire = vi.fn(async (_event: TriggerFireEvent) => {});

      await source.tick(onFire); // seed
      await source.tick(onFire); // fires once for newPr
      expect(onFire).toHaveBeenCalledTimes(1);

      await source.tick(onFire); // 304, unchanged
      expect(onFire).toHaveBeenCalledTimes(1);
      expect(listPulls).toHaveBeenCalledTimes(3);
      expect(listPulls.mock.calls[2][0]).toMatchObject({ etag: "W/\"etag-2\"" });
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("filters by event.match: only the matching action fires", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await seedCatalog(root, ["github-match-closed.trigger.yaml"]);
      clearFindProjectRootCacheForTests();

      const store = await storeForCatalog(root);
      const seedPr = makePr({ number: 1 });
      const openedPr = makePr({
        number: 2,
        state: "open",
        updated_at: "2026-01-02T00:00:00.000Z",
      });
      const closedPr = makePr({
        number: 3,
        state: "closed",
        merged_at: null,
        updated_at: "2026-01-03T00:00:00.000Z",
      });

      const { client } = scriptedClient([
        { status: 200, etag: "W/\"etag-1\"", items: [seedPr] },
        { status: 200, etag: "W/\"etag-2\"", items: [closedPr, openedPr, seedPr] },
      ]);

      const source = new GithubPollSource({
  owner: LOCAL_OWNER,
  timers: new MemoryTimerStore(),
        store,
        cwd: root,
        env: { GH_TOKEN: "test-token" },
        createGithubClient: () => client,
      });
      const onFire = vi.fn(async (_event: TriggerFireEvent) => {});

      await source.tick(onFire); // seed
      await source.tick(onFire);

      expect(onFire).toHaveBeenCalledTimes(1);
      expect(onFire.mock.calls[0][0].task?.input).toMatchObject({ action: "closed", number: 3 });
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("skips a malformed event.config.repo with a logged warning without crashing the tick or blocking other valid triggers", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await seedCatalog(root, ["github-malformed-repo.trigger.yaml", "github-valid-repo.trigger.yaml"]);
      clearFindProjectRootCacheForTests();

      const store = await storeForCatalog(root);
      const seedPr = makePr({ number: 1 });
      const { client, listPulls } = scriptedClient([
        { status: 200, etag: "W/\"etag-1\"", items: [seedPr] },
      ]);
      const logError = vi.fn();

      const source = new GithubPollSource({
  owner: LOCAL_OWNER,
  timers: new MemoryTimerStore(),
        store,
        cwd: root,
        env: { GH_TOKEN: "test-token" },
        createGithubClient: () => client,
        logError,
      });
      const onFire = vi.fn(async (_event: TriggerFireEvent) => {});

      await expect(source.tick(onFire)).resolves.toBeUndefined();

      expect(listPulls).toHaveBeenCalledTimes(1);
      expect(listPulls.mock.calls[0][0]).toMatchObject({ owner: "acme", repo: "valid" });
      expect(logError).toHaveBeenCalledWith(expect.stringContaining("github-malformed"));
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("logs a clear error and skips the repo this tick when the secret is missing", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await seedCatalog(root, ["github-dynamic.trigger.yaml"]);
      clearFindProjectRootCacheForTests();

      const store = await storeForCatalog(root);
      const { client, listPulls } = scriptedClient([{ status: 200, items: [makePr({ number: 1 })] }]);
      const logError = vi.fn();

      const source = new GithubPollSource({
  owner: LOCAL_OWNER,
  timers: new MemoryTimerStore(),
        store,
        cwd: root,
        env: {},
        createGithubClient: () => client,
        logError,
      });
      const onFire = vi.fn(async (_event: TriggerFireEvent) => {});

      await source.tick(onFire);

      expect(listPulls).not.toHaveBeenCalled();
      expect(logError).toHaveBeenCalledWith(expect.stringContaining("GH_TOKEN"));
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("seeds heads on first sight without firing", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await seedCatalog(root, ["github-dynamic.trigger.yaml"]);
      clearFindProjectRootCacheForTests();

      const store = await storeForCatalog(root);
      const seedPr = makePr({
        number: 1,
        head_sha: "aaa111",
        updated_at: "2026-01-01T00:00:00.000Z",
      });
      const { client } = scriptedClient([{ status: 200, etag: "W/\"etag-1\"", items: [seedPr] }]);
      const source = new GithubPollSource({
  owner: LOCAL_OWNER,
  timers: new MemoryTimerStore(),
        store,
        cwd: root,
        env: { GH_TOKEN: "test-token" },
        createGithubClient: () => client,
      });
      const onFire = vi.fn(async (_event: TriggerFireEvent) => {});

      await source.tick(onFire);

      expect(onFire).not.toHaveBeenCalled();
      const headsRaw = await store.getTriggerAdapterState(LOCAL_OWNER, "github:acme/widgets", "heads");
      expect(JSON.parse(headsRaw!)).toEqual({ "1": "aaa111" });
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("backfills heads without firing when cursor exists from a pre-heads store", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await seedCatalog(root, []);
      await writeFile(
        path.join(root, "triggers", "github-opened.trigger.yaml"),
        [
          "id: github-opened",
          "pipeline: hello",
          "kind: event",
          "enabled: true",
          "event:",
          "  source: github.pull_request",
          "  match:",
          "    action: opened",
          "  config:",
          "    repo: acme/widgets",
          "    secretRef: GH_TOKEN",
          "",
        ].join("\n"),
      );
      clearFindProjectRootCacheForTests();

      const store = await storeForCatalog(root);
      await store.setTriggerAdapterState(
        LOCAL_OWNER,
        "github:acme/widgets",
        "cursor",
        JSON.stringify({ updatedAt: "2026-01-01T00:00:00.000Z", number: 1 }),
      );
      await store.setTriggerAdapterState(LOCAL_OWNER, "github:acme/widgets", "etag", "W/\"old\"");

      const agedPush = makePr({
        number: 98,
        head_sha: "sha-after-rebuild",
        created_at: "2025-12-01T00:00:00.000Z",
        updated_at: "2026-01-02T00:00:00.000Z",
      });
      const { client } = scriptedClient([
        { status: 200, etag: "W/\"etag-2\"", items: [agedPush] },
        {
          status: 200,
          etag: "W/\"etag-3\"",
          items: [
            makePr({
              number: 98,
              head_sha: "sha-later-push",
              created_at: "2025-12-01T00:00:00.000Z",
              updated_at: "2026-01-03T00:00:00.000Z",
            }),
          ],
        },
      ]);
      const source = new GithubPollSource({
  owner: LOCAL_OWNER,
  timers: new MemoryTimerStore(),
        store,
        cwd: root,
        env: { GH_TOKEN: "test-token" },
        createGithubClient: () => client,
      });
      const onFire = vi.fn(async (_event: TriggerFireEvent) => {});

      await source.tick(onFire);
      expect(onFire).not.toHaveBeenCalled();
      expect(JSON.parse((await store.getTriggerAdapterState(LOCAL_OWNER, "github:acme/widgets", "heads"))!)).toEqual({
        "98": "sha-after-rebuild",
      });

      await source.tick(onFire);
      expect(onFire).not.toHaveBeenCalled();
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("does not classify an aged unknown PR as opened after heads are present", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await seedCatalog(root, []);
      await writeFile(
        path.join(root, "triggers", "github-opened.trigger.yaml"),
        [
          "id: github-opened",
          "pipeline: hello",
          "kind: event",
          "enabled: true",
          "event:",
          "  source: github.pull_request",
          "  match:",
          "    action: opened",
          "  config:",
          "    repo: acme/widgets",
          "    secretRef: GH_TOKEN",
          "",
        ].join("\n"),
      );
      clearFindProjectRootCacheForTests();

      const store = await storeForCatalog(root);
      const seedPr = makePr({
        number: 1,
        head_sha: "seed",
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      });
      const coldAged = makePr({
        number: 50,
        head_sha: "cold-sha",
        created_at: "2025-06-01T00:00:00.000Z",
        updated_at: "2026-01-02T00:00:00.000Z",
      });
      const { client } = scriptedClient([
        { status: 200, etag: "W/\"etag-1\"", items: [seedPr] },
        { status: 200, etag: "W/\"etag-2\"", items: [coldAged, seedPr] },
      ]);
      const source = new GithubPollSource({
  owner: LOCAL_OWNER,
  timers: new MemoryTimerStore(),
        store,
        cwd: root,
        env: { GH_TOKEN: "test-token" },
        createGithubClient: () => client,
      });
      const onFire = vi.fn(async (_event: TriggerFireEvent) => {});

      await source.tick(onFire);
      await source.tick(onFire);

      expect(onFire).not.toHaveBeenCalled();
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("classifies a push-shaped PR (same number, new head_sha) as synchronize", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await seedCatalog(root, []);
      await writeFile(
        path.join(root, "triggers", "github-sync.trigger.yaml"),
        [
          "id: github-sync",
          "pipeline: hello",
          "kind: event",
          "enabled: true",
          "event:",
          "  source: github.pull_request",
          "  match:",
          "    action: synchronize",
          "  config:",
          "    repo: acme/widgets",
          "    secretRef: GH_TOKEN",
          "",
        ].join("\n"),
      );
      clearFindProjectRootCacheForTests();

      const store = await storeForCatalog(root);
      const seedPr = makePr({
        number: 7,
        head_sha: "sha-old",
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      });
      const pushedPr = makePr({
        number: 7,
        head_sha: "sha-new",
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-02T00:00:00.000Z",
      });
      const { client } = scriptedClient([
        { status: 200, etag: "W/\"etag-1\"", items: [seedPr] },
        { status: 200, etag: "W/\"etag-2\"", items: [pushedPr] },
      ]);
      const source = new GithubPollSource({
  owner: LOCAL_OWNER,
  timers: new MemoryTimerStore(),
        store,
        cwd: root,
        env: { GH_TOKEN: "test-token" },
        createGithubClient: () => client,
      });
      const onFire = vi.fn(async (_event: TriggerFireEvent) => {});

      await source.tick(onFire);
      expect(onFire).not.toHaveBeenCalled();

      await source.tick(onFire);
      expect(onFire).toHaveBeenCalledTimes(1);
      expect(onFire.mock.calls[0][0].task?.input).toMatchObject({
        action: "synchronize",
        number: 7,
        headSha: "sha-new",
      });
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("classifies metadata-only activity (same head_sha, newer updated_at) as updated", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await seedCatalog(root, []);
      await writeFile(
        path.join(root, "triggers", "github-updated.trigger.yaml"),
        [
          "id: github-updated",
          "pipeline: hello",
          "kind: event",
          "enabled: true",
          "event:",
          "  source: github.pull_request",
          "  match:",
          "    action: updated",
          "  config:",
          "    repo: acme/widgets",
          "    secretRef: GH_TOKEN",
          "",
        ].join("\n"),
      );
      clearFindProjectRootCacheForTests();

      const store = await storeForCatalog(root);
      const seedPr = makePr({
        number: 8,
        head_sha: "sha-same",
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-01T00:00:00.000Z",
      });
      const metaPr = makePr({
        number: 8,
        title: "Renamed",
        head_sha: "sha-same",
        created_at: "2026-01-01T00:00:00.000Z",
        updated_at: "2026-01-02T00:00:00.000Z",
      });
      const { client } = scriptedClient([
        { status: 200, etag: "W/\"etag-1\"", items: [seedPr] },
        { status: 200, etag: "W/\"etag-2\"", items: [metaPr] },
      ]);
      const source = new GithubPollSource({
  owner: LOCAL_OWNER,
  timers: new MemoryTimerStore(),
        store,
        cwd: root,
        env: { GH_TOKEN: "test-token" },
        createGithubClient: () => client,
      });
      const onFire = vi.fn(async (_event: TriggerFireEvent) => {});

      await source.tick(onFire);
      await source.tick(onFire);

      expect(onFire).toHaveBeenCalledTimes(1);
      expect(onFire.mock.calls[0][0].task?.input).toMatchObject({
        action: "updated",
        number: 8,
        headSha: "sha-same",
      });
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });
});

describe("deriveGithubAction", () => {
  it("returns opened when created_at equals updated_at", () => {
    expect(
      deriveGithubAction(
        makePr({
          number: 1,
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
          head_sha: "abc",
        }),
        "old",
      ),
    ).toBe("opened");
  });

  it("returns synchronize when the head SHA changed", () => {
    expect(
      deriveGithubAction(
        makePr({
          number: 1,
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-02T00:00:00.000Z",
          head_sha: "new",
        }),
        "old",
      ),
    ).toBe("synchronize");
  });

  it("returns updated when the head SHA is unchanged", () => {
    expect(
      deriveGithubAction(
        makePr({
          number: 1,
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-02T00:00:00.000Z",
          head_sha: "same",
        }),
        "same",
      ),
    ).toBe("updated");
  });

  it("returns opened on first sight of a PR created after the cursor even when timestamps differ", () => {
    expect(
      deriveGithubAction(
        makePr({
          number: 9,
          created_at: "2026-01-02T00:00:00.000Z",
          updated_at: "2026-01-02T00:01:00.000Z",
          head_sha: "pushed-before-poll",
        }),
        undefined,
        { updatedAt: "2026-01-01T00:00:00.000Z", number: 1 },
      ),
    ).toBe("opened");
  });

  it("returns updated when prior SHA is unknown for a PR created before the cursor", () => {
    expect(
      deriveGithubAction(
        makePr({
          number: 98,
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-03T00:00:00.000Z",
          head_sha: "sha-after-push",
        }),
        undefined,
        { updatedAt: "2026-01-02T00:00:00.000Z", number: 10 },
      ),
    ).toBe("updated");
  });
});

describe("defaultCreateGithubClient", () => {
  it("translates octokit's thrown 304 into a resolved not-modified response", async () => {
    mockPullsList.mockRejectedValueOnce(Object.assign(new Error("Not modified"), { status: 304 }));
    const client = defaultCreateGithubClient("fake-token");

    const response = await client.listPulls({ owner: "acme", repo: "widgets", etag: '"abc"' });

    expect(response).toEqual({ status: 304, items: [] });
  });

  it("still propagates a genuine error", async () => {
    mockPullsList.mockRejectedValueOnce(Object.assign(new Error("Bad credentials"), { status: 401 }));
    const client = defaultCreateGithubClient("fake-token");

    await expect(client.listPulls({ owner: "acme", repo: "widgets" })).rejects.toThrow(
      "Bad credentials",
    );
  });

  it("reads the token from a store: secretRef, and skips the tick without leaking when it is unset", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await seedCatalog(root, ["github-store.trigger.yaml"]);
      clearFindProjectRootCacheForTests();
      const store = await storeForCatalog(root);
      const tokens: string[] = [];
      const { client, listPulls } = scriptedClient([{ status: 200, items: [makePr({ number: 1 })] }]);
      const logError = vi.fn();
      const onFire = vi.fn(async (_event: TriggerFireEvent) => {});

      const missing = new GithubPollSource({
  owner: LOCAL_OWNER,
  timers: new MemoryTimerStore(),
        store, cwd: root, env: { GH_TOKEN: "env-token" }, logError,
        secrets: { get: () => undefined },
        createGithubClient: (token) => { tokens.push(token); return client; },
      });
      await missing.tick(onFire);
      expect(listPulls).not.toHaveBeenCalled();
      expect(logError).toHaveBeenCalledWith(expect.stringContaining("store:trigger.github-store.secret"));

      const present = new GithubPollSource({
  owner: LOCAL_OWNER,
  timers: new MemoryTimerStore(),
        store, cwd: root, env: {}, logError,
        secrets: { get: (name) => (name === "trigger.github-store.secret" ? "store-token" : undefined) },
        createGithubClient: (token) => { tokens.push(token); return client; },
      });
      await present.tick(onFire);
      expect(tokens).toEqual(["store-token"]);
      expect(listPulls).toHaveBeenCalledTimes(1);
      for (const call of logError.mock.calls) expect(String(call[0])).not.toContain("store-token");
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });
});

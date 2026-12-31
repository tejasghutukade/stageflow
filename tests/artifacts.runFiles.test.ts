import { cp, mkdir, realpath, rm } from "node:fs/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { runStageViaOpen, runtimeStageId, type StagePort } from "../src/agent/port.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { listRunPublishedFiles, readRunPublishedFile, runFilePath } from "../src/artifacts/runFiles.js";
import { attemptArtifactsDir } from "../src/runstore/workspaceLayout.js";
import { createPublishArtifactTool } from "../src/tools/publishArtifact.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { MemoryBlobStore } from "../src/blobs/memoryBlobStore.js";
import { ALICE, BOB, caller, memoryStores, poll, project, resolveOwner, runCleanups, scratch, startHost } from "./helpers/multiOwnerHost.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { FIXTURES_ROOT } from "./helpers/fixturePaths.js";

afterEach(runCleanups);

const PUBLISHED = "stages/publish-note/attempts/1/artifacts/note.md";
const UNPUBLISHED = "stages/publish-note/attempts/1/artifacts/scratch.md";

/** Writes `note.md` and `scratch.md`, publishes only `note.md`; each run writes its own text. */
function publishingAgent(): StagePort {
  let runs = 0;
  const fake = scriptedFakeAgent(
    Array.from({ length: 4 }, () => ({ type: "emit" as const, envelope: okEnvelope("publish-note", { artifacts: [] }) })),
  );
  return {
    openStage(input) {
      const stageId = runtimeStageId(input);
      const attempt = input.roots.attempt ?? 1;
      const dir = attemptArtifactsDir(input.roots.runWorkspaceDir, stageId, attempt);
      mkdirSync(dir, { recursive: true });
      runs += 1;
      writeFileSync(path.join(dir, "note.md"), `# Note of run ${runs}\n`);
      writeFileSync(path.join(dir, "scratch.md"), "not published\n");
      const tool = createPublishArtifactTool({
        owner: input.owner,
        runWorkspaceDir: input.roots.runWorkspaceDir,
        stageId,
        attempt,
        publish: input.publishArtifact!,
      });
      const session = fake.openStage(input);
      let published = false;
      return {
        ...session,
        async next() {
          if (!published) {
            published = true;
            const result = await tool.execute("call-1", { id: "note", kind: "static.markdown", title: "Note", path: "note.md" });
            expect(result.isError, JSON.stringify(result.details)).toBeUndefined();
          }
          return session.next();
        },
      };
    },
    runStage(input) {
      return runStageViaOpen(this, input);
    },
  };
}

describe("a run's published files after its workspace is gone", () => {
  it("lists and opens the first run's file after another run, for its owner only", async () => {
    const catalog = await realpath(await scratch("sf-runfiles-catalog-"));
    for (const dir of ["pipelines", "stages", "tasks"]) await cp(path.join(FIXTURES_ROOT, dir), path.join(catalog, dir), { recursive: true });
    await mkdir(path.join(catalog, "agents"), { recursive: true });
    const agents = new MemoryAgentStore();
    const timers = new MemoryTimerStore();
    const stores = memoryStores(await scratch("sf-runfiles-ws-"), agents, timers);
    const blobs = new MemoryBlobStore();
    const host = await startHost(await project("sf-runfiles-host-"), agents, timers, {
      stores,
      blobs,
      resolveOwner,
      agent: publishingAgent(),
    });
    const alice = caller(host, ALICE);
    const bob = caller(host, BOB);
    expect((await alice("POST", "/api/projects", { project_root: catalog })).status).toBe(200);
    const start = async () => {
      const started = await alice("POST", "/api/runs", {
        project_root: catalog,
        pipeline: "pipelines/publish-note.pipeline.yaml",
        task: "tasks/sample.task.yaml",
      });
      expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
      const runId = String(started.body.runId);
      await poll(async () => (await host.store.readRun(ALICE, runId)).status === "succeeded", "the run succeeds");
      return runId;
    };
    const open = async (runId: string, file: string, who = ALICE) => {
      const response = await fetch(`${host.url}/api/runs/${runId}/artifact?path=${encodeURIComponent(file)}`, {
        headers: { "x-test-owner": who.id },
      });
      return { status: response.status, text: await response.text() };
    };

    const first = await start();
    await rm(host.store.getWorkspaceDir(first), { recursive: true, force: true });
    const second = await start();

    const detail = await alice("GET", `/api/runs/${first}`);
    expect(detail.status).toBe(200);
    expect(detail.body.stages[0].artifacts).toEqual([PUBLISHED]);
    expect(await open(first, PUBLISHED)).toEqual({ status: 200, text: "# Note of run 1\n" });
    expect(await open(second, PUBLISHED)).toEqual({ status: 200, text: "# Note of run 2\n" });

    const unpublished = await open(first, UNPUBLISHED);
    expect(unpublished.status).toBe(404);
    expect(unpublished.text).not.toContain(path.dirname(host.store.getWorkspaceDir(first)));
    expect((await open(first, PUBLISHED, BOB)).status).toBe(404);
    expect((await bob("GET", `/api/runs/${first}`)).status).toBe(404);

    const artifacts = stores.artifacts!;
    expect((await listRunPublishedFiles(artifacts, ALICE, first)).map((file) => file.path)).toEqual([PUBLISHED]);
    expect(await listRunPublishedFiles(artifacts, BOB, first)).toEqual([]);
    expect((await readRunPublishedFile(artifacts, ALICE, first, PUBLISHED, blobs))?.toString()).toBe("# Note of run 1\n");
    expect(await readRunPublishedFile(artifacts, BOB, first, PUBLISHED, blobs)).toBeUndefined();
  });

  it("records only a file of the publishing attempt", () => {
    expect(runFilePath("s", 2, "a/b.md")).toBe("stages/s/attempts/2/artifacts/a/b.md");
    expect(runFilePath("s", 2, "stages/s/attempts/2/artifacts/b.md")).toBe("stages/s/attempts/2/artifacts/b.md");
    expect(runFilePath("s", 2, "stages/s/attempts/1/artifacts/b.md")).toBeUndefined();
    expect(runFilePath("s", 2, "../b.md")).toBeUndefined();
    expect(runFilePath("s", 2, "/etc/passwd")).toBeUndefined();
  });
});

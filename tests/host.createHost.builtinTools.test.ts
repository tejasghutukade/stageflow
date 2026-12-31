import { EventEmitter } from "node:events";
import { cp, mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import type { StagePort, StageRunInput } from "../src/agent/port.js";
import { MemoryAgentStore } from "../src/agents/memoryStore.js";
import { parseRunStageArgs } from "../src/cli.js";
import { createHost } from "../src/host/index.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { StageProcessLauncher } from "../src/runtime/stageProcessLauncher.js";
import { MemoryTimerStore } from "../src/timers/memoryTimerStore.js";
import { okEnvelope } from "./helpers/envelopes.js";
import { FIXTURES_ROOT } from "./helpers/fixturePaths.js";
import { caller, memoryStores, poll, project, runCleanups, scratch, startHost } from "./helpers/multiOwnerHost.js";
import { withEnv } from "./helpers/withEnv.js";

afterEach(runCleanups);

describe("createHost({ builtinTools })", () => {
  it("refuses a name that is not a built-in tool", async () => {
    await expect(createHost({ builtinTools: ["bash", "shell" as never] })).rejects.toThrow(
      'builtinTools: unknown tool "shell"',
    );
  });

  it("gives the Host's stages that limit", async () => {
    await withEnv({ SF_ENGINE: "next" }, async () => {
      const catalog = await realpath(await scratch("sf-builtin-catalog-"));
      for (const dir of ["pipelines", "stages", "tasks"]) {
        await cp(path.join(FIXTURES_ROOT, dir), path.join(catalog, dir), { recursive: true });
      }
      await mkdir(path.join(catalog, "agents"), { recursive: true });
      const seen: StageRunInput[] = [];
      const fake = scriptedFakeAgent(
        Array.from({ length: 4 }, () => ({ type: "emit" as const, envelope: okEnvelope("clarify") })),
      );
      const agent: StagePort = {
        openStage: (input) => (seen.push(input), fake.openStage(input)),
        runStage: (input) => fake.runStage(input),
      };
      const agents = new MemoryAgentStore();
      const timers = new MemoryTimerStore();
      const stores = memoryStores(await scratch("sf-builtin-ws-"), agents, timers);
      const host = await startHost(await project("sf-builtin-host-"), agents, timers, {
        stores,
        agent,
        builtinTools: ["read", "ls"],
      });
      const call = caller(host);
      await call("POST", "/api/projects", { project_root: catalog });
      const started = await call("POST", "/api/runs", {
        project_root: catalog,
        pipeline: "pipelines/single.pipeline.yaml",
        task: "tasks/sample.task.yaml",
      });
      expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
      const runId = String(started.body.runId);
      await poll(async () => (await host.store.readRun(LOCAL_OWNER, runId)).status === "succeeded", "the run succeeds");
      expect(seen.map((input) => input.builtinTools)).toEqual([["read", "ls"]]);
    });
  });

  it.each<[string[] | undefined]>([[["read", "ls"]], [[]], [undefined]])(
    "hands %j to the stage worker, which runs Claude stages",
    async (builtinTools) => {
      let args: string[] = [];
      const launcher = new StageProcessLauncher({
        ...(builtinTools !== undefined ? { builtinTools: builtinTools as never } : {}),
        forkFn: ((_entry: string, forked: string[]) => {
          args = forked;
          const child = Object.assign(new EventEmitter(), {
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stderr: new PassThrough(),
            pid: undefined,
            exitCode: 0,
            signalCode: null,
            connected: false,
            kill: () => true,
          });
          setImmediate(() => {
            child.stdout.end();
            child.stderr.end();
            child.emit("exit", 0, null);
            child.emit("close", 0, null);
          });
          return child;
        }) as never,
      });
      await launcher.launch({ owner: LOCAL_OWNER, runId: "r1", stageId: "s1", rootDir: await scratch("sf-launch-") });
      expect(parseRunStageArgs(args.slice(2)).builtinTools).toEqual(builtinTools);
    },
  );
});

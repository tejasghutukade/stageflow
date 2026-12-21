import { mkdtemp, rm } from "node:fs/promises";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PiAgentAdapter } from "../src/agent/piAdapter.js";
import type { StageRunInput } from "../src/agent/port.js";
import type { ModelAccess, OpenModelRuntimeInput } from "../src/models/modelAccess.js";
import { buildStageRoots } from "../src/runtime/stageRoots.js";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function openedWith(extra: Partial<StageRunInput>): Promise<OpenModelRuntimeInput> {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-model-access-"));
  dirs.push(dir);
  const seen: OpenModelRuntimeInput[] = [];
  const modelAccess: ModelAccess = {
    async openModelRuntime(input) {
      seen.push(input);
      return undefined;
    },
  };
  const roots = { ...buildStageRoots(dir, "work"), authPath: path.join(dir, "auth.json") };
  const result = await new PiAgentAdapter(modelAccess).runStage({
    owner: LOCAL_OWNER,
    roots,
    stage: { id: "work", system_prompt: "x", model: "anthropic/claude-sonnet-4-5" },
    task: { id: "t", goal: "g" },
    priorEnvelope: null,
    ...extra,
  });
  expect(result.ok).toBe(false);
  expect(seen).toHaveLength(1);
  return seen[0]!;
}

describe("a stage loop in the Host opens its model only through ModelAccess", () => {
  it("passes no auth path binding when the stage runs with the curated environment", async () => {
    const input = await openedWith({ execEnv: { PATH: "/usr/bin" } });
    expect(input.purpose).toBe("stage");
    expect(input.owner).toBeDefined();
    expect(input.binding).toBeUndefined();
  });

  it("attributes the model runtime to the run and stage attempt it serves (#272)", async () => {
    const input = await openedWith({ runId: "run-42" });
    expect(input.attribution).toEqual({ runId: "run-42", attemptId: "work#1" });
  });

  it("the stage worker still passes its per-attempt binding", async () => {
    const input = await openedWith({});
    expect(input.binding?.authPath).toMatch(/auth\.json$/);
  });
});

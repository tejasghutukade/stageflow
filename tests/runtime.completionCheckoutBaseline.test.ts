import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  readCompletionCheckoutBaseline,
  resolveStageCheckoutBaseline,
  writeCompletionCheckoutBaseline,
} from "../src/runtime/completionCheckoutBaseline.js";

describe("completion checkout baseline", () => {
  it("persists and reloads an attempt baseline for a resumed stage", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "sf-completion-baseline-"));
    const snapshot = {
      entries: [{ path: "src/app.ts", fingerprint: "tracked:file:before" }],
    };

    await expect(
      readCompletionCheckoutBaseline(workspace, "implement", 1),
    ).resolves.toBeUndefined();
    await writeCompletionCheckoutBaseline(workspace, "implement", 1, snapshot);
    await expect(
      readCompletionCheckoutBaseline(workspace, "implement", 1),
    ).resolves.toEqual(snapshot);

    const file = path.join(
      workspace,
      "stages",
      "implement",
      "attempts",
      "1",
      "completion-checkout-before.json",
    );
    await writeFile(file, "not json\n");
    await expect(
      readCompletionCheckoutBaseline(workspace, "implement", 1),
    ).rejects.toThrow(/baseline is unreadable/);
  });
});

describe("stage-level checkout baseline", () => {
  const snap = (fingerprint: string) => ({
    entries: [{ path: "src/app.ts", fingerprint }],
  });

  async function resolve(
    workspace: string,
    attempt: number,
    captured: string,
    replayLaunch = false,
  ) {
    return resolveStageCheckoutBaseline({
      workspaceDir: workspace,
      stageId: "implement",
      attempt,
      replayLaunch,
      capture: async () => snap(captured),
    });
  }

  it("keeps the first attempt's baseline for later attempts and copies it per attempt", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "sf-stage-baseline-"));
    const first = await resolve(workspace, 1, "tracked:file:start");
    const second = await resolve(workspace, 2, "tracked:file:after-attempt-1");
    expect(first).toEqual({ snapshot: snap("tracked:file:start"), attempt: 1 });
    expect(second).toEqual({ snapshot: snap("tracked:file:start"), attempt: 1 });
    await expect(
      readCompletionCheckoutBaseline(workspace, "implement", 2),
    ).resolves.toEqual(snap("tracked:file:start"));
  });

  it("takes a fresh baseline for a feedback replay launch, and keeps it for its retries", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "sf-stage-baseline-"));
    await resolve(workspace, 1, "tracked:file:start");
    const replay = await resolve(workspace, 2, "tracked:file:replay-start", true);
    expect(replay).toEqual({ snapshot: snap("tracked:file:replay-start"), attempt: 2 });
    const resumed = await resolve(workspace, 2, "tracked:file:other", true);
    expect(resumed.attempt).toBe(2);
    const retry = await resolve(workspace, 3, "tracked:file:later");
    expect(retry).toEqual({ snapshot: snap("tracked:file:replay-start"), attempt: 2 });
  });

  it("falls back to the earliest attempt's file for runs stored before the stage-level file", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "sf-stage-baseline-"));
    await writeCompletionCheckoutBaseline(workspace, "implement", 1, snap("tracked:file:legacy"));
    const retry = await resolve(workspace, 2, "tracked:file:now");
    expect(retry).toEqual({ snapshot: snap("tracked:file:legacy"), attempt: 1 });
  });
});

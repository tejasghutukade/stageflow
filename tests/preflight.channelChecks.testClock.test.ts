import { afterEach, beforeEach, describe, expect } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { Effect, Fiber } from "effect";
import * as TestClock from "effect/testing/TestClock";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadPipelineFromObject } from "../src/config/loadPipeline.js";
import {
  checkStageChannelsEffect,
  DEFAULT_CHANNEL_ATTEMPT_TIMEOUT_MS,
  DEFAULT_CHANNEL_RETRY_DELAYS_MS,
} from "../src/preflight/channelChecks.js";
import type { ConnectionHealth } from "../src/channels/types.js";
import { setStageChannelLimitForTests } from "../src/channels/stageChannels.js";
import { fakeChannelProvider } from "./fixtures/fakeChannelProvider.js";
import { runWithTestClock } from "./helpers/effectTest.js";

let restoreChannelLimit: () => void;
const roots: string[] = [];
beforeEach(() => {
  restoreChannelLimit = setStageChannelLimitForTests(20);
  process.env.CH_TEST_TOKEN = "super-secret-token-value";
});
afterEach(async () => {
  restoreChannelLimit();
  delete process.env.CH_TEST_TOKEN;
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const IO = { io: { input: { schema: { type: "object" } }, output: { schema: { type: "object" } } } };

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), "sf-prechannels-clock-"));
  roots.push(root);
  await writeFile(
    path.join(root, "connections.yaml"),
    `version: 1\nconnections:\n  - id: ops\n    provider: fake\n    config: { inbox: ops@b.test }\n    secrets: { token: env:CH_TEST_TOKEN }\n`,
  );
  const loaded = await loadPipelineFromObject({
    id: "p",
    stages: [
      { id: "a", entry: true, route: [{ to: "b" }], system_prompt: "x", model: "anthropic/claude-sonnet-4-5", ...IO,
        channels: [{ connection: "ops", to: "#general", operations: ["send"], alias: "c0" }] },
      { id: "b", system_prompt: "x", model: "anthropic/claude-sonnet-4-5", ...IO,
        channels: [{ connection: "ops", to: "#general", operations: ["send"], alias: "c0" }] },
    ],
  } as never);
  return { root, loaded, provider: fakeChannelProvider() };
}

const transient = (): ConnectionHealth => ({
  state: "failed",
  checkedAt: new Date().toISOString(),
  error: { code: "CHANNEL_CONNECTION_FAILED", retryable: true },
});
const ok = (): ConnectionHealth => ({ state: "ok", checkedAt: new Date().toISOString() });
const hang = () => new Promise<ConnectionHealth>(() => undefined);

const realTick = Effect.promise(() => new Promise<void>((resolve) => setTimeout(resolve, 20)));

const untilCalls = (read: () => number, expected: number) =>
  Effect.gen(function* () {
    for (let i = 0; i < 200 && read() < expected; i += 1) yield* realTick;
    yield* realTick;
  });

describe("channel preflight on TestClock", () => {
  it("exposes the default retry waits and attempt deadline", () => {
    expect([...DEFAULT_CHANNEL_RETRY_DELAYS_MS]).toEqual([500, 1500]);
    expect(DEFAULT_CHANNEL_ATTEMPT_TIMEOUT_MS).toBe(8000);
  });

  it("waits 500 ms and then 1500 ms between transient attempts", async () => {
    const { root, loaded, provider } = await setup();
    provider.checkQueue.push(transient, transient, ok);
    const calls = () => provider.checkCalls;
    const items = await runWithTestClock(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          checkStageChannelsEffect(loaded, { projectRoot: root, providers: [provider] }),
        );
        yield* untilCalls(calls, 1);
        expect(calls()).toBe(1);
        yield* TestClock.adjust(499);
        yield* realTick;
        expect(calls()).toBe(1);
        yield* TestClock.adjust(1);
        yield* untilCalls(calls, 2);
        expect(calls()).toBe(2);
        yield* TestClock.adjust(1499);
        yield* realTick;
        expect(calls()).toBe(2);
        yield* TestClock.adjust(1);
        yield* untilCalls(calls, 3);
        expect(calls()).toBe(3);
        return yield* Fiber.join(fiber);
      }),
    );
    expect(items).toEqual([{ kind: "channel", status: "ok", connection: "ops" }]);
  });

  it("times a hung attempt out at exactly the attempt deadline", async () => {
    const { root, loaded, provider } = await setup();
    provider.checkQueue.push(hang);
    const items = await runWithTestClock(
      Effect.gen(function* () {
        let done = false;
        const fiber = yield* Effect.forkChild(
          checkStageChannelsEffect(loaded, {
            projectRoot: root,
            providers: [provider],
            retryDelaysMs: [],
            attemptTimeoutMs: 8000,
          }).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                done = true;
              }),
            ),
          ),
        );
        yield* untilCalls(() => provider.checkCalls, 1);
        yield* TestClock.adjust(7999);
        yield* realTick;
        expect(done).toBe(false);
        yield* TestClock.adjust(1);
        return yield* Fiber.join(fiber);
      }),
    );
    expect(items[0]).toMatchObject({
      status: "channel_check_failed",
      channelCode: "CHANNEL_TIMEOUT",
      retryable: true,
    });
    expect(provider.checkCalls).toBe(1);
  });

  it("does not wait before returning a non-retryable failure", async () => {
    const { root, loaded, provider } = await setup();
    provider.checkQueue.push(() => ({
      state: "failed",
      checkedAt: new Date().toISOString(),
      error: { code: "CHANNEL_AUTH_FAILED", retryable: false },
    }));
    const items = await runWithTestClock(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          checkStageChannelsEffect(loaded, { projectRoot: root, providers: [provider] }),
        );
        yield* untilCalls(() => provider.checkCalls, 1);
        return yield* Fiber.join(fiber);
      }),
    );
    expect(items[0]).toMatchObject({ status: "channel_check_failed", channelCode: "CHANNEL_AUTH_FAILED", retryable: false });
    expect(provider.checkCalls).toBe(1);
  });
});

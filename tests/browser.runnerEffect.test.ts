import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Effect } from "effect";
import type { BrowserEnv, BrowserRunner } from "../src/browser/browserHost.js";
import {
  BrowserRunnerService,
  browserRunnerFromInstance,
} from "../src/browser/browserRunnerEffect.js";
import { runEffect } from "../src/effect/runEffect.js";

describe("browser runner effect", () => {
  let socketRoot: string | undefined;

  afterEach(async () => {
    if (socketRoot === undefined) return;
    await rm(socketRoot, { recursive: true, force: true });
    socketRoot = undefined;
  });

  it("calls the injected runner with the env it was given", async () => {
    socketRoot = await mkdtemp(path.join(tmpdir(), "sf-browser-runner-"));
    const env: BrowserEnv = {
      AGENT_BROWSER_SOCKET_DIR: path.join(socketRoot, "session"),
    };
    const calls: Array<{ args: string[]; env: BrowserEnv; timeoutMs?: number }> = [];
    const runner: BrowserRunner = async (args, given, options) => {
      calls.push({
        args,
        env: given,
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      });
      return { code: 0, stdout: "ready" };
    };

    const result = await runEffect(
      Effect.gen(function* () {
        const browsers = yield* BrowserRunnerService;
        return yield* browsers.run(["open", "about:blank"], env, { timeoutMs: 20 });
      }).pipe(Effect.provide(browserRunnerFromInstance(runner))),
    );

    expect(result).toEqual({ code: 0, stdout: "ready" });
    expect(calls).toEqual([{ args: ["open", "about:blank"], env, timeoutMs: 20 }]);

    const failed = new Error("runner failed");
    const rejected: BrowserRunner = async () => {
      throw failed;
    };
    const error = await runEffect(
      Effect.gen(function* () {
        const browsers = yield* BrowserRunnerService;
        return yield* browsers.run(["close"], env);
      }).pipe(Effect.provide(browserRunnerFromInstance(rejected))),
    ).catch((cause: unknown) => cause);
    expect(error).toBe(failed);
  });
});

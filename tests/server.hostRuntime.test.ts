import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { runEffectOn } from "../src/effect/runEffect.js";
import { RunStoreService } from "../src/runstore/runStoreEffect.js";
import type { RunStore } from "../src/runstore/port.js";
import { waitRun } from "../src/runread/waitRun.js";
import { makeDrainableHost } from "../src/server/shutdown.js";
import type { RunManager } from "../src/runtime/runManager.js";
import { createHostRuntime, HostTelemetryService } from "../src/server/hostRuntime.js";
import { createFakeTelemetrySink } from "../src/telemetry/fakeSink.js";
import { createTelemetryEmitter } from "../src/telemetry/emitter.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

function fakeStore(tag: string): RunStore {
  return {
    getWorkspaceDir: () => tag,
  } as unknown as RunStore;
}

function emitter() {
  return createTelemetryEmitter({
    consentState: () => ({ enabled: false, decision: null }),
    sink: createFakeTelemetrySink(),
  });
}

describe("host runtime", () => {
  it("serves the store and telemetry from one layer, built on first use", async () => {
    const telemetry = emitter();
    const runtime = createHostRuntime({ telemetry, store: fakeStore("a") });
    try {
      const out = await runEffectOn(
        runtime,
        Effect.gen(function* () {
          const store = yield* RunStoreService;
          const t = yield* HostTelemetryService;
          return { dir: yield* store.getWorkspaceDir("r"), same: t.emitter === telemetry };
        }),
      );
      expect(out).toEqual({ dir: "a", same: true });
    } finally {
      await runtime.dispose();
      telemetry.dispose();
    }
  });

  it("two runtimes in one process do not share a layer", async () => {
    const telemetry = emitter();
    const first = createHostRuntime({ telemetry, store: fakeStore("first") });
    const second = createHostRuntime({ telemetry, store: fakeStore("second") });
    const read = (runtime: typeof first) =>
      runEffectOn(
        runtime,
        Effect.flatMap(RunStoreService, (s) =>
          s.getWorkspaceDir("r"),
        ),
      );
    try {
      expect(await read(first)).toBe("first");
      await first.dispose();
      expect(await read(second)).toBe("second");
      const third = createHostRuntime({ telemetry, store: fakeStore("third") });
      expect(await read(third)).toBe("third");
      await third.dispose();
    } finally {
      await second.dispose();
      telemetry.dispose();
    }
  });

  it("closeStore runs on the runtime and not on a per-call layer", async () => {
    const telemetry = emitter();
    let closed = 0;
    const store = { close: async () => { closed += 1; } } as unknown as RunStore;
    const runtime = createHostRuntime({ telemetry, store });
    try {
      const host = makeDrainableHost({} as RunManager, {} as RunStore, runtime);
      await host.closeStore();
      expect(closed).toBe(1);
    } finally {
      await runtime.dispose();
      telemetry.dispose();
    }
  });

  it("waitRun reads through the runtime when one is passed", async () => {
    const telemetry = emitter();
    let reads = 0;
    const store = {
      readRun: async () => {
        reads += 1;
        throw new Error("no such run");
      },
    } as unknown as RunStore;
    const runtime = createHostRuntime({ telemetry, store });
    try {
      const result = await waitRun({ owner: LOCAL_OWNER, store: {} as RunStore, runtime, runId: "r", timeoutMs: 1000 });
      expect(result.ok).toBe(false);
      expect(reads).toBe(1);
    } finally {
      await runtime.dispose();
      telemetry.dispose();
    }
  });
});

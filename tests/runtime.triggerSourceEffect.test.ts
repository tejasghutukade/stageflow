import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { runEffect } from "../src/effect/runEffect.js";
import {
  TriggerSourceService,
  triggerSourceFromInstance,
} from "../src/runtime/triggerSourceEffect.js";
import type { TriggerSourcePort } from "../src/runtime/triggerPort.js";

describe("trigger source effect", () => {
  it("invokes start and stop once", async () => {
    let starts = 0;
    let stops = 0;
    const port: TriggerSourcePort = {
      async start() {
        starts += 1;
      },
      async stop() {
        stops += 1;
      },
    };

    await runEffect(
      Effect.gen(function* () {
        const source = yield* TriggerSourceService;
        yield* source.start(async () => {});
        yield* source.stop();
      }).pipe(Effect.provide(triggerSourceFromInstance(port))),
    );

    expect(starts).toBe(1);
    expect(stops).toBe(1);
  });
});

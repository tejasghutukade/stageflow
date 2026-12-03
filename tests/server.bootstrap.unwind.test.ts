import { describe, expect, it, vi } from "vitest";
import { scriptedFakeAgent } from "../src/agent/fakeAgent.js";
import { createFakeTelemetrySink } from "../src/telemetry/fakeSink.js";
import { getHostTelemetry } from "../src/telemetry/emitter.js";
import { UpdateService } from "../src/update/updateService.js";
import { bootstrapStageflowHost } from "../src/server/bootstrap.js";
import { createStartupUnwind } from "../src/server/startupUnwind.js";
import { ensureGlobalHome, globalStageflowHome } from "../src/project/globalHome.js";
import { withIsolatedHome } from "./helpers/projectContext.js";

vi.mock("../src/mcp/server.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/mcp/server.js")>();
  return {
    ...actual,
    createMcpHttpHandler: () => {
      throw new Error("late startup failure");
    },
  };
});

describe("startup unwind", () => {
  it("runs releases in reverse order and swallows a throwing release", () => {
    const order: string[] = [];
    const unwind = createStartupUnwind();
    unwind.add(() => order.push("first"));
    unwind.add(() => {
      throw new Error("boom");
    });
    unwind.add(() => order.push("third"));
    unwind.unwind(new Error("x"));
    expect(order).toEqual(["third", "first"]);
  });

  it("releases what was acquired when a late startup step throws, then rethrows the original error", async () => {
    await withIsolatedHome(async () => {
      ensureGlobalHome();
      const home = globalStageflowHome();
      const updateService = new UpdateService({ homeDir: home, env: {}, skipSchedule: true });
      const dispose = vi.spyOn(updateService, "dispose");
      await expect(
        bootstrapStageflowHost({
          agent: scriptedFakeAgent([]),
          skipHostConfig: true,
          cwd: home,
          updateService,
          telemetrySink: createFakeTelemetrySink(),
        }),
      ).rejects.toThrow("late startup failure");
      expect(dispose).toHaveBeenCalledTimes(1);
      expect(getHostTelemetry().emit("host_started", {} as never)).toBe(false);
    });
  });
});

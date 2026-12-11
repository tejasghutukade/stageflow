import { Effect } from "effect";
import { describe, expect, it } from "vitest";
import { ToolExecutorService, toolExecutorFromInstance } from "../src/toolExecutor/toolExecutorEffect.js";
import { createFakeToolExecutor } from "./helpers/fakeToolExecutor.js";

describe("ToolExecutorService", () => {
  it("runs every operation of the wrapped executor as an Effect", async () => {
    const fake = createFakeToolExecutor({
      files: { "/fake/root/a.txt": "a" },
      script: () => ({ stdout: "out", stderr: "", exitCode: 0 }),
    });
    const program = Effect.gen(function* () {
      const executor = yield* ToolExecutorService;
      yield* executor.mkdir("/fake/root/d");
      yield* executor.writeFile("/fake/root/d/b.txt", "b");
      yield* executor.access("/fake/root/a.txt", "readwrite");
      const read = yield* executor.readFile("/fake/root/a.txt");
      const ran = yield* executor.exec({ command: "echo out" });
      return { read: read.toString(), ran };
    }).pipe(Effect.provide(toolExecutorFromInstance(fake)));
    const result = await Effect.runPromise(program);
    expect(result).toEqual({ read: "a", ran: { stdout: "out", stderr: "", exitCode: 0 } });
    expect(fake.files.get("/fake/root/d/b.txt")).toBe("b");
  });

  it("fails with the executor's own error", async () => {
    const fake = createFakeToolExecutor();
    const program = Effect.flatMap(ToolExecutorService, (executor) => executor.readFile("/nope")).pipe(
      Effect.provide(toolExecutorFromInstance(fake)),
    );
    await expect(Effect.runPromise(program)).rejects.toThrow(/ENOENT/);
  });
});

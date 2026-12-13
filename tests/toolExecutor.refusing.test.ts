import { describe, expect, it } from "vitest";
import { createRefusingToolExecutor } from "../src/toolExecutor/refusing.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

const REASON = "not allowed here";

function executor() {
  return createRefusingToolExecutor({
    owner: LOCAL_OWNER,
    id: "refuse-test",
    root: "/tmp/refuse",
    reason: REASON,
  });
}

describe("createRefusingToolExecutor", () => {
  it("rejects exec, file and access calls with code denied and the given reason", async () => {
    const ex = executor();
    await expect(ex.exec({ command: "true" })).rejects.toMatchObject({ code: "denied", message: REASON });
    await expect(ex.readFile("/nope")).rejects.toMatchObject({ code: "denied", message: REASON });
    await expect(ex.writeFile("/nope", "x")).rejects.toMatchObject({ code: "denied", message: REASON });
    await expect(ex.mkdir("/nope")).rejects.toMatchObject({ code: "denied", message: REASON });
    await expect(ex.access("/nope")).rejects.toMatchObject({ code: "denied", message: REASON });
  });

  it("spawn returns a process whose wait() reports the reason and whose streams are ended", async () => {
    const proc = executor().spawn({ command: "sleep", args: ["1"] });
    const ended = (stream: NodeJS.ReadableStream | NodeJS.WritableStream) =>
      new Promise<void>((resolve) => {
        if ("readableEnded" in stream && stream.readableEnded) {
          resolve();
          return;
        }
        if ("writableEnded" in stream && stream.writableEnded) {
          resolve();
          return;
        }
        stream.on("end", () => resolve());
        stream.on("finish", () => resolve());
      });
    await Promise.all([ended(proc.stdin), ended(proc.stdout), ended(proc.stderr)]);
    const exit = await proc.wait();
    expect(exit).toMatchObject({
      exitCode: null,
      signal: null,
      error: { code: "denied", message: REASON },
    });
  });
});
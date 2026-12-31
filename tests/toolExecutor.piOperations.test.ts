import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  detectImageMimeType,
  toBashOperations,
  toEditOperations,
  toReadOperations,
  toWriteOperations,
} from "../src/toolExecutor/piOperations.js";
import type { ToolExecutor } from "../src/toolExecutor/types.js";
import { createFakeToolExecutor } from "./helpers/fakeToolExecutor.js";
import { localExecutorFor } from "./helpers/toolExecutors.js";

type Outcome = { text: string; isError: boolean; types: string[] };

async function outcome(run: () => Promise<unknown>): Promise<Outcome> {
  try {
    const result = (await run()) as { content: Array<{ type: string; text?: string }>; isError?: boolean };
    return {
      text: result.content.map((part) => part.text ?? "").join("\n"),
      isError: result.isError === true,
      types: result.content.map((part) => part.type),
    };
  } catch (err) {
    return { text: err instanceof Error ? err.message : String(err), isError: true, types: [] };
  }
}

function tools(executor: ToolExecutor) {
  const cwd = executor.workspace.root;
  const read = createReadToolDefinition(cwd, { operations: toReadOperations(executor) });
  const write = createWriteToolDefinition(cwd, { operations: toWriteOperations(executor) });
  const edit = createEditToolDefinition(cwd, { operations: toEditOperations(executor) });
  const bash = createBashToolDefinition(cwd, { operations: toBashOperations(executor) });
  return {
    read: (params: { path: string; offset?: number; limit?: number }) =>
      outcome(() => read.execute("t", params, undefined, undefined, undefined as never)),
    write: (params: { path: string; content: string }) =>
      outcome(() => write.execute("t", params, undefined, undefined, undefined as never)),
    edit: (params: { path: string; edits: Array<{ oldText: string; newText: string }> }) =>
      outcome(() => edit.execute("t", params, undefined, undefined, undefined as never)),
    bash: (params: { command: string; timeout?: number }, signal?: AbortSignal) =>
      outcome(() => bash.execute("t", params, signal, undefined, undefined as never)),
  };
}

let dir: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), "sf-pi-ops-")));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("Pi file tools over an executor", () => {
  it("give the same result text over the fake and over the local executor", async () => {
    const existing = path.join(dir, "notes.txt");
    const content = "alpha\nbeta\ngamma\n";
    await writeFile(existing, content);
    const local = tools(localExecutorFor(dir));
    const fake = tools(createFakeToolExecutor({ root: dir, files: { [existing]: content } }));

    const missing = path.join(dir, "missing.txt");
    const created = path.join(dir, "deep", "new.txt");
    const steps: Array<[string, (t: typeof local) => Promise<Outcome>]> = [
      ["read", (t) => t.read({ path: existing })],
      ["read slice", (t) => t.read({ path: existing, offset: 2, limit: 1 })],
      ["read missing", (t) => t.read({ path: missing })],
      ["write", (t) => t.write({ path: created, content: "fresh\n" })],
      ["read written", (t) => t.read({ path: created })],
      ["edit", (t) => t.edit({ path: existing, edits: [{ oldText: "beta", newText: "BETA" }] })],
      ["read edited", (t) => t.read({ path: existing })],
      ["edit not found", (t) => t.edit({ path: existing, edits: [{ oldText: "zzz", newText: "y" }] })],
      ["edit missing file", (t) => t.edit({ path: missing, edits: [{ oldText: "a", newText: "b" }] })],
    ];
    for (const [label, step] of steps) {
      const expected = await step(local);
      const actual = await step(fake);
      expect({ label, ...actual }).toEqual({ label, ...expected });
    }
    expect(steps.length).toBeGreaterThan(0);
  });

  it("treat an image file as an image, not as text", async () => {
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
      "base64",
    );
    await writeFile(path.join(dir, "pixel.png"), png);
    const local = tools(localExecutorFor(dir));
    const result = await local.read({ path: path.join(dir, "pixel.png") });
    expect(result.text).toContain(`Read image file ${path.join(dir, "pixel.png")} [image/png]`);
  });
});

describe("image sniffing", () => {
  it("names the image types Pi reads as attachments and nothing else", () => {
    expect(detectImageMimeType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]))).toBe("image/jpeg");
    expect(detectImageMimeType(Buffer.from("GIF89a....", "latin1"))).toBe("image/gif");
    expect(detectImageMimeType(Buffer.from("RIFF\0\0\0\0WEBPVP8 ", "latin1"))).toBe("image/webp");
    expect(
      detectImageMimeType(
        Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
          "base64",
        ),
      ),
    ).toBe("image/png");
    expect(detectImageMimeType(Buffer.from("just text\n"))).toBeNull();
    expect(detectImageMimeType(Buffer.alloc(0))).toBeNull();
  });
});

describe("Pi bash over an executor", () => {
  it("gives the same result text as Pi's own shell for success, failure and no output", async () => {
    const local = tools(localExecutorFor(dir));
    const scripts: Record<string, { stdout: string; stderr: string; exitCode: number }> = {
      "echo hi": { stdout: "hi\n", stderr: "", exitCode: 0 },
      "echo bad >&2; exit 4": { stdout: "", stderr: "bad\n", exitCode: 4 },
      true: { stdout: "", stderr: "", exitCode: 0 },
    };
    const fake = tools(
      createFakeToolExecutor({
        root: dir,
        script: (command) => scripts[command] ?? { stdout: "", stderr: "not scripted", exitCode: 127 },
      }),
    );
    for (const command of Object.keys(scripts)) {
      const expected = await local.bash({ command });
      const actual = await fake.bash({ command });
      expect({ command, ...actual }).toEqual({ command, ...expected });
    }
  });

  it("keeps Pi's timeout and abort messages", async () => {
    const local = tools(localExecutorFor(dir));
    const timedOut = await local.bash({ command: "sleep 30", timeout: 0.3 });
    expect(timedOut.isError).toBe(true);
    expect(timedOut.text).toContain("Command timed out after 0.3 seconds");
    const controller = new AbortController();
    const pending = local.bash({ command: "sleep 30" }, controller.signal);
    setTimeout(() => controller.abort(), 100);
    const aborted = await pending;
    expect(aborted.isError).toBe(true);
    expect(aborted.text).toContain("Command aborted");
  });

  it("rejects a timeout past Pi's maximum and an already-aborted signal without running", async () => {
    const fake = createFakeToolExecutor({ root: dir });
    const tooLong = await tools(fake).bash({ command: "echo hi", timeout: 3_000_000 });
    expect(tooLong.text).toContain("Invalid timeout: maximum is");
    const controller = new AbortController();
    controller.abort();
    const aborted = await tools(fake).bash({ command: "echo hi" }, controller.signal);
    expect(aborted.isError).toBe(true);
    expect(fake.calls).toEqual([]);
  });

  it("passes an executor error that is neither abort nor timeout through unchanged", async () => {
    const fake = createFakeToolExecutor({ root: dir });
    fake.exec = async () => {
      throw new Error("spawn exploded");
    };
    const result = await tools(fake).bash({ command: "echo hi" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("spawn exploded");
  });

  it("rejects an invalid timeout with Pi's message and does not run the command", async () => {
    const fake = createFakeToolExecutor({ root: dir });
    const result = await tools(fake).bash({ command: "echo hi", timeout: -1 });
    expect(result.text).toContain("Invalid timeout: must be a finite number of seconds");
    expect(fake.calls).toEqual([]);
  });

  it("passes cwd, the timeout in milliseconds and Pi's env to the executor, and streams output", async () => {
    const fake = createFakeToolExecutor({
      root: dir,
      script: () => ({ stdout: "streamed\n", stderr: "", exitCode: 0 }),
    });
    const result = await tools(fake).bash({ command: "echo streamed", timeout: 2 });
    expect(result.text).toBe("streamed\n");
    const [call] = fake.calls;
    expect(call).toMatchObject({ op: "exec", command: "echo streamed", cwd: dir, timeoutMs: 2000 });
    expect(call?.op === "exec" && call.env?.PATH).toBeTruthy();
  });
});

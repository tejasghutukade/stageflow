import { link, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { attemptArtifactsDir } from "../src/runstore/workspaceLayout.js";
import { readContainedArtifact } from "../src/runstore/writeContainedArtifact.js";

// Runs between the path checks and the open, where another process could change the file.
const race = vi.hoisted(() => ({ beforeOpen: undefined as (() => Promise<void>) | undefined }));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      await race.beforeOpen?.();
      return actual.open(...args);
    },
  };
});

const dirs: string[] = [];

afterEach(async () => {
  race.beforeOpen = undefined;
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function setup() {
  const workspace = await mkdtemp(path.join(tmpdir(), "sf-read-artifact-"));
  dirs.push(workspace);
  const own = attemptArtifactsDir(workspace, "draft", 1);
  await mkdir(own, { recursive: true });
  const file = path.join(own, "draft.md");
  const outside = path.join(workspace, "outside.md");
  await writeFile(file, "own\n");
  await writeFile(outside, "outside\n");
  return { file, outside, read: () => readContainedArtifact(workspace, own, file) };
}

it("reads the artifact's own bytes", async () => {
  const { read } = await setup();
  expect((await read())?.toString()).toBe("own\n");
});

it("refuses a hard link swapped in after the path checks", async () => {
  const { file, outside, read } = await setup();
  race.beforeOpen = async () => {
    await rm(file);
    await link(outside, file);
  };
  await expect(read()).rejects.toThrow("changed while it was opened");
});

it("refuses another file renamed over the artifact after the path checks", async () => {
  const { file, outside, read } = await setup();
  race.beforeOpen = () => rename(outside, file);
  await expect(read()).rejects.toThrow("changed while it was opened");
});

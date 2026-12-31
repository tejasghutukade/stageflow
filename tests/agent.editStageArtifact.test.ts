import { chmod, link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { PiAgentAdapter } from "../src/agent/piAdapter.js";
import { withStageBuiltinTools, type StageRunInput } from "../src/agent/port.js";
import { loadStage } from "../src/config/loadStage.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { attemptArtifactsDir } from "../src/runstore/workspaceLayout.js";
import { attemptContext } from "../src/runtime/stageAttemptContext.js";
import { buildStageRoots } from "../src/runtime/stageRoots.js";
import { createEditStageArtifactTool } from "../src/tools/editStageArtifact.js";
import { SCRIPTED_MODEL, scriptedPiModel } from "./helpers/scriptedPiModel.js";

const dirs: string[] = [];

async function temp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-edit-artifact-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const DRAFT = "# Weekend support\n\nOpen Saturday, 9:00 to 17:00.\nPhone stays weekdays only.\n";

const write = { tool: "write_stage_artifact", args: { path: "draft.md", content: DRAFT } };
const change = (tool: string, file: string) => ({
  tool,
  args: { path: file, edits: [{ oldText: "Saturday", newText: "Saturday and Sunday" }] },
});
const emit = {
  tool: "emit_stage_envelope",
  args: { status: "success", summary: "done", artifacts: ["stages/draft/attempts/1/artifacts/draft.md"] },
};

function input(roots: StageRunInput["roots"], stage: Partial<StageRunInput["stage"]> = {}): StageRunInput {
  return {
    owner: LOCAL_OWNER,
    roots,
    stage: { id: "draft", system_prompt: "Draft.", model: SCRIPTED_MODEL, ...stage },
    task: { id: "t", goal: "g" },
    priorEnvelope: null,
  };
}

const draftOf = (workspace: string) => readFile(path.join(attemptArtifactsDir(workspace, "draft", 1), "draft.md"), "utf8");

/** A docker stand-in: every command finds no file, and is logged. */
async function fakeDocker(dir: string): Promise<{ bin: string; log: string }> {
  const bin = path.join(dir, "docker");
  const log = path.join(dir, "docker.log");
  await writeFile(bin, `#!/bin/sh\necho "$@" >> '${log}'\necho "No such file" >&2\nexit 1\n`);
  await chmod(bin, 0o755);
  return { bin, log };
}

type Kind = "no checkout" | "checkout" | "container";

async function rootsFor(kind: Kind) {
  const workspace = await temp();
  if (kind === "no checkout") return { workspace, roots: buildStageRoots(workspace, "draft") };
  const checkout = await temp();
  await writeFile(path.join(checkout, "README.md"), "project\n");
  const roots = buildStageRoots(workspace, "draft", checkout);
  if (kind === "checkout") return { workspace, roots, checkout };
  const docker = await fakeDocker(await temp());
  return {
    workspace,
    checkout,
    docker,
    roots: { ...roots, containerName: "sf-test", containerDockerBin: docker.bin },
  };
}

describe.each<Kind>(["no checkout", "checkout", "container"])("a Pi stage with %s", (kind) => {
  it("edits its artifact with edit_stage_artifact and leaves the rest of the text alone", async () => {
    const { workspace, roots, docker } = await rootsFor(kind);
    const model = scriptedPiModel([write, change("edit_stage_artifact", "draft.md"), emit]);
    const result = await new PiAgentAdapter(model.modelAccess).runStage(input(roots));

    expect(result.ok, JSON.stringify(result)).toBe(true);
    expect(model.seen.results.filter((r) => r.isError)).toEqual([]);
    expect(await draftOf(workspace)).toBe(DRAFT.replace("Saturday", "Saturday and Sunday"));
    if (docker !== undefined) await expect(readFile(docker.log, "utf8")).rejects.toThrow();
  });

  it("names the artifact tool when edit or read is used on the artifact's bare name", async () => {
    const { workspace, roots } = await rootsFor(kind);
    const model = scriptedPiModel([
      write,
      change("edit", "draft.md"),
      { tool: "read", args: { path: "draft.md" } },
      emit,
    ]);
    await new PiAgentAdapter(model.modelAccess).runStage(input(roots));

    const failed = model.seen.results.filter((r) => r.isError || r.tool === "read");
    expect(failed.map((r) => r.tool)).toEqual(["edit", "read"]);
    for (const result of failed) {
      expect(result.text).toContain("draft.md is an artifact of this stage attempt");
      expect(result.text).toContain("edit_stage_artifact");
    }
    if (kind === "container") expect(failed[1]!.text).not.toContain("full path");
    expect(await draftOf(workspace)).toBe(DRAFT);
  });

  it("says in the prompt where the built-in tools work and how artifacts are changed", async () => {
    const { roots } = await rootsFor(kind);
    const model = scriptedPiModel([emit]);
    await new PiAgentAdapter(model.modelAccess).runStage(input(roots));

    const folder = {
      "no checkout": `the stage working folder ${roots.cwd}`,
      checkout: "the project checkout",
      container: "/workspace inside the sandbox",
    }[kind];
    expect(model.seen.systemPrompt).toContain(
      `The built-in tools (read, bash, write, edit, grep, find, ls) work in ${folder}, not in the artifacts folder`,
    );
    expect(model.seen.systemPrompt).toContain("Change artifacts only with the artifact tools");
    expect(model.seen.tools).toContain("edit_stage_artifact");
  });

  it("offers and names only the built-in tools the Host allows", async () => {
    const { roots } = await rootsFor(kind);
    const model = scriptedPiModel([emit]);
    await withStageBuiltinTools(new PiAgentAdapter(model.modelAccess), ["write", "ls"]).runStage(input(roots));

    expect(model.seen.tools.filter((name) => ["read", "bash", "write", "edit", "grep", "find", "ls"].includes(name)).sort())
      .toEqual(["ls", "write"]);
    const prompt = model.seen.systemPrompt.replaceAll(roots.cwd, "").replaceAll(roots.runWorkspaceDir, "");
    expect(prompt).toContain("The built-in tools (write, ls) work in");
    expect(prompt).not.toMatch(/\b(read|bash|edit|grep|find)\b(?=[,)]| run | and | writes| search| that)/);
    expect(prompt).not.toMatch(/\bbash\b|\bgrep\b/);
  });
});

it("edit and read keep working on a real file of the same name in a checkout", async () => {
  const { workspace, roots, checkout } = await rootsFor("checkout");
  await writeFile(path.join(checkout!, "draft.md"), "Saturday in the project\n");
  const model = scriptedPiModel([write, change("edit", "draft.md"), emit]);
  await new PiAgentAdapter(model.modelAccess).runStage(input(roots));

  expect(await readFile(path.join(checkout!, "draft.md"), "utf8")).toBe("Saturday and Sunday in the project\n");
  expect(await draftOf(workspace)).toBe(DRAFT);
});

it("an ordinary missing file keeps the tool's own error", async () => {
  const { roots } = await rootsFor("no checkout");
  const model = scriptedPiModel([change("edit", "nothing.md"), emit]);
  await new PiAgentAdapter(model.modelAccess).runStage(input(roots));
  expect(model.seen.results[0]!.text).toContain("Could not edit file: nothing.md");
});

it("a browser stage is refused on a Host that leaves out bash", async () => {
  const { roots } = await rootsFor("no checkout");
  const model = scriptedPiModel([emit]);
  const result = await withStageBuiltinTools(new PiAgentAdapter(model.modelAccess), ["read"]).runStage(
    input(roots, { browser: {} }),
  );
  expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("leaves bash out") });
});

it("draft-with-approval: a rejection with a note is applied by editing, with no failed call", async () => {
  const starter = path.resolve(import.meta.dirname, "../starters/draft-with-approval");
  const stage = await loadStage(path.join(starter, "draft.yaml"));
  const workspace = await temp();
  const listed = "stages/draft/attempts/1/artifacts/draft.md";
  const ask = { tool: "ask_operator", args: { kind: "artifact_backed", id: "approve", message: "Approve?", artifacts: [listed] } };
  const model = scriptedPiModel([write, ask, change("edit_stage_artifact", "draft.md"), ask, emit]);
  const handle = new PiAgentAdapter(model.modelAccess).openStage(
    input(buildStageRoots(workspace, "draft"), {
      gate_kinds: ["artifact_backed"],
      system_prompt: stage.system_prompt,
    }),
  );
  try {
    for (const decision of [{ decision: "reject", note: "Add Sunday." }, { decision: "accept" }]) {
      const waiting = await handle.next();
      expect(waiting.status).toBe("waiting_for_input");
      if (waiting.status !== "waiting_for_input") return;
      handle.deliverAnswer({
        kind: "artifact_backed",
        promptId: (waiting.request as { id: string }).id,
        ...decision,
      });
    }
    const done = await handle.next();
    expect(done).toMatchObject({ status: "completed", result: { ok: true } });
  } finally {
    await handle.close();
  }
  expect(model.seen.results.filter((r) => r.isError)).toEqual([]);
  expect(model.seen.systemPrompt).toContain("edit_stage_artifact, changing only what was asked for");
  expect(await draftOf(workspace)).toBe(DRAFT.replace("Saturday", "Saturday and Sunday"));
});

it("a cursor model stage is refused on a Host that limits the built-in tools", async () => {
  const { roots } = await rootsFor("no checkout");
  const model = scriptedPiModel([emit]);
  const result = await withStageBuiltinTools(new PiAgentAdapter(model.modelAccess), [
    "read",
    "write",
    "edit",
    "grep",
    "find",
    "ls",
  ]).runStage(input(roots, { model: "cursor/some-model" }));
  expect(result).toMatchObject({ ok: false, reason: expect.stringContaining("Cursor runs its own file and shell tools") });
  expect(model.seen.tools).toEqual([]);
});

describe("edit_stage_artifact containment", () => {
  async function setup() {
    const workspace = await temp();
    const own = attemptArtifactsDir(workspace, "draft", 2);
    const files = {
      own: path.join(own, "draft.md"),
      attempt: path.join(attemptArtifactsDir(workspace, "draft", 1), "draft.md"),
      stage: path.join(attemptArtifactsDir(workspace, "other", 2), "draft.md"),
      outside: path.join(await temp(), "draft.md"),
    };
    for (const file of Object.values(files)) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, "Saturday\n");
    }
    const tool = createEditStageArtifactTool({ runWorkspaceDir: workspace, stageId: "draft", attempt: attemptContext(2).attempt });
    const run = (file: string) => tool.execute("1", change("edit_stage_artifact", file).args);
    return { own, files, run };
  }

  const untouched = async (files: Record<string, string>, except: string[] = []) => {
    for (const [name, file] of Object.entries(files)) {
      if (!except.includes(name)) expect(await readFile(file, "utf8"), name).toBe("Saturday\n");
    }
  };

  it("edits this attempt's file, by bare or run-relative path", async () => {
    const { files, run } = await setup();
    const result = await run("stages/draft/attempts/2/artifacts/draft.md");
    expect(result).not.toHaveProperty("isError");
    expect(result.details.path).toBe("stages/draft/attempts/2/artifacts/draft.md");
    expect(await readFile(files.own, "utf8")).toBe("Saturday and Sunday\n");
    await untouched(files, ["own"]);
  });

  it("refuses another stage, another attempt and paths outside the folder", async () => {
    const { files, run } = await setup();
    for (const file of [
      "stages/other/attempts/2/artifacts/draft.md",
      "stages/draft/attempts/1/artifacts/draft.md",
      "../../1/artifacts/draft.md",
      "../draft.md",
      files.outside,
    ]) {
      expect(await run(file), file).toMatchObject({ isError: true });
    }
    await untouched(files);
  });

  it("refuses links out of the folder", async () => {
    const { own, files, run } = await setup();
    await symlink(files.outside, path.join(own, "soft.md"));
    await link(files.stage, path.join(own, "hard.md"));
    await symlink(path.dirname(files.attempt), path.join(own, "linked"));
    for (const file of ["soft.md", "hard.md", "linked/draft.md"]) {
      expect(await run(file), file).toMatchObject({ isError: true });
    }
    await untouched(files);
  });

  it("refuses an artifacts folder that is a link to another attempt's", async () => {
    const { own, files, run } = await setup();
    await rm(own, { recursive: true });
    await symlink(path.dirname(files.attempt), own);
    expect(await run("draft.md")).toMatchObject({ isError: true });
    expect(await readFile(files.attempt, "utf8")).toBe("Saturday\n");
  });

  it("says why when there is no such artifact or the text does not match", async () => {
    const { files, run } = await setup();
    expect((await run("missing.md")).details.error).toContain("no artifact missing.md; write it with write_stage_artifact");
    await writeFile(files.own, "Monday\n");
    expect((await run("draft.md")).details.error).toContain("Could not find");
  });
});

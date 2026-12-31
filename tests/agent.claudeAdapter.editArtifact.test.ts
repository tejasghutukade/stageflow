import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withStageBuiltinTools, type StageRunInput } from "../src/agent/port.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { attemptArtifactsDir } from "../src/runstore/workspaceLayout.js";
import { buildStageRoots } from "../src/runtime/stageRoots.js";

type Result = { content: Array<{ text: string }>; isError?: boolean };
type MockTool = { name: string; handler: (args: unknown, extra: unknown) => Promise<Result> };
type Turn = {
  prompt: string;
  options: Record<string, any>;
  tools: (name: string, args: unknown) => Promise<Result>;
  toolNames: string[];
};

let script: (turn: Turn) => Promise<void>;

vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  tool: (name: string, _d: string, _s: unknown, handler: MockTool["handler"]): MockTool => ({ name, handler }),
  createSdkMcpServer: (opts: { name: string; tools: MockTool[] }) => ({ type: "sdk", instance: { tools: opts.tools } }),
  query: vi.fn((params: { prompt: AsyncIterable<any>; options: Record<string, any> }) => {
    const stream = (async function* () {
      let prompt = "";
      for await (const message of params.prompt) prompt = String(message.message.content);
      const tools = params.options.mcpServers.stageflow.instance.tools as MockTool[];
      await script({
        prompt,
        options: params.options,
        toolNames: tools.map((t) => t.name),
        tools: (name, args) => tools.find((t) => t.name === name)!.handler(args, {}),
      });
    })() as AsyncGenerator<unknown> & { interrupt?: () => Promise<void> };
    stream.interrupt = async () => {};
    return stream;
  }),
}));

const dirs: string[] = [];
async function temp(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-claude-edit-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

type Kind = "no checkout" | "checkout" | "container";

async function setup(kind: Kind) {
  const workspace = await temp();
  let roots: StageRunInput["roots"] =
    kind === "no checkout" ? buildStageRoots(workspace, "draft") : buildStageRoots(workspace, "draft", await temp());
  if (kind === "container") {
    const bin = path.join(await temp(), "docker");
    await writeFile(bin, '#!/bin/sh\necho "No such file" >&2\nexit 1\n');
    await chmod(bin, 0o755);
    roots = { ...roots, containerName: "sf-test", containerDockerBin: bin };
  }
  const input: StageRunInput = {
    owner: LOCAL_OWNER,
    roots,
    stage: { id: "draft", system_prompt: "Draft.", model: "anthropic/claude-sonnet-4-5", independence: "strict" },
    task: { id: "t", goal: "g" },
    priorEnvelope: null,
  };
  return { workspace, roots, input };
}

async function run(input: StageRunInput, builtinTools?: Parameters<typeof withStageBuiltinTools>[1]) {
  const { ClaudeAgentAdapter } = await import("../src/agent/claudeAdapter.js");
  let first: Turn | undefined;
  const inner = script;
  script = async (turn) => {
    if (first !== undefined) return;
    first = turn;
    await inner(turn);
  };
  await withStageBuiltinTools(new ClaudeAgentAdapter(), builtinTools).runStage(input);
  return first!;
}

/** What the SDK does before it runs its own Read or Edit. */
async function preToolUse(options: Record<string, any>, tool: string, file: string) {
  const matcher = options.hooks?.PreToolUse?.[0];
  if (!matcher || !new RegExp(matcher.matcher).test(tool)) return undefined;
  const output = await matcher.hooks[0](
    { hook_event_name: "PreToolUse", tool_name: tool, tool_input: { file_path: file } },
    "1",
    { signal: new AbortController().signal },
  );
  return output.hookSpecificOutput;
}

describe.each<Kind>(["no checkout", "checkout", "container"])("a Claude stage with %s", (kind) => {
  it("edits its artifact and names the artifact tool for a bare name", async () => {
    const { workspace, roots, input } = await setup(kind);
    let edited: Result | undefined;
    let denied: string | undefined;
    script = async ({ tools, options }) => {
      await tools("write_stage_artifact", { path: "draft.md", content: "Saturday\nPhone: weekdays\n" });
      edited = await tools("edit_stage_artifact", {
        path: "draft.md",
        edits: [{ oldText: "Saturday", newText: "Saturday and Sunday" }],
      });
      if (kind === "container") {
        const read = await tools("sandbox_read", { file_path: "draft.md" });
        const edit = await tools("sandbox_edit", { file_path: "draft.md", old_string: "a", new_string: "b" });
        expect(read.isError && edit.isError).toBe(true);
        expect(read.content[0]!.text).toContain("mcp__stageflow__edit_stage_artifact");
        denied = edit.content[0]!.text;
      } else {
        for (const name of ["Read", "Edit"]) {
          const output = await preToolUse(options, name, path.join(roots.cwd, "draft.md"));
          expect(output).toMatchObject({ permissionDecision: "deny" });
          denied = output.permissionDecisionReason;
        }
        expect(await preToolUse(options, "Read", "other.md")).toBeUndefined();
      }
    };
    const turn = await run(input);

    expect(edited).not.toHaveProperty("isError");
    expect(denied).toContain("mcp__stageflow__edit_stage_artifact");
    expect(await readFile(path.join(attemptArtifactsDir(workspace, "draft", 1), "draft.md"), "utf8")).toBe(
      "Saturday and Sunday\nPhone: weekdays\n",
    );
    expect(turn.prompt).toContain("Change artifacts only with the artifact tools");
    expect(turn.prompt).toContain("mcp__stageflow__edit_stage_artifact replaces text");
    expect(turn.prompt).toContain("The built-in tools (Read, Bash, Write, Edit, grep, find, ls) work in");
  });

  it("offers and names only the built-in tools the Host allows", async () => {
    const { roots, input } = await setup(kind);
    script = async () => {};
    const turn = await run(input, ["write", "ls"]);

    expect(turn.options.tools).toEqual(["Write"]);
    expect(turn.options.hooks).toBeUndefined();
    expect(turn.options.toolAliases).toEqual(
      kind === "container" ? { Write: "mcp__stageflow__sandbox_write" } : undefined,
    );
    expect(turn.toolNames.filter((name) => /^(sandbox_|grep|find|ls)/.test(name)).sort()).toEqual(
      kind === "container" ? ["ls", "sandbox_write"] : ["ls"],
    );
    const prompt = turn.prompt.replaceAll(roots.cwd, "").replaceAll(roots.runWorkspaceDir, "");
    expect(prompt).toContain("The built-in tools (Write, ls) work in");
    expect(prompt).not.toMatch(/\b(Read|Bash|Edit|bash|grep)\b/);
  });
});

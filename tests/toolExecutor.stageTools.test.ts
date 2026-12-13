import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createStageFileTools } from "../src/agent/stageFileTools.js";
import { PROJECT_WORKING_TREE_LABEL } from "../src/agent/sandboxPiTools.js";
import { createFakeToolExecutor, type FakeToolExecutor } from "./helpers/fakeToolExecutor.js";

type Tool = {
  name: string;
  execute: (
    id: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
    onUpdate?: unknown,
    ctx?: unknown,
  ) => Promise<{ content: Array<{ type: string; text?: string }>; isError?: boolean }>;
};

const HOST_ROOT = "/sf-fake-host-root-that-does-not-exist";

function toolMap(executor: FakeToolExecutor, extra?: { readonlyDir?: string }): Map<string, Tool> {
  const tools = createStageFileTools({ executor, ...extra }) as unknown as Tool[];
  return new Map(tools.map((tool) => [tool.name, tool]));
}

async function call(tool: Tool | undefined, params: Record<string, unknown>) {
  if (tool === undefined) throw new Error("tool missing");
  try {
    const result = await tool.execute("t", params);
    return { text: result.content.map((part) => part.text ?? "").join("\n"), isError: result.isError === true };
  } catch (err) {
    return { text: err instanceof Error ? err.message : String(err), isError: true };
  }
}

describe("the stage file tool set over a fake executor", () => {
  it("uses stage wording for search tools by default and project wording when asked", () => {
    const fake = createFakeToolExecutor({ root: HOST_ROOT });
    type Described = { name: string; description?: string };
    const stageGrep = (createStageFileTools({ executor: fake }) as unknown as Described[]).find((tool) => tool.name === "grep");
    expect(stageGrep?.description).toContain("this stage's working tree");
    const projectGrep = (
      createStageFileTools({ executor: fake, workspaceLabel: PROJECT_WORKING_TREE_LABEL }) as unknown as Described[]
    ).find((tool) => tool.name === "grep");
    expect(projectGrep?.description).toContain("the project");
    expect(projectGrep?.description).not.toContain("working tree");
  });

  it("host mode: every tool does its I/O through the executor", async () => {
    const file = `${HOST_ROOT}/src/a.txt`;
    const fake = createFakeToolExecutor({
      root: HOST_ROOT,
      files: { [file]: "one\ntwo\n" },
      script: (command) =>
        command.startsWith("grep")
          ? { stdout: `${file}:1:one\n`, stderr: "", exitCode: 0 }
          : command.includes("node -e")
            ? { stdout: "src/a.txt", stderr: "", exitCode: 0 }
            : command.includes("ls -1Ap")
              ? { stdout: "a.txt\n", stderr: "", exitCode: 0 }
              : { stdout: "ran\n", stderr: "", exitCode: 0 },
    });
    const tools = toolMap(fake);
    expect([...tools.keys()].sort()).toEqual(["bash", "edit", "find", "grep", "ls", "read", "write"]);

    expect((await call(tools.get("read"), { path: file })).text).toContain("one");
    expect((await call(tools.get("write"), { path: `${HOST_ROOT}/new/b.txt`, content: "b" })).isError).toBe(false);
    expect(fake.files.get(`${HOST_ROOT}/new/b.txt`)).toBe("b");
    expect(
      (await call(tools.get("edit"), { path: file, edits: [{ oldText: "two", newText: "2" }] })).isError,
    ).toBe(false);
    expect(fake.files.get(file)).toBe("one\n2\n");
    expect((await call(tools.get("bash"), { command: "echo ran" })).text).toContain("ran");
    expect((await call(tools.get("grep"), { pattern: "one", path: "src" })).text).toContain("one");
    expect((await call(tools.get("find"), { pattern: "*.txt" })).text).toContain("a.txt");
    expect((await call(tools.get("ls"), {})).text).toContain("a.txt");

    const ops = new Set(fake.calls.map((entry) => entry.op));
    expect(ops).toEqual(new Set(["access", "readFile", "writeFile", "mkdir", "exec"]));
    expect(existsSync(HOST_ROOT)).toBe(false);
    expect(existsSync(`${HOST_ROOT}/new`)).toBe(false);
  });

  it("host mode: a search failure reads as a failed search", async () => {
    const fake = createFakeToolExecutor({ root: HOST_ROOT });
    fake.exec = async () => {
      throw new Error("spawn bash ENOENT");
    };
    const result = await call(toolMap(fake).get("grep"), { pattern: "x" });
    expect(result).toEqual({ text: "search could not run: spawn bash ENOENT", isError: true });
  });

  it("container mode: every tool does its I/O through the executor", async () => {
    const fake = createFakeToolExecutor({
      kind: "container",
      files: { "/workspace/work/a.txt": "one\ntwo\n" },
      script: (command) =>
        command.startsWith("grep")
          ? { stdout: "/workspace/work/a.txt:1:one\n", stderr: "", exitCode: 0 }
          : { stdout: "ran\n", stderr: "", exitCode: 0 },
    });
    const tools = toolMap(fake, { readonlyDir: "/sandbox/inputs" });
    expect([...tools.keys()].sort()).toEqual(["bash", "edit", "find", "grep", "ls", "read", "write"]);

    expect((await call(tools.get("read"), { path: "work/a.txt" })).text).toBe("one\ntwo\n");
    expect((await call(tools.get("write"), { path: "work/new.txt", content: "n" })).text).toBe(
      "Successfully wrote to work/new.txt",
    );
    expect(fake.files.get("/workspace/work/new.txt")).toBe("n");
    expect(
      (await call(tools.get("edit"), { path: "work/a.txt", edits: [{ oldText: "two", newText: "2" }] })).text,
    ).toBe("Successfully edited work/a.txt");
    expect(fake.files.get("/workspace/work/a.txt")).toBe("one\n2\n");
    expect((await call(tools.get("bash"), { command: "echo ran", timeout: 3 })).text).toBe("ran\n\nExit code: 0");
    expect((await call(tools.get("grep"), { pattern: "one", path: "work" })).text).toContain("one");
    expect((await call(tools.get("find"), { pattern: "*.txt", path: "/sandbox/inputs" })).isError).toBe(false);
    expect((await call(tools.get("ls"), { path: "work" })).isError).toBe(false);

    const execs = fake.calls.filter((entry) => entry.op === "exec");
    expect(execs.length).toBe(4);
    expect(execs.find((entry) => entry.op === "exec" && entry.command === "echo ran")).toMatchObject({
      timeoutMs: 3000,
    });
    const mkdirs = fake.calls.filter((entry) => entry.op === "mkdir");
    expect(mkdirs.map((entry) => entry.op === "mkdir" && entry.path)).toEqual([
      "/workspace/work",
      "/workspace/work",
    ]);
  });

  it("container mode: the tool layer refuses a path before the executor sees it", async () => {
    const fake = createFakeToolExecutor({ kind: "container", files: { "/etc/passwd": "root:x" } });
    const tools = toolMap(fake);
    for (const [name, params] of [
      ["read", { path: "/etc/passwd" }],
      ["write", { path: "../escape", content: "x" }],
      ["edit", { path: "~/x", edits: [{ oldText: "a", newText: "b" }] }],
      ["grep", { pattern: "root", path: "/etc" }],
      ["ls", { path: "/etc" }],
    ] as const) {
      const result = await call(tools.get(name), params);
      expect(result.isError).toBe(true);
      expect(result.text).toMatch(/sandbox/i);
    }
    expect(fake.calls).toEqual([]);
  });
});

import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assemblePiSessionLoader,
  composeContextSystemPrompt,
  createPiSessionContext,
  prepareProviderForSession,
  shortenedMcpTools,
} from "../src/agent/piSessionAssembly.js";
import type { StageProviderSupport } from "../src/agent/providerSupport.js";
import { grantIdForSessionTool, grantedMcpToolNames } from "../src/agents/runtime/mcpGrants.js";
import { filterStageWorkerMcpToolNames, stageMcpSessionToolName } from "../src/runtime/stageMcpHost.js";
import { WORKING_STATE_TOOL_NAME } from "../src/compaction/types.js";
import { WORKING_STATE_GUIDANCE } from "../src/compaction/workingState.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-pi-assembly-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

const noop = () => undefined;

function extensionPaths(loader: { getExtensions(): { extensions: Array<{ path: string }> } }): string[] {
  return loader.getExtensions().extensions.map((e) => e.path);
}

const WIRING_PATHS = [
  "<inline:stageflow-openrouter-routing>",
  "<inline:stageflow-compaction>",
  "<inline:stageflow-working-state>",
];

async function assemble(shape: "stage" | "agent" | "operator") {
  const root = await makeTempDir();
  const cwd = path.join(root, "cwd");
  const agentDir = path.join(root, "agent");
  const context = createPiSessionContext(
    shape === "stage" ? { workingState: true, independence: "open" } : { workingState: true },
  );
  const result = await assemblePiSessionLoader({
    cwd,
    agentDir,
    context,
    systemPrompt: "base prompt",
    ...(shape === "stage" ? { systemPromptIncludesGuidance: true } : {}),
    ...(shape === "stage"
      ? { leadingExtensions: [{ name: "stage-lead", factory: noop }] }
      : shape === "agent"
        ? { leadingExtensions: [{ name: "stageflow-agent-gate", factory: noop }] }
        : {}),
    ...(shape === "stage" ? { attached: { extensionFactories: [{ name: "stageflow-mcp", factory: noop }] } } : {}),
    additionalExtensionPaths: [],
  });
  if (!result.ok) throw new Error(`assembly failed: ${result.failure.kind}`);
  return { context, loader: result.loader };
}

describe("Pi session assembly", () => {
  it("gives stage, agent and operator the same settings and context wiring", async () => {
    const stage = await assemble("stage");
    const agent = await assemble("agent");
    const operator = await assemble("operator");

    for (const { context } of [stage, agent, operator]) {
      expect(context.settingsManager.getCompactionSettings().enabled).toBe(true);
      expect(context.contextWiring.extensions.map((e) => e.name)).toEqual([
        "stageflow-openrouter-routing",
        "stageflow-compaction",
        "stageflow-working-state",
      ]);
      expect(context.contextWiring.toolNames).toEqual([WORKING_STATE_TOOL_NAME]);
      expect(context.contextWiring.budgetExemptNames).toEqual([WORKING_STATE_TOOL_NAME]);
      expect(context.contextWiring.isInternalTool(WORKING_STATE_TOOL_NAME)).toBe(true);
    }

    expect(extensionPaths(stage.loader)).toEqual([
      "<inline:stage-lead>",
      ...WIRING_PATHS,
      "<inline:stageflow-mcp>",
    ]);
    expect(extensionPaths(agent.loader)).toEqual(["<inline:stageflow-agent-gate>", ...WIRING_PATHS]);
    expect(extensionPaths(operator.loader)).toEqual(WIRING_PATHS);
  });

  it("appends the working-state guidance for agents and the operator, and leaves a stage prompt alone", async () => {
    const stage = await assemble("stage");
    const agent = await assemble("agent");
    const operator = await assemble("operator");
    expect(stage.loader.getSystemPrompt()).toBe("base prompt");
    expect(agent.loader.getSystemPrompt()).toBe(`base prompt\n\n${WORKING_STATE_GUIDANCE}`);
    expect(operator.loader.getSystemPrompt()).toBe(`base prompt\n\n${WORKING_STATE_GUIDANCE}`);
    expect(composeContextSystemPrompt("x", createPiSessionContext({ workingState: false }).contextWiring)).toBe("x");
  });

  it("omits working state everywhere when the session has none", async () => {
    const root = await makeTempDir();
    const context = createPiSessionContext({ workingState: false });
    const result = await assemblePiSessionLoader({
      cwd: path.join(root, "cwd"),
      agentDir: path.join(root, "agent"),
      context,
      systemPrompt: "base prompt",
    });
    if (!result.ok) throw new Error("assembly failed");
    expect(extensionPaths(result.loader)).toEqual(WIRING_PATHS.slice(0, 2));
    expect(result.loader.getSystemPrompt()).toBe("base prompt");
  });

  it("prepares a provider once and reports its error without throwing", () => {
    const restore = vi.fn();
    const provider = (prepare: StageProviderSupport["prepare"]): StageProviderSupport => ({
      id: "fake",
      matches: () => true,
      prepare,
    });
    expect(prepareProviderForSession(undefined, "m")).toEqual({ ok: true, extensionPaths: [] });
    expect(
      prepareProviderForSession(provider(() => ({ extensionPaths: ["/x.js"], restore })), "m"),
    ).toEqual({ ok: true, extensionPaths: ["/x.js"], restore });
    expect(
      prepareProviderForSession(provider(() => ({ extensionPaths: [], error: "bad" })), "m"),
    ).toEqual({ ok: false, error: "bad" });
  });

  it("only the session step builds a Host Pi session", async () => {
    const root = path.resolve(import.meta.dirname, "..");
    const files: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.name.endsWith(".ts")) files.push(full);
      }
    };
    await walk(path.join(root, "src"));
    const sources = await Promise.all(
      files.map(async (file) => [path.relative(root, file).split(path.sep).join("/"), await readFile(file, "utf8")] as const),
    );
    const users = (call: string) => sources.filter(([, source]) => source.includes(call)).map(([file]) => file).sort();

    const importBlocks = (source: string, from: string): string[] => {
      const blocks: string[] = [];
      const re = new RegExp(`import\\s+(?:type\\s+)?(?:\\{[^}]*\\}|\\*\\s+as\\s+\\w+)\\s+from\\s+['"]${from}['"]`, "g");
      let match: RegExpExecArray | null;
      while ((match = re.exec(source)) !== null) blocks.push(match[0]);
      return blocks;
    };
    const namedImportSymbol = (blocks: string[], symbol: string): boolean =>
      blocks.some((block) => new RegExp(`\\b${symbol}\\b`).test(block));
    const namespaceAliases = (source: string, from: string): string[] => {
      const aliases: string[] = [];
      const re = new RegExp(`import\\s*\\*\\s*as\\s+(\\w+)\\s*from\\s*['"]${from}['"]`, "g");
      let match: RegExpExecArray | null;
      while ((match = re.exec(source)) !== null) aliases.push(match[1]!);
      return aliases;
    };
    const usesNamespacedSymbol = (source: string, aliases: string[], symbol: string): boolean =>
      aliases.some((alias) => new RegExp(`\\b${alias}\\.${symbol}\\b`).test(source));

    // `from` is a regex source for the module specifier.
    const forbiddenPiImports = (
      symbol: string,
      allowed: readonly string[],
      from = "@earendil-works/pi-coding-agent",
    ): string[] =>
      sources
        .filter(([file, source]) => {
          if (allowed.includes(file)) return false;
          const blocks = importBlocks(source, from);
          if (namedImportSymbol(blocks, symbol)) return true;
          const aliases = namespaceAliases(source, from);
          return usesNamespacedSymbol(source, aliases, symbol);
        })
        .map(([file]) => file)
        .sort();

    expect(forbiddenPiImports("createAgentSession", ["src/agent/piSessionFactory.ts"])).toEqual([]);
    expect(
      forbiddenPiImports("createPiAgentSession", ["src/agent/piSessionFactory.ts", "src/agent/sessionStep.ts"], "[./]*[^'\"]*piSessionFactory(?:\\.js)?"),
    ).toEqual([]);
    expect(
      forbiddenPiImports("createPiSessionContext", [
        "src/agent/piSessionAssembly.ts",
        "src/agent/sessionStep.ts",
      ], "[./]*[^'\"]*piSessionAssembly(?:\\.js)?"),
    ).toEqual([]);
    expect(
      forbiddenPiImports("assemblePiSessionLoader", [
        "src/agent/piSessionAssembly.ts",
        "src/agent/sessionStep.ts",
      ], "[./]*[^'\"]*piSessionAssembly(?:\\.js)?"),
    ).toEqual([]);

    // Each helper appears only where it is defined and in the session step that composes them.
    expect(users("createAgentSession(")).toEqual(["src/agent/piSessionFactory.ts"]);
    expect(users("createPiAgentSession(")).toEqual(["src/agent/piSessionFactory.ts", "src/agent/sessionStep.ts"]);
    expect(users("createPiSessionContext(")).toEqual(["src/agent/piSessionAssembly.ts", "src/agent/sessionStep.ts"]);
    expect(users("assemblePiSessionLoader(")).toEqual(["src/agent/piSessionAssembly.ts", "src/agent/sessionStep.ts"]);
    expect(users("createSealedResourceLoader(")).toEqual(["src/agent/piSessionAssembly.ts", "src/agent/piSessionFactory.ts"]);
    expect(users("createSessionContextWiring(")).toEqual(["src/agent/piSessionAssembly.ts", "src/compaction/sessionWiring.ts"]);
    for (const file of ["src/agent/piAdapter.ts", "src/agents/runtime/piRuntime.ts", "src/operatorAgent/piModel.ts"]) {
      expect(sources.find(([name]) => name === file)?.[1], file).toContain("openSessionStep(");
    }
  });
});

describe("shortened MCP tools of servers whose names overlap", () => {
  // The adapter does not prefix a tool name that already starts with its server's name.
  const tool = `github_enterprise_${"delete_all_".repeat(6)}now`;
  const name = stageMcpSessionToolName("github_enterprise", tool);
  const loader = {
    getExtensions: () => ({
      extensions: [{ path: "<inline:stageflow-mcp>", tools: new Map([[name, { definition: { label: `MCP: ${tool}` } }]]) }],
    }),
  } as never;

  it.each([[["github", "github_enterprise"]], [["github_enterprise", "github"]]])("are checked as their full name, for %j", (servers) => {
    const shortened = shortenedMcpTools(loader, servers);
    const grant = tool.slice("github_enterprise_".length);
    expect(name).toHaveLength(64);
    expect(shortened).toEqual(new Map([[name, tool]]));
    expect(grantIdForSessionTool(name, servers, [], shortened)).toBe(`github_enterprise.${grant}`);
    const granted = (enterprise: string[]) =>
      grantedMcpToolNames(Object.fromEntries(servers.map((server) => [server, server === "github" ? ["*"] : enterprise])), [name], shortened);
    expect(granted(["read_it"])).toEqual([]);
    expect(granted([grant])).toEqual([name]);
    const stage = { mcp: servers, mcp_tools: { github: ["read_it"], github_enterprise: ["*"] } };
    expect(filterStageWorkerMcpToolNames(stage, servers, [name], shortened)).toEqual([name]);
  });
});

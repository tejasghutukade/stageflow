import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  assemblePiSessionLoader,
  composeContextSystemPrompt,
  createPiSessionContext,
  prepareProviderForSession,
} from "../src/agent/piSessionAssembly.js";
import type { StageProviderSupport } from "../src/agent/providerSupport.js";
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

  it("is the only place Host Pi sessions build settings and context wiring", async () => {
    const root = path.resolve(import.meta.dirname, "..");
    const step = await readFile(path.join(root, "src/agent/sessionStep.ts"), "utf8");
    expect(step).toContain("createPiSessionContext(");
    expect(step).toContain("assemblePiSessionLoader(");
    expect(step).toContain("createPiAgentSession(");
    for (const file of ["src/agent/piAdapter.ts", "src/agents/runtime/piRuntime.ts", "src/operatorAgent/piModel.ts"]) {
      const source = await readFile(path.join(root, file), "utf8");
      const viaStep = source.includes("openSessionStep(");
      if (viaStep) {
        expect(source, file).not.toContain("createPiAgentSession(");
        expect(source, file).not.toContain("createPiSessionContext(");
      } else {
        expect(source, file).toContain("createPiSessionContext(");
        expect(source, file).toContain("assemblePiSessionLoader(");
      }
      expect(source, file).not.toContain("createPiSettingsManager(");
      expect(source, file).not.toContain("createSessionContextWiring(");
      expect(source, file).not.toContain("createSealedResourceLoader(");
    }
    for (const file of ["src/agent/piAdapter.ts", "src/agents/runtime/piRuntime.ts"]) {
      expect(await readFile(path.join(root, file), "utf8"), file).toContain("openSessionStep(");
    }
  });
});

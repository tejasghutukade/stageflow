import type { ZodType } from "zod";
import { z } from "zod";
import type { McpToolDeps } from "../mcp/deps.js";
import { callerDefaultRoot } from "../agents/requestRoot.js";
import { grantsManageTools } from "../agents/manageTools.js";
import { hasAccessContext, runWithAccess } from "../owner/access.js";
import { checkAgentCaller, type ToolCaller } from "./guard.js";
import { isOperatorOnlyTool, stageflowGrantId, TOOL_GROUPS, TOOL_META, TOOLSETS, toolsInToolset, type ToolMeta } from "./meta.js";
import { recordMcpTools } from "./record.js";

export * from "./meta.js";
export * from "./modePolicy.js";
export * from "./modes.js";
export * from "./toolRenames.js";
export * from "./stageflowToolNames.js";
export { grantsBeyond, type ToolCaller } from "./guard.js";

export type ToolkitResult = { ok: boolean; text: string };

export type ToolkitTool = ToolMeta & {
  name: string;
  /** The id the policy gate and `approvals.ask_first` use. */
  grantId: string;
  description: string;
  /** JSON Schema of the arguments. */
  parameters: Record<string, unknown>;
  run(args: Record<string, unknown>, ctx: { signal: AbortSignal; caller?: ToolCaller }): Promise<ToolkitResult>;
};

type RawResult = { content?: Array<{ type: string; text?: string }>; isError?: boolean };

function toResult(raw: unknown): ToolkitResult {
  const result = (raw ?? {}) as RawResult;
  const text = (result.content ?? []).map((part) => (part.type === "text" ? (part.text ?? "") : `[${part.type}]`)).join("\n");
  return { ok: result.isError !== true, text };
}

/** Drop mentions of HTTP routes: a model cannot call them, and the text only confuses it. */
export function plainDescription(text: string): string {
  const withoutParens = text.replace(/\s*\([^()]*\/api\/[^()]*\)/g, "");
  const sentences = withoutParens.split(/(?<=\.)\s+/).filter((sentence) => !sentence.includes("/api/"));
  return sentences.join(" ").replace(/\s+([.,:])/g, "$1").trim();
}

function jsonSchema(schema: ZodType | undefined): Record<string, unknown> {
  if (!schema) return { type: "object", properties: {} };
  const { $schema: _ignored, ...rest } = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
  return rest;
}

/**
 * Every Stageflow tool, derived from the MCP registrations. A tool with no
 * metadata (or metadata with no tool) is a programming error, caught here
 * and by the coverage test.
 */
export function buildToolkit(deps: McpToolDeps): ToolkitTool[] {
  const recorded = recordMcpTools(deps);
  const missing = recorded.filter((tool) => !(tool.name in TOOL_META)).map((tool) => tool.name);
  if (missing.length > 0) throw new Error(`Toolkit metadata missing for: ${missing.join(", ")}`);
  const root = () => callerDefaultRoot(deps);
  const holdsManageTools = async (definition: ToolCaller["definition"]) => {
    if (grantsManageTools(definition)) return true;
    if (definition.sub_agents.length === 0 || !deps.agentService) return false;
    const projectRoot = await root().catch(() => undefined);
    return projectRoot !== undefined && deps.agentService.holdsManageTools(projectRoot, definition);
  };
  return recorded.map((tool) => {
    const meta = TOOL_META[tool.name]!;
    return {
      ...meta,
      name: tool.name,
      grantId: stageflowGrantId(tool.name),
      description: plainDescription(tool.description),
      parameters: jsonSchema(tool.inputSchema),
      async run(args, ctx) {
        const invoke = async () => {
          const raw = args as Record<string, unknown>;
          if (ctx.caller) {
            // An owner with no default root still reaches tools that take no root; those that need one refuse with project_root_required.
            const callerRoot = await root().catch(() => undefined);
            const refused = callerRoot === undefined ? null : await checkAgentCaller(tool.name, raw, ctx.caller, deps.agentService, callerRoot);
            if (refused) return { ok: false, text: JSON.stringify({ error: refused.message }) };
          }
          const parsed = tool.inputSchema ? tool.inputSchema.safeParse(args) : { success: true as const, data: args };
          if (!parsed.success) return { ok: false, text: JSON.stringify({ error: "Invalid arguments", issues: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) }) };
          const mcpCtx = { mcpReq: { signal: ctx.signal, _meta: undefined, notify: async () => undefined } };
          const handlerResult = tool.inputSchema
            ? await tool.handler(parsed.data as Record<string, unknown>, mcpCtx)
            : await (tool.handler as unknown as (c: unknown) => unknown)(mcpCtx);
          return toResult(handlerResult);
        };
        // A turn no person started has no limit of its own; an agent without manage tools does not get one here.
        if (!ctx.caller || hasAccessContext() || (await holdsManageTools(ctx.caller.definition))) return invoke();
        return runWithAccess({ scope: "drive" }, invoke);
      },
    };
  });
}

export function toolkitNames(toolkit: readonly ToolkitTool[]): string[] {
  return toolkit.map((tool) => tool.name);
}

export type ToolkitCatalog = {
  groups: Array<{
    id: string;
    title: string;
    summary: string;
    /** True when the whole group is for operators only; the console lists it as locked. */
    operatorOnly: boolean;
    tools: Array<{ name: string; grantId: string; risk: ToolMeta["risk"]; description: string; operatorOnly: boolean }>;
  }>;
  toolsets: Array<{ id: string; title: string; summary: string; tools: string[] }>;
};

let catalogCache: ToolkitCatalog | undefined;

/** The groups and tools the console offers for granting. Handlers are never run, so no Host services are needed. */
export function describeToolkit(): ToolkitCatalog {
  if (catalogCache) return catalogCache;
  const described = recordMcpTools({ cwd: process.cwd(), store: {} as never, manager: {} as never });
  const byName = new Map(described.map((tool) => [tool.name, tool.description]));
  catalogCache = {
    groups: TOOL_GROUPS.map((group) => ({
      id: group.id,
      title: group.title,
      summary: group.summary,
      operatorOnly: group.operatorOnly === true,
      tools: Object.entries(TOOL_META)
        .filter(([, meta]) => meta.groups.includes(group.id))
        .map(([name, meta]) =>
          name === "save_artifact"
            ? {
                name: "publish_artifact",
                grantId: "publish_artifact",
                risk: meta.risk,
                description: "Publish a titled, versioned artifact owned by this agent.",
                operatorOnly: false,
              }
            : {
                name,
                grantId: stageflowGrantId(name),
                risk: meta.risk,
                description: plainDescription(byName.get(name) ?? ""),
                operatorOnly: isOperatorOnlyTool(name),
              },
        ),
    })),
    toolsets: TOOLSETS.map((entry) => ({
      id: entry.id,
      title: entry.title,
      summary: entry.summary,
      tools: toolsInToolset(entry.id),
    })),
  };
  return catalogCache;
}

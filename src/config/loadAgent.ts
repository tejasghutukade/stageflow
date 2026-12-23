import { AGENT_ID_PATTERN, isReservedAgentId, RESERVED_AGENT_IDS } from "../agents/agentId.js";
import { defaultPresentKinds, isConversationCardKind, isPresentableArtifactKind, UI_PERSISTENCE_VALUES, uiKeepsCardsInConversation } from "../genui/kindsList.js";
import { normalizeEntry, SENDER_ENTRY } from "../agents/communications/allowlist.js";
import { PRESENT_UI_TOOL_NAME, SAVE_CARD_TOOL_NAME } from "../genui/names.js";
import { grantedStageflowTools, isOperatorOnlyGroup, isOperatorOnlyTool, isToolGroupId, stageflowGrantId, TOOL_META } from "../toolkit/meta.js";
import { stageflowDefinitionValidation } from "../toolkit/stageflowToolNames.js";
import { Cron } from "croner";
import { parse as parseYaml, stringify as stringifyYaml, YAMLParseError } from "yaml";
import { z } from "zod";
import { yamlParsePosition } from "./yamlParsePosition.js";
import { MEMORY_ID_PATTERN } from "../memory/ids.js";
import { ATTACHED_MEMORY_TOOL_NAMES } from "../tools/memoryTools.js";

/**
 * Project agent definition (`agents/<id>.agent.yaml`), schema v2.
 *
 * The YAML file is the source of truth for new sessions. This module owns the
 * shape, the field-level validation issues the editor maps onto controls, and
 * the canonical YAML serialization used for saves, previews, and diffs.
 */

export { AGENT_ID_PATTERN };

/** Builtin tool groups an agent can be granted, and the Pi tools each unlocks. */
export const BUILTIN_TOOL_GROUPS = {
  read: ["read", "grep", "find", "ls"],
  write: ["write", "edit"],
  shell: ["bash"],
} as const;

export type BuiltinToolGroup = keyof typeof BUILTIN_TOOL_GROUPS;
/** Every individual builtin tool id (read, grep, find, ls, write, edit, bash), in group order. */
export const BUILTIN_TOOL_IDS = Object.values(BUILTIN_TOOL_GROUPS).flat() as string[];
export const BUILTIN_TOOL_GROUP_IDS = Object.keys(BUILTIN_TOOL_GROUPS) as BuiltinToolGroup[];

export type AgentCommunicationProvider = "agentmail" | "slack" | "telegram" | "photon" | "imessage" | "email";

const MCP_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const TOOL_ID = /^(agent:[a-z][a-z0-9_]{0,63}|[A-Za-z0-9_.-]{1,128})$/;
const UI_FUNCTION_ID = /^[a-z][a-z0-9_-]{0,63}$/;

const nonEmpty = z.string().trim().min(1, "Required");

function isValidCron(expression: string): boolean {
  try {
    new Cron(expression, { paused: true }).stop();
    return true;
  } catch {
    return false;
  }
}

function isValidRegex(pattern: string): boolean {
  try {
    void new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

const modelSchema = z
  .strictObject({
    backend: z.enum(["pi", "claude"]).default("pi"),
    id: nonEmpty.optional(),
    thinking: z.enum(["off", "low", "medium", "high"]).default("medium"),
  })
  .prefault({});

const functionGrantSchema = z.strictObject({
  id: nonEmpty,
  origin: z.string().trim().min(1).optional(),
  methods: z.array(z.string().trim().min(1)).optional(),
  path_prefix: z.string().trim().min(1).optional(),
  credential_ref: z.string().trim().min(1).optional(),
  root: z.enum(["artifacts", "workspace"]).optional(),
  path: z.string().trim().min(1).optional(),
});

const toolsSchema = z
  .strictObject({
    builtin: z
      .array(z.enum(BUILTIN_TOOL_GROUP_IDS as [BuiltinToolGroup, ...BuiltinToolGroup[]]))
      .default([])
      .refine((list) => new Set(list).size === list.length, "Duplicate tool group"),
    /** Single builtin tools on top of the groups, e.g. `grep` without the rest of `read`. */
    builtin_tools: z
      .array(z.enum(BUILTIN_TOOL_IDS as [string, ...string[]]))
      .default([])
      .refine((list) => new Set(list).size === list.length, "Duplicate tool"),
    mcp: z
      .record(
        z.string().regex(MCP_NAME, "Invalid MCP server name"),
        z.array(nonEmpty).min(1, "Allow at least one tool, or remove the server"),
      )
      .default({}),
    skills: z.array(nonEmpty).default([]),
    browser: z.boolean().default(false),
    stageflow: z
      .strictObject({
        groups: z.array(nonEmpty).default([]),
        tools: z.array(nonEmpty).default([]),
      })
      .prefault({}),
    functions: z
      .array(
        z.strictObject({
          id: nonEmpty,
          grants: z.array(functionGrantSchema).default([]),
        }),
      )
      .optional(),
  })
  .prefault({});

const uiSchema = z
  .strictObject({
    present: z.boolean().default(false),
    persistence: z.enum(UI_PERSISTENCE_VALUES).default("conversation"),
    kinds: z.array(z.string().trim().min(1)).default([]),
    functions: z.array(z.string().trim().min(1)).default([]),
  })
  .prefault({})
  .transform((ui) => (ui.present && usesDefaultKinds(ui) ? { ...ui, kinds: defaultPresentKinds(ui.persistence) } : ui));

/** Before HTML cards, saving filled conversation kinds with the then-default pair; treat that pair as "the default" so those agents get HTML cards too. */
const LEGACY_CONVERSATION_DEFAULT = ["live.declarative", "static.markdown"];

function usesDefaultKinds(ui: { persistence: string; kinds: readonly string[] }): boolean {
  if (ui.kinds.length === 0) return true;
  return ui.persistence === "conversation" && ui.kinds.length === LEGACY_CONVERSATION_DEFAULT.length && LEGACY_CONVERSATION_DEFAULT.every((kind) => ui.kinds.includes(kind));
}

const approvalsSchema = z
  .strictObject({
    ask_first: z.array(z.string().regex(TOOL_ID, "Invalid tool id")).default([]),
    approvers: z
      .strictObject({
        operators: z.boolean().default(true),
        channel_ids: z.array(nonEmpty).default([]),
      })
      .prefault({}),
    timeout_minutes: z.number().int().positive().max(10_080).default(30),
    on_timeout: z.enum(["skip", "deny"]).default("skip"),
  })
  .prefault({})
  .refine(
    (value) => value.approvers.operators || value.approvers.channel_ids.length > 0,
    { message: "Someone must be able to approve", path: ["approvers"] },
  );

const limitsSchema = z
  .strictObject({
    session_minutes: z.number().int().positive().max(1_440).default(10),
    max_turns: z.number().int().positive().max(1_000).default(40),
    cost_usd: z.number().positive().nullable().default(null),
    long_context: z.enum(["summarize", "truncate"]).default("summarize"),
    /** A session never ends by time or turn count (a cost cap still applies per day); it resumes after a failure. */
    always_on: z.boolean().default(false),
  })
  .prefault({});

/**
 * An entry point (schedule, web chat, channel) may pin the revision its new sessions open on:
 * a stored revision number, or a published channel resolved when each session opens.
 */
const entryRevisionFields = {
  revision: z.number().int().positive().optional(),
  channel: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, "Use lowercase letters, digits, '.', '_' or '-'").optional(),
};

function oneEntryRevision(value: { revision?: number | undefined; channel?: string | undefined }, ctx: z.core.$RefinementCtx): void {
  if (value.revision !== undefined && value.channel !== undefined) {
    ctx.addIssue({ code: "custom", message: "Set revision or channel, not both", path: ["revision"] });
  }
}

const scheduleSchema = z
  .strictObject({
    cron: nonEmpty.refine(isValidCron, "Invalid cron expression"),
    timezone: nonEmpty.optional(),
    message: nonEmpty.optional(),
    ...entryRevisionFields,
  })
  .superRefine(oneEntryRevision);

export const WEB_CHAT_SLUG_PATTERN = /^[a-z0-9]{16,32}$/;

const webChatSchema = z
  .strictObject({
    enabled: z.boolean().default(false),
    access: z.enum(["public", "authenticated"]).default("public"),
    /** When public and true, anonymous visitors may use the agent's tools except identity-only ones. */
    public_tools: z.boolean().default(false),
    slug: z.string().regex(WEB_CHAT_SLUG_PATTERN, "Use 16 to 32 lowercase letters or digits").optional(),
    rate_limit_per_minute: z.number().int().min(1).max(120).default(10),
    max_message_chars: z.number().int().min(1).max(20_000).default(4_000),
    ...entryRevisionFields,
  })
  .superRefine(oneEntryRevision)
  .prefault({});

const channelSchema = z.strictObject({
  connection_id: nonEmpty,
  access: z.enum(["allow_list", "authenticated"]).default("allow_list"),
  /** Who may message the agent: emails, E.164 phones, `@domain`, Slack user ids, Telegram user ids or `@username`, or `*`. Empty lets nobody in. */
  allow_from: z
    .array(z.string().trim().regex(SENDER_ENTRY, "Use an email, a +phone number, @domain, a Slack user id, a Telegram user id or @username, or *"))
    .default([])
    .refine((list) => new Set(list.map(normalizeEntry)).size === list.length, "Duplicate sender"),
  ...entryRevisionFields,
}).superRefine(oneEntryRevision);

const agentDefinitionObject = z.strictObject({
  id: z
    .string()
    .regex(AGENT_ID_PATTERN, "Use lowercase letters, digits and _, starting with a letter")
    .refine((value) => !isReservedAgentId(value), `That id is reserved (${[...RESERVED_AGENT_IDS].join(", ")} are part of the agents URLs); choose another id`),
  name: nonEmpty.max(120),
  description: z.string().trim().max(500).optional(),
  greeting: z.string().trim().max(500).optional(),
  enabled: z.boolean().default(false),
  instructions: nonEmpty,
  project_context: z.boolean().default(false),
  execution: z.enum(["trusted-local", "sandbox"]).default("trusted-local"),
  model: modelSchema,
  tools: toolsSchema,
  /** Chat UI the agent may place in a conversation. Off until `present` is true. */
  ui: uiSchema,
  approvals: approvalsSchema,
  sub_agents: z
    .array(z.string().regex(AGENT_ID_PATTERN, "Invalid agent id"))
    .default([])
    .refine((list) => new Set(list).size === list.length, "Duplicate sub-agent"),
  sub_agent_depth: z.number().int().min(1).max(5).default(1),
  guardrails: z
    .strictObject({
      block_patterns: z.array(nonEmpty.refine(isValidRegex, "Invalid regular expression")).default([]),
    })
    .prefault({}),
  evals: z.strictObject({ groundedness: z.boolean().default(false) }).prefault({}),
  observability: z
    .strictObject({
      capture: z.enum(["off", "metadata", "full"]).default("metadata"),
      otlp: z.boolean().default(false),
    })
    .prefault({}),
  /** The one connection (AgentMail inbox, iMessage line, ...) this agent answers on. */
  channel: channelSchema.optional(),
  memories: z
    .array(z.string().regex(MEMORY_ID_PATTERN, "Invalid memory id"))
    .optional()
    .refine((list) => list === undefined || new Set(list).size === list.length, "Duplicate memory"),
  web_chat: webChatSchema,
  schedule: scheduleSchema.optional(),
  limits: limitsSchema,
});

/** The earlier `channels: [{ connection_id }]` list becomes the single `channel`; more than one is an error. */
function migrateLegacyChannels(raw: unknown, ctx: z.core.$RefinementCtx): unknown {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw) || !("channels" in raw)) return raw;
  const { channels, ...rest } = raw as Record<string, unknown>;
  if (!Array.isArray(channels)) return raw;
  if (channels.length > 1) {
    ctx.issues.push({ code: "custom", message: "An agent can have only one channel", input: raw, path: ["channels"] });
    return rest;
  }
  if (channels.length === 1 && rest.channel === undefined) return { ...rest, channel: channels[0] };
  return rest;
}

export const agentDefinitionSchema = z.preprocess(migrateLegacyChannels, agentDefinitionObject);

export type AgentDefinition = z.output<typeof agentDefinitionObject>;
/** What callers may send: every block optional, defaults filled on parse. */
export type AgentDefinitionInput = z.input<typeof agentDefinitionObject>;

export type AgentModelConfig = AgentDefinition["model"];
export type AgentTools = AgentDefinition["tools"];
export type AgentUiGrant = AgentDefinition["ui"];
export type AgentApprovals = AgentDefinition["approvals"];
export type AgentApprovers = AgentApprovals["approvers"];
export type AgentLimits = AgentDefinition["limits"];
export type AgentSchedule = NonNullable<AgentDefinition["schedule"]>;
export type AgentGuardrails = AgentDefinition["guardrails"];
export type AgentEvalsConfig = AgentDefinition["evals"];
export type AgentObservability = AgentDefinition["observability"];
export type AgentTraceCapture = AgentObservability["capture"];
export type AgentExecutionMode = AgentDefinition["execution"];
export type AgentWebChat = AgentDefinition["web_chat"];
export type AgentCommunicationBinding = NonNullable<AgentDefinition["channel"]>;

export type AgentIssue = {
  /** Dotted field path, e.g. `tools.mcp.notion` or `instructions`. Empty for file-level problems. */
  path: string;
  code: string;
  message: string;
  line?: number;
  column?: number;
};

export type AgentParseResult =
  | { ok: true; value: AgentDefinition }
  | { ok: false; issues: AgentIssue[] };

function zodIssues(error: z.ZodError): AgentIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.map(String).join("."),
    code:
      issue.code === "unrecognized_keys"
        ? "agent.unknown_field"
        : issue.code === "custom"
          ? "agent.invalid_value"
          : issue.message === "Required"
            ? "agent.required"
            : `agent.${issue.code}`,
    message:
      issue.code === "unrecognized_keys"
        ? `Unknown field${issue.keys.length === 1 ? "" : "s"}: ${issue.keys.join(", ")}`
        : issue.message,
  }));
}

/** Cross-field rules zod cannot express per-field. */
function semanticIssues(definition: AgentDefinition): AgentIssue[] {
  const issues: AgentIssue[] = [];
  const stageflow = stageflowDefinitionValidation(definition);
  issues.push(...stageflow.errors);
  const staleAskPaths = new Set(stageflow.errors.filter((issue) => issue.path.startsWith("approvals.ask_first.")).map((issue) => issue.path));
  const granted = grantedToolIds(definition);
  definition.approvals.ask_first.forEach((tool, index) => {
    const path = `approvals.ask_first.${index}`;
    if (staleAskPaths.has(path)) return;
    if (!granted.has(tool) && !isWildcardMcpTool(definition, tool)) {
      issues.push({
        path,
        code: "agent.ask_first_not_granted",
        message: `${tool} is not a tool this agent is granted`,
      });
    }
  });
  definition.tools.stageflow.groups.forEach((group, index) => {
    if (!isToolGroupId(group)) {
      issues.push({ path: `tools.stageflow.groups.${index}`, code: "agent.stageflow_group_unknown", message: `${group} is not a Stageflow tool group` });
    } else if (isOperatorOnlyGroup(group)) {
      issues.push({ path: `tools.stageflow.groups.${index}`, code: "agent.stageflow_operator_only", message: `${group} decides things a person must decide, so it cannot be granted to an agent` });
    }
  });
  definition.tools.stageflow.tools.forEach((tool, index) => {
    if (!(tool in TOOL_META)) return;
    if (isOperatorOnlyTool(tool)) {
      issues.push({ path: `tools.stageflow.tools.${index}`, code: "agent.stageflow_operator_only", message: `${tool} is for operators only and cannot be granted to an agent` });
    }
  });
  if ("stageflow" in definition.tools.mcp) {
    issues.push({ path: "tools.mcp.stageflow", code: "agent.mcp_name_reserved", message: "stageflow is reserved for Stageflow's own tools; rename the MCP server" });
  }
  const seenKinds = new Set<string>();
  const keptInConversation = definition.ui.persistence === "conversation";
  definition.ui.kinds.forEach((kind, index) => {
    if (!isPresentableArtifactKind(kind)) {
      issues.push({
        path: `ui.kinds.${index}`,
        code: "agent.ui_kind_unknown",
        message: `${kind} is not an artifact kind an agent can present`,
      });
    } else if (keptInConversation && !isConversationCardKind(kind)) {
      issues.push({
        path: `ui.kinds.${index}`,
        code: "agent.ui_kind_needs_artifacts",
        message: `Cards kept in the conversation can be live.declarative, static.markdown, or live.html. Set ui.persistence to artifacts to show ${kind}`,
      });
    } else if (seenKinds.has(kind)) {
      issues.push({ path: `ui.kinds.${index}`, code: "agent.ui_kind_duplicate", message: `${kind} is listed twice` });
    } else {
      seenKinds.add(kind);
    }
  });
  const seenFunctions = new Set<string>();
  definition.ui.functions.forEach((id, index) => {
    if (!UI_FUNCTION_ID.test(id)) {
      issues.push({
        path: `ui.functions.${index}`,
        code: "agent.ui_function_invalid",
        message: `${id} is not a function id`,
      });
    } else if (seenFunctions.has(id)) {
      issues.push({ path: `ui.functions.${index}`, code: "agent.ui_function_duplicate", message: `${id} is listed twice` });
    } else {
      seenFunctions.add(id);
    }
  });
  if (!definition.ui.present && (definition.ui.kinds.length > 0 || definition.ui.functions.length > 0)) {
    issues.push({
      path: "ui.present",
      code: "agent.ui_present_required",
      message: "Turn on ui.present before listing kinds or functions",
    });
  }
  if (keptInConversation && definition.ui.functions.length > 0) {
    issues.push({
      path: "ui.functions",
      code: "agent.ui_functions_need_artifacts",
      message: "Cards kept in the conversation show only what the agent writes into them. Set ui.persistence to artifacts to bind live data from functions",
    });
  }
  if (definition.sub_agents.includes(definition.id)) {
    issues.push({
      path: "sub_agents",
      code: "agent.sub_agent_self",
      message: "An agent cannot call itself",
    });
  }
  return issues;
}

/** Parse an untrusted object (API body or parsed YAML) into a definition. */
export { stageflowDefinitionValidation, stageflowStaleIssues } from "../toolkit/stageflowToolNames.js";

export function parseAgentDefinition(raw: unknown): AgentParseResult {
  const parsed = agentDefinitionSchema.safeParse(raw, {
    error: (issue) => (issue.code === "invalid_type" && issue.input === undefined ? "Required" : undefined),
  });
  if (!parsed.success) return { ok: false, issues: zodIssues(parsed.error) };
  const issues = semanticIssues(parsed.data);
  if (issues.length > 0) return { ok: false, issues };
  return { ok: true, value: parsed.data };
}

export function parseAgentYaml(text: string): AgentParseResult {
  let raw: unknown;
  try {
    raw = parseYaml(text);
  } catch (error) {
    return {
      ok: false,
      issues: [
        {
          path: "",
          code: "agent.yaml_syntax",
          message: error instanceof YAMLParseError ? error.message.split("\n")[0]! : "YAML could not be parsed",
          ...yamlParsePosition(error),
        },
      ],
    };
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, issues: [{ path: "", code: "agent.invalid_shape", message: "Expected a YAML mapping" }] };
  }
  return parseAgentDefinition(raw);
}

/**
 * Canonical YAML: fixed key order, defaults omitted, so diffs between
 * revisions show only what an operator actually set.
 */
export function serializeAgentDefinition(definition: AgentDefinition): string {
  const defaults = agentDefinitionSchema.parse({ id: definition.id, name: "x", instructions: "x" });
  const out: Record<string, unknown> = {
    id: definition.id,
    name: definition.name,
  };
  if (definition.description) out.description = definition.description;
  if (definition.greeting) out.greeting = definition.greeting;
  out.enabled = definition.enabled;
  out.instructions = definition.instructions.endsWith("\n") ? definition.instructions : `${definition.instructions}\n`;
  const keys = [
    "project_context",
    "execution",
    "model",
    "tools",
    "ui",
    "approvals",
    "sub_agents",
    "sub_agent_depth",
    "guardrails",
    "evals",
    "observability",
    "channel",
    "memories",
    "web_chat",
    "schedule",
    "limits",
  ] as const;
  for (const key of keys) {
    const value = definition[key];
    if (value === undefined) continue;
    if (key === "memories" && Array.isArray(value) && value.length === 0) continue;
    const pruned = pruneDefaults(value, defaults[key]);
    if (pruned !== undefined) out[key] = pruned;
  }
  return stringifyYaml(out, { lineWidth: 0 });
}

function pruneDefaults(value: unknown, fallback: unknown): unknown {
  if (JSON.stringify(value) === JSON.stringify(fallback)) return undefined;
  if (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    fallback !== null &&
    typeof fallback === "object" &&
    !Array.isArray(fallback)
  ) {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      const pruned = pruneDefaults(child, (fallback as Record<string, unknown>)[key]);
      if (pruned !== undefined) result[key] = pruned;
    }
    return Object.keys(result).length > 0 ? result : undefined;
  }
  return value;
}

/** Builtin tool ids granted by whole groups and by single tools, in group order. */
export function grantedBuiltinTools(definition: Pick<AgentDefinition, "tools">): string[] {
  const granted = new Set<string>(definition.tools.builtin_tools ?? []);
  for (const group of definition.tools.builtin) for (const tool of BUILTIN_TOOL_GROUPS[group]) granted.add(tool);
  return BUILTIN_TOOL_IDS.filter((tool) => granted.has(tool));
}

/** save_card: the agent draws cards kept in the conversation (`ui.present`, `persistence: conversation`) and holds artifacts.write. */
export function agentHoldsSaveCard(definition: Pick<AgentDefinition, "tools"> & { ui?: AgentDefinition["ui"] }): boolean {
  return (
    definition.ui?.present === true &&
    uiKeepsCardsInConversation(definition.ui) &&
    grantedStageflowTools(definition.tools.stageflow).includes("save_artifact")
  );
}

/** Every tool id the definition grants: builtin tool names, `<server>.<tool>`, `agent:<id>`, and the memory tools when it attaches memories. */
export function grantedToolIds(
  definition: Pick<AgentDefinition, "tools" | "sub_agents"> & { ui?: AgentDefinition["ui"]; memories?: AgentDefinition["memories"] },
): Set<string> {
  const ids = new Set<string>();
  if (definition.ui?.present) ids.add(PRESENT_UI_TOOL_NAME);
  if (agentHoldsSaveCard(definition)) ids.add(SAVE_CARD_TOOL_NAME);
  for (const tool of grantedBuiltinTools(definition)) ids.add(tool);
  for (const [server, tools] of Object.entries(definition.tools.mcp)) {
    for (const tool of tools) ids.add(`${server}.${tool}`);
  }
  for (const tool of grantedStageflowTools(definition.tools.stageflow)) {
    // The operator MCP tool save_artifact takes an owner. An agent session publishes with publish_artifact, bound to itself.
    if (tool === "save_artifact") ids.add("publish_artifact");
    else ids.add(stageflowGrantId(tool));
  }
  for (const attachment of definition.tools.functions ?? []) ids.add(`function.${attachment.id}`);
  for (const agentId of definition.sub_agents) ids.add(`agent:${agentId}`);
  if (definition.memories?.length) for (const tool of ATTACHED_MEMORY_TOOL_NAMES) ids.add(tool);
  return ids;
}

function isWildcardMcpTool(definition: AgentDefinition, tool: string): boolean {
  const dot = tool.indexOf(".");
  if (dot <= 0) return false;
  return definition.tools.mcp[tool.slice(0, dot)]?.includes("*") ?? false;
}

/** A complete definition with every default applied, for a brand-new agent. */
export function newAgentDefinition(input: {
  id: string;
  name: string;
  instructions: string;
  description?: string;
}): AgentParseResult {
  return parseAgentDefinition({
    id: input.id,
    name: input.name,
    instructions: input.instructions,
    ...(input.description ? { description: input.description } : {}),
  });
}

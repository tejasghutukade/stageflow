import type { FunctionGrant } from "../config/loadFunction.js";
import type { PreEmitCheck } from "./preEmitCheck.js";
import type { StageSecretDecl } from "../runtime/stageSecretDecl.js";
import type { ToolRequirement } from "../config/toolRequires.js";

/** Typed emit/schema fields from `compileTargetContract`. Not catalog YAML keys. */
export type CompiledStageEmitBody = {
  payload_schema?: unknown;
  clone_input_schema?: unknown;
  pre_emit_checks?: PreEmitCheck[];
};

export const STAGE_GATE_KINDS = [
  "free_text",
  "confirm",
  "multi_question",
  "artifact_backed",
] as const;

export type StageGateKind = (typeof STAGE_GATE_KINDS)[number];

/**
 * Present only when the stage opted in (`artifacts.publish: true`).
 * Omitted and `publish: false` leave the stage without this field.
 */
export type StageArtifactsConfig = {
  publish: true;
  /** Ids that must be published by this attempt before a success envelope. */
  expect?: string[];
};

/** Target YAML `io:` block. Compiles onto StageConfig.payload_schema / clone_input_schema. */
export type StageIoYaml = {
  input: { schema: unknown };
  output: { schema: unknown };
};

/**
 * Loaded stage IR. Field names are the runtime contract (emit, VSE, snapshots),
 * not the catalog YAML spelling. Target YAML `io` / `verify` compile onto these
 * in `src/config/yamlDialect.ts`. Do not add new catalog keys here — add them on
 * the YAML dialect and map them in compileTargetContract.
 */
export type StageBrowserConfig = {
  profile?: string;
  headed?: boolean;
  allow_domains?: string[];
  /** Page the Host opens for a human login stage; defaults to `check.url`. */
  login_url?: string;
  check?: {
    url: string;
    logged_in_url?: string;
    logged_out_url?: string | string[];
  };
};

export const INDEPENDENCE_LEVELS = ["strict", "persistent", "open"] as const;

export type IndependenceLevel = (typeof INDEPENDENCE_LEVELS)[number];

export type StageChannelOperation = "send";

/** A pinned communication target for a stage. Targets are validated per provider. */
export type StageChannel = {
  alias?: string;
  connection: string;
  operations: StageChannelOperation[];
  to: string | string[];
  cc?: string[];
  /** Provider-specific message template, such as a pinned WhatsApp template. Validated by the provider. */
  template?: Record<string, unknown>;
};

export type StageConfig = {
  id: string;
  system_prompt: string;
  model?: string;
  /** Effective level after load. Omitted in YAML means persistent. */
  independence?: IndependenceLevel;
  /**
   * When true, the stage receives `<checkoutRoot>/AGENTS.md` as extra context.
   * Omitted and false are off. Not inherited. Requires a checkout binding.
   */
  checkout_context?: boolean;
  /** IR: success envelope.payload schema. YAML: `io.output.schema`. */
  payload_schema?: unknown;
  /** Declared ask_operator kinds this stage is expected to stop on. */
  gate_kinds?: StageGateKind[];
  /** IR: emit-phase checks. YAML: `verify` items whose `when` includes `emit`. */
  pre_emit_checks?: PreEmitCheck[];
  /** IR: inbound assignment schema. YAML: `io.input.schema`. */
  clone_input_schema?: unknown;
  /** Optional stage wall-clock timeout in milliseconds (no limit when omitted). */
  timeout_ms?: number;
  skill?: string;
  email?: { accountId: string; operations: ("send" | "reply" | "getMessage" | "search" | "downloadAttachment")[] }[];
  /** Servers this stage may use. */
  mcp?: string[];
  /**
   * Named tools per server. Absent means every tool of each server in `mcp`
   * (a YAML name list, or a map whose lists are all `"*"`). When present,
   * every server in `mcp` has an entry. `["*"]` means every tool of that server.
   */
  mcp_tools?: StageMcpTools;
  /** Communication channels this stage may send on. Inherits pipeline `channels` defaults. */
  channels?: StageChannel[];
  /** Memory ids copied from the pipeline at load. Not a stage YAML key. */
  memories?: string[];
  /** Declared Host secret names this stage may receive (Slot 6). */
  secrets?: StageSecretDecl[];
  /** Declared toolchain binaries this stage needs (Slot 9). */
  requires?: ToolRequirement[];
  /** Browser session settings for this stage; adds the agent-browser requirement. */
  browser?: StageBrowserConfig;
  /** Opt-in published artifacts. Absent unless `publish` is true. */
  artifacts?: StageArtifactsConfig;
  tools?: { functions: Array<{ id: string; grants: FunctionGrant[] }> };
  /**
   * Selects the StagePort backend for this stage, overriding pipeline/global.
   * Parsed but not yet consulted — see STAGE_LEVEL_AGENT_OVERRIDE_ENABLED.
   */
  agent?: string;
};

/** Server name to tool names. `["*"]` means every tool of that server. */
export type StageMcpTools = Readonly<Record<string, readonly string[]>>;

/** Named tools on a loaded stage. `undefined` means every tool of every server in `mcp`. */
export function stageMcpTools(
  stage: { mcp_tools?: StageMcpTools } | undefined,
): StageMcpTools | undefined {
  return stage?.mcp_tools;
}

export type LoadedStageConfig = StageConfig & {
  model: string;
  /** Which catalog tier supplied `model` (stage > pipeline > global). */
  model_tier?: "stage" | "pipeline" | "global";
};

import { Effect, Result } from "effect";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { parseChannels } from "../channels/stageChannels.js";
import { parseAgentField } from "../agent/agentBackend.js";
import { STAGEFLOW_MCP_SERVER_NAME } from "../agent/claudeTools.js";
import type { CompletionContract } from "../types/completion.js";
import {
  STAGE_GATE_KINDS,
  type StageConfig,
  type StageMcpTools,
  type StageGateKind,
} from "../types/stage.js";
import { compilePayloadSchema, UnresolvedSchemaRefError } from "../envelope/payloadSchema.js";
import { parseStageFunctionTools } from "./loadFunction.js";
import { loadFailure, loadSuccess, type LoadIssue, type LoadOutcome } from "./loadOutcome.js";
import { parseIndependenceField } from "./independenceField.js";
import { parseModelField } from "./modelField.js";
import {
  allowLegacyYamlAuthoring,
  dialectWarningForDocument,
  legacyAuthoringRejected,
  presentLegacyKeys,
} from "./legacyYaml.js";
import { parsePreEmitChecks } from "./parsePreEmitChecks.js";
import {
  catalogReadErrorMessage,
  type CatalogPath,
  type CatalogPathDisplay,
  type CatalogSource,
} from "./catalogSource.js";
import { folderLoadScope, sourceLoadScope, type CatalogLoadScope } from "./catalogLoadScope.js";
import { yamlParsePosition } from "./yamlParsePosition.js";
import { parseStageSecrets } from "../runtime/stageSecretDecl.js";
import { parseToolRequires } from "./toolRequires.js";
import { parseStageBrowser } from "./stageBrowser.js";
import { parseStageArtifacts } from "./stageArtifacts.js";
import {
  classifyYamlDocument,
  compileTargetContract,
  dialectFromKeys,
  mixedDialectIssue,
  STAGE_FILE_WIRING_KEYS,
  type CompiledTargetContract,
} from "./yamlDialect.js";
import { runEffect } from "../effect/runEffect.js";
import { CatalogSourceService, catalogSourceFromInstance } from "./catalogSourceEffect.js";

const afterCompletionByStage = new WeakMap<StageConfig, CompletionContract>();

export function afterCompletionForStage(stage: StageConfig): CompletionContract | undefined {
  return afterCompletionByStage.get(stage);
}

function toLoadOutcome<A>(effect: Effect.Effect<A, readonly LoadIssue[]>): LoadOutcome<A> {
  const result = Effect.runSync(Effect.result(effect));
  if (Result.isFailure(result)) {
    return loadFailure([...result.failure]);
  }
  return loadSuccess(result.success);
}

function fromLoadOutcome<A>(outcome: LoadOutcome<A>): Effect.Effect<A, readonly LoadIssue[]> {
  if (!outcome.ok) {
    return Effect.fail(outcome.issues);
  }
  return Effect.succeed(outcome.value);
}

function isGateKind(value: string): value is StageGateKind {
  return (STAGE_GATE_KINDS as readonly string[]).includes(value);
}

function parseTimeoutMsEffect(
  raw: unknown,
  label: string,
): Effect.Effect<number | undefined, readonly LoadIssue[]> {
  return Effect.gen(function* () {
    if (raw === undefined) return undefined;
    if (
      typeof raw !== "number" ||
      !Number.isFinite(raw) ||
      !Number.isInteger(raw) ||
      raw <= 0
    ) {
      return yield* Effect.fail([
        {
          code: "stage.invalid_timeout_ms",
          message: `Invalid stage ${label}: timeout_ms must be a positive integer (milliseconds)`,
          category: "stage",
        },
      ] satisfies readonly LoadIssue[]);
    }
    return raw;
  });
}

function parseGateKindsEffect(
  raw: unknown,
  label: string,
): Effect.Effect<StageGateKind[] | undefined, readonly LoadIssue[]> {
  return Effect.gen(function* () {
    if (raw === undefined) return undefined;
    if (!Array.isArray(raw) || !raw.every((item) => typeof item === "string")) {
      return yield* Effect.fail([
        {
          code: "stage.invalid_gate_kinds",
          message: `Invalid stage ${label}: gate_kinds must be an array of strings`,
          category: "stage",
        },
      ] satisfies readonly LoadIssue[]);
    }
    const kinds: StageGateKind[] = [];
    for (const item of raw) {
      if (!isGateKind(item)) {
        return yield* Effect.fail([
          {
            code: "stage.invalid_gate_kinds",
            message: `Invalid stage ${label}: unsupported gate kind "${item}" (allowed: ${STAGE_GATE_KINDS.join(", ")})`,
            category: "stage",
          },
        ] satisfies readonly LoadIssue[]);
      }
      kinds.push(item);
    }
    return kinds;
  });
}

function mcpFailEffect(
  label: string,
  message: string,
  stageId?: string,
): Effect.Effect<never, readonly LoadIssue[]> {
  return Effect.fail([
    {
      code: "stage.invalid_mcp",
      message: `Invalid stage ${label}: ${message}`,
      category: "stage",
      stageId,
    },
  ] satisfies readonly LoadIssue[]);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function takeServerNameEffect(
  raw: string,
  label: string,
  stageId: string | undefined,
  seen: Set<string>,
): Effect.Effect<string, readonly LoadIssue[]> {
  return Effect.gen(function* () {
    const name = raw.trim();
    if (name === "") {
      return yield* mcpFailEffect(label, "mcp entries must be non-empty strings", stageId);
    }
    if (name === STAGEFLOW_MCP_SERVER_NAME) {
      return yield* mcpFailEffect(
        label,
        `mcp must not include reserved name "${STAGEFLOW_MCP_SERVER_NAME}"`,
        stageId,
      );
    }
    if (seen.has(name)) {
      return yield* mcpFailEffect(label, `mcp contains duplicate name "${name}"`, stageId);
    }
    seen.add(name);
    return name;
  });
}

function parseToolListEffect(
  raw: unknown,
  server: string,
  label: string,
  stageId?: string,
): Effect.Effect<"*" | string[], readonly LoadIssue[]> {
  return Effect.gen(function* () {
    if (!Array.isArray(raw)) {
      return yield* mcpFailEffect(
        label,
        `mcp tool list for "${server}" must be an array of tool names`,
        stageId,
      );
    }
    if (raw.length === 0) {
      return yield* mcpFailEffect(
        label,
        `mcp tool list for "${server}" must name at least one tool`,
        stageId,
      );
    }
    const names: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (typeof item !== "string") {
        return yield* mcpFailEffect(
          label,
          `mcp tool list for "${server}" entries must be strings`,
          stageId,
        );
      }
      const name = item.trim();
      if (name === "") {
        return yield* mcpFailEffect(
          label,
          `mcp tool list for "${server}" entries must be non-empty strings`,
          stageId,
        );
      }
      if (seen.has(name)) {
        return yield* mcpFailEffect(
          label,
          `mcp tool list for "${server}" contains duplicate name "${name}"`,
          stageId,
        );
      }
      seen.add(name);
      names.push(name);
    }
    if (names.includes("*") && names.length !== 1) {
      return yield* mcpFailEffect(
        label,
        `mcp tool list for "${server}" must be tool names or a single "*"`,
        stageId,
      );
    }
    if (names.length === 1 && names[0] === "*") return "*";
    return names;
  });
}

export type ParsedStageMcp = {
  servers: string[];
  tools?: StageMcpTools;
};

function parseStageMcpNamesEffect(
  raw: unknown[],
  label: string,
  stageId?: string,
): Effect.Effect<ParsedStageMcp, readonly LoadIssue[]> {
  return Effect.gen(function* () {
    const names: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (typeof item !== "string") {
        return yield* mcpFailEffect(label, "mcp entries must be strings", stageId);
      }
      const name = yield* takeServerNameEffect(item, label, stageId, seen);
      names.push(name);
    }
    return { servers: names };
  });
}

function parseStageMcpMapEffect(
  raw: Record<string, unknown>,
  label: string,
  stageId?: string,
): Effect.Effect<ParsedStageMcp, readonly LoadIssue[]> {
  return Effect.gen(function* () {
    const servers: string[] = [];
    const seen = new Set<string>();
    const tools: Record<string, readonly string[]> = {};
    let named = false;
    for (const key of Object.keys(raw)) {
      const server = yield* takeServerNameEffect(key, label, stageId, seen);
      const list = yield* parseToolListEffect(raw[key], server, label, stageId);
      servers.push(server);
      if (list === "*") {
        tools[server] = ["*"];
      } else {
        named = true;
        tools[server] = list;
      }
    }
    if (!named) return { servers };
    return { servers, tools };
  });
}

function parseStageMcpEffect(
  raw: unknown,
  label: string,
  stageId?: string,
): Effect.Effect<ParsedStageMcp | undefined, readonly LoadIssue[]> {
  return Effect.gen(function* () {
    if (raw === undefined) return undefined;
    if (Array.isArray(raw)) return yield* parseStageMcpNamesEffect(raw, label, stageId);
    if (isPlainObject(raw)) return yield* parseStageMcpMapEffect(raw, label, stageId);
    return yield* mcpFailEffect(
      label,
      "mcp must be a list of server names or a map of server names to tool names",
      stageId,
    );
  });
}

export function parseStageMcp(
  raw: unknown,
  label: string,
  stageId?: string,
): LoadOutcome<ParsedStageMcp | undefined> {
  return toLoadOutcome(parseStageMcpEffect(raw, label, stageId));
}

function parseStageFieldsEffect(
  raw: Record<string, unknown>,
  label: string,
  entryId: string,
  deferSchemaRefs: boolean,
  requireIo: boolean,
  compiled?: CompiledTargetContract,
): Effect.Effect<StageConfig, readonly LoadIssue[]> {
  return Effect.gen(function* () {
    if (typeof raw.system_prompt !== "string") {
      return yield* Effect.fail([
        {
          code: "stage.invalid_shape",
          message: `Invalid stage ${label}: system_prompt is a required string`,
          category: "stage",
          stageId: entryId,
        },
      ] satisfies readonly LoadIssue[]);
    }

    const stage: StageConfig = {
      id: entryId,
      system_prompt: raw.system_prompt,
    };
    if (raw.email !== undefined) {
      const permissions = z
        .array(
          z
            .object({
              accountId: z.string().min(1).max(200),
              operations: z
                .array(
                  z.enum([
                    "send",
                    "reply",
                    "getMessage",
                    "search",
                    "downloadAttachment",
                  ]),
                )
                .min(1)
                .max(5),
            })
            .strict(),
        )
        .max(20)
        .safeParse(raw.email);
      if (
        !permissions.success ||
        new Set(permissions.data.map((permission) => permission.accountId)).size !==
          permissions.data.length
      ) {
        return yield* Effect.fail([
          {
            code: "stage.invalid_shape",
            message: `Invalid stage ${label}: invalid email permissions`,
            category: "stage",
            stageId: entryId,
          },
        ] satisfies readonly LoadIssue[]);
      }
      stage.email = permissions.data;
    }

    if (raw.clone_actions !== undefined) {
      return yield* Effect.fail([
        {
          code: "stage.invalid_clone_actions",
          message: `Invalid stage ${label}: "clone_actions" is no longer supported — use a Clone Chain instead`,
          category: "stage",
          stageId: entryId,
        },
      ] satisfies readonly LoadIssue[]);
    }

    const modelField = parseModelField(raw.model);
    if (!modelField.ok) {
      return yield* Effect.fail([
        {
          code: "stage.invalid_model",
          message: `Invalid stage ${label}: ${modelField.message}`,
          category: "stage",
          stageId: entryId,
        },
      ] satisfies readonly LoadIssue[]);
    }
    if (modelField.value !== undefined) {
      stage.model = modelField.value;
    }

    const independenceField = parseIndependenceField(raw.independence);
    if (!independenceField.ok) {
      return yield* Effect.fail([
        {
          code: "stage.invalid_independence",
          message: `Invalid stage ${label}: ${independenceField.message}`,
          category: "stage",
          stageId: entryId,
        },
      ] satisfies readonly LoadIssue[]);
    }
    if (independenceField.value !== undefined) {
      stage.independence = independenceField.value;
    }

    if (raw.checkout_context !== undefined && typeof raw.checkout_context !== "boolean") {
      return yield* Effect.fail([
        {
          code: "stage.invalid_checkout_context",
          message: `Invalid stage ${label}: checkout_context must be a boolean`,
          category: "stage",
          stageId: entryId,
        },
      ] satisfies readonly LoadIssue[]);
    }
    if (raw.checkout_context === true) {
      stage.checkout_context = true;
    }

    if (compiled) {
      if (compiled.payload_schema !== undefined) {
        stage.payload_schema = compiled.payload_schema;
      }
      if (compiled.clone_input_schema !== undefined) {
        stage.clone_input_schema = compiled.clone_input_schema;
      }
    } else {
      if (raw.payload_schema !== undefined) {
        if (
          raw.payload_schema === null ||
          typeof raw.payload_schema !== "object" ||
          Array.isArray(raw.payload_schema)
        ) {
          return yield* Effect.fail([
            {
              code: "stage.invalid_payload_schema",
              message: `Invalid stage ${label}: io.output.schema must be an object`,
              category: "stage",
              stageId: entryId,
            },
          ] satisfies readonly LoadIssue[]);
        }
        try {
          compilePayloadSchema(raw.payload_schema);
        } catch (err) {
          if (err instanceof UnresolvedSchemaRefError) {
            if (!deferSchemaRefs) {
              return yield* Effect.fail([
                {
                  code: "stage.unresolved_schema_ref",
                  message: `Invalid stage ${label}: ${err.message}`,
                  category: "stage",
                  stageId: entryId,
                },
              ] satisfies readonly LoadIssue[]);
            }
          } else {
            const message = err instanceof Error ? err.message : String(err);
            return yield* Effect.fail([
              {
                code: "stage.invalid_payload_schema",
                message: `Invalid stage ${label}: invalid io.output.schema: ${message}`,
                category: "stage",
                stageId: entryId,
              },
            ] satisfies readonly LoadIssue[]);
          }
        }
        stage.payload_schema = raw.payload_schema;
      }

      if (raw.clone_input_schema !== undefined) {
        if (
          raw.clone_input_schema === null ||
          typeof raw.clone_input_schema !== "object" ||
          Array.isArray(raw.clone_input_schema)
        ) {
          return yield* Effect.fail([
            {
              code: "stage.invalid_clone_input_schema",
              message: `Invalid stage ${label}: io.input.schema must be an object`,
              category: "stage",
              stageId: entryId,
            },
          ] satisfies readonly LoadIssue[]);
        }
        try {
          compilePayloadSchema(raw.clone_input_schema);
        } catch (err) {
          if (err instanceof UnresolvedSchemaRefError) {
            if (!deferSchemaRefs) {
              return yield* Effect.fail([
                {
                  code: "stage.unresolved_schema_ref",
                  message: `Invalid stage ${label}: ${err.message}`,
                  category: "stage",
                  stageId: entryId,
                },
              ] satisfies readonly LoadIssue[]);
            }
          } else {
            const message = err instanceof Error ? err.message : String(err);
            return yield* Effect.fail([
              {
                code: "stage.invalid_clone_input_schema",
                message: `Invalid stage ${label}: invalid io.input.schema: ${message}`,
                category: "stage",
                stageId: entryId,
              },
            ] satisfies readonly LoadIssue[]);
          }
        }
        stage.clone_input_schema = raw.clone_input_schema;
      }

      if (requireIo) {
        if (raw.payload_schema === undefined && raw.clone_input_schema === undefined) {
          return yield* Effect.fail([
            {
              code: "stage.invalid_io",
              message: `Invalid stage ${label}: io is required`,
              category: "stage",
              stageId: entryId,
            },
          ] satisfies readonly LoadIssue[]);
        }
        if (raw.payload_schema === undefined) {
          return yield* Effect.fail([
            {
              code: "stage.invalid_io",
              message: `Invalid stage ${label}: io.output.schema is required`,
              category: "stage",
              stageId: entryId,
            },
          ] satisfies readonly LoadIssue[]);
        }
        if (raw.clone_input_schema === undefined) {
          return yield* Effect.fail([
            {
              code: "stage.invalid_io",
              message: `Invalid stage ${label}: io.input.schema is required`,
              category: "stage",
              stageId: entryId,
            },
          ] satisfies readonly LoadIssue[]);
        }
      }
    }

    const gateKindsOutcome = toLoadOutcome(parseGateKindsEffect(raw.gate_kinds, label));
    if (!gateKindsOutcome.ok) {
      return yield* Effect.fail(
        gateKindsOutcome.issues.map((issue) => ({
          ...issue,
          stageId: entryId,
        })),
      );
    }
    if (gateKindsOutcome.value !== undefined) {
      stage.gate_kinds = gateKindsOutcome.value;
    }

    const timeoutMsOutcome = toLoadOutcome(parseTimeoutMsEffect(raw.timeout_ms, label));
    if (!timeoutMsOutcome.ok) {
      return yield* Effect.fail(
        timeoutMsOutcome.issues.map((issue) => ({
          ...issue,
          stageId: entryId,
        })),
      );
    }
    if (timeoutMsOutcome.value !== undefined) {
      stage.timeout_ms = timeoutMsOutcome.value;
    }

    if (compiled) {
      if (compiled.pre_emit_checks !== undefined) {
        stage.pre_emit_checks = compiled.pre_emit_checks;
      }
    } else {
      const preEmitChecksOutcome = parsePreEmitChecks(raw.pre_emit_checks, label);
      if (!preEmitChecksOutcome.ok) {
        return yield* Effect.fail(
          preEmitChecksOutcome.issues.map((issue) => ({
            ...issue,
            stageId: entryId,
          })),
        );
      }
      if (preEmitChecksOutcome.value !== undefined) {
        stage.pre_emit_checks = preEmitChecksOutcome.value;
      }
    }

    if (raw.skill !== undefined) {
      if (typeof raw.skill !== "string" || raw.skill.trim() === "") {
        return yield* Effect.fail([
          {
            code: "stage.invalid_skill",
            message: `Invalid stage ${label}: skill must be a non-empty string`,
            category: "stage",
            stageId: entryId,
          },
        ] satisfies readonly LoadIssue[]);
      }
      stage.skill = raw.skill.trim();
    }

    const mcp = yield* parseStageMcpEffect(raw.mcp, label, entryId);
    if (mcp !== undefined) {
      stage.mcp = mcp.servers;
      if (mcp.tools !== undefined) stage.mcp_tools = mcp.tools;
    }

    if (raw.channels !== undefined) {
      const channels = parseChannels(raw.channels);
      if (!channels.ok) {
        return yield* Effect.fail([
          {
            code: "stage.invalid_channels",
            message: `Invalid stage ${label}: ${channels.message}`,
            category: "stage",
            stageId: entryId,
          },
        ] satisfies readonly LoadIssue[]);
      }
      stage.channels = channels.value;
    }

    const secrets = yield* fromLoadOutcome(parseStageSecrets(raw.secrets, label, entryId));
    if (secrets !== undefined) {
      stage.secrets = secrets;
    }

    const requires = yield* fromLoadOutcome(
      parseToolRequires(raw.requires, `stage ${label}`, {
        code: "stage.invalid_requires",
        category: "stage",
        stageId: entryId,
      }),
    );
    if (requires !== undefined) {
      stage.requires = requires;
    }

    const browser = yield* fromLoadOutcome(parseStageBrowser(raw.browser, label, entryId));
    if (browser !== undefined) {
      stage.browser = browser;
    }

    const artifacts = yield* fromLoadOutcome(parseStageArtifacts(raw.artifacts, label, entryId));
    if (artifacts !== undefined) {
      stage.artifacts = artifacts;
    }

    const agentField = parseAgentField(raw.agent);
    if (!agentField.ok) {
      return yield* Effect.fail([
        {
          code: "stage.invalid_agent",
          message: `Invalid stage ${label}: ${agentField.message}`,
          category: "stage",
          stageId: entryId,
        },
      ] satisfies readonly LoadIssue[]);
    }
    if (agentField.value !== undefined) {
      stage.agent = agentField.value;
    }

    if (raw.tools !== undefined) {
      const tools = parseStageFunctionTools(raw.tools);
      if (!tools.ok) {
        return yield* Effect.fail([
          {
            code: "stage.invalid_shape",
            message: `Invalid stage ${label}: ${tools.message}`,
            category: "stage",
            stageId: entryId,
          },
        ] satisfies readonly LoadIssue[]);
      }
      if (tools.value.functions.length > 0) stage.tools = tools.value;
    }

    return stage;
  });
}

export type LoadStageOptions = {
  deferSchemaRefs?: boolean;
  requireIo?: boolean;
};

function loadStageFromObjectOutcomeEffect(
  raw: Record<string, unknown>,
  ctx: {
    entryId: string;
    declaringPath: string;
    deferSchemaRefs?: boolean;
    requireIo?: boolean;
  },
): Effect.Effect<StageConfig, readonly LoadIssue[]> {
  return Effect.gen(function* () {
    const label = `${ctx.entryId} (${ctx.declaringPath})`;
    const deferSchemaRefs = ctx.deferSchemaRefs === true;
    const requireIo = ctx.requireIo !== false;
    const dialect = dialectFromKeys(Object.keys(raw));
    if (dialect === "invalid") {
      return yield* Effect.fail([mixedDialectIssue()]);
    }
    const rejected = legacyAuthoringRejected(
      dialect,
      label,
      presentLegacyKeys(Object.keys(raw)),
    );
    if (rejected) return yield* Effect.fail([rejected]);
    if (dialect === "target") {
      const compiled = compileTargetContract(raw, {
        stageId: ctx.entryId,
        label,
        category: "stage",
        deferSchemaRefs,
        requireIo,
      });
      const compiledValue = yield* fromLoadOutcome(compiled);
      return yield* parseStageFieldsEffect(
        raw,
        label,
        ctx.entryId,
        deferSchemaRefs,
        requireIo,
        compiledValue,
      );
    }
    return yield* parseStageFieldsEffect(raw, label, ctx.entryId, deferSchemaRefs, requireIo);
  });
}

export function loadStageFromObjectOutcome(
  raw: Record<string, unknown>,
  ctx: {
    entryId: string;
    declaringPath: string;
    deferSchemaRefs?: boolean;
    requireIo?: boolean;
  },
): LoadOutcome<StageConfig> {
  return toLoadOutcome(loadStageFromObjectOutcomeEffect(raw, ctx));
}

function loadStageFromRecordOutcomeEffect(
  raw: Record<string, unknown>,
  filePath: string,
  options: LoadStageOptions,
): Effect.Effect<LoadOutcome<StageConfig>> {
  return Effect.gen(function* () {
    if (typeof raw?.id !== "string") {
      return loadFailure([
        {
          code: "stage.invalid_shape",
          message: `Invalid stage file ${filePath}: id and system_prompt are required strings`,
          category: "stage",
        },
      ]);
    }

    const dialect = classifyYamlDocument(raw);
    if (dialect === "invalid") {
      return loadFailure([mixedDialectIssue()]);
    }
    const rejected = legacyAuthoringRejected(
      dialect,
      filePath,
      presentLegacyKeys(Object.keys(raw)),
    );
    if (rejected) return loadFailure([rejected]);
    if (dialect === "target") {
      const wiring = STAGE_FILE_WIRING_KEYS.find((key) => raw[key] !== undefined);
      if (wiring) {
        return loadFailure([
          {
            code: "stage.invalid_shape",
            message: `Invalid stage file ${filePath}: new-dialect stage files must not declare wiring key "${wiring}"`,
            category: "stage",
            stageId: raw.id,
          },
        ]);
      }
    }

    let compiled: CompiledTargetContract | undefined;
    let afterCompletion: CompletionContract | undefined;
    const deferSchemaRefs = options.deferSchemaRefs === true;
    const requireIo = options.requireIo !== false;
    if (dialect === "target") {
      const compiledOutcome = compileTargetContract(raw, {
        stageId: raw.id,
        label: `file ${filePath}`,
        category: "stage",
        deferSchemaRefs,
        requireIo,
      });
      if (!compiledOutcome.ok) return compiledOutcome;
      compiled = compiledOutcome.value;
      afterCompletion = compiled.completion;
    }

    const parseOutcome = toLoadOutcome(
      parseStageFieldsEffect(
        raw,
        `file ${filePath}`,
        raw.id,
        deferSchemaRefs,
        requireIo,
        compiled,
      ),
    );
    if (!parseOutcome.ok) return parseOutcome;
    const stage = parseOutcome.value;

    if (stage.id !== raw.id) {
      return loadFailure([
        {
          code: "stage.invalid_shape",
          message: `Invalid stage file ${filePath}: id mismatch`,
          category: "stage",
          stageId: raw.id,
        },
      ]);
    }

    if (afterCompletion) afterCompletionByStage.set(stage, afterCompletion);
    const warning = allowLegacyYamlAuthoring()
      ? dialectWarningForDocument(raw, filePath)
      : undefined;
    return loadSuccess(stage, warning ? [warning] : undefined);
  });
}

function loadStageInScopeEffect(
  scope: CatalogLoadScope,
  stagePath: CatalogPath,
  options: LoadStageOptions = {},
): Effect.Effect<LoadOutcome<StageConfig>, never, CatalogSourceService> {
  return Effect.gen(function* () {
    const filePath = scope.display.toDisplay(stagePath);
    const catalogSource = yield* CatalogSourceService;
    const readResult = yield* Effect.result(catalogSource.readText(stagePath));
    if (Result.isFailure(readResult)) {
      const message = catalogReadErrorMessage(readResult.failure, filePath);
      return loadFailure([
        {
          code: "stage.load_error",
          message,
          category: "stage",
          ...yamlParsePosition(readResult.failure),
        },
      ]);
    }
    let raw: Record<string, unknown>;
    try {
      raw = parseYaml(readResult.success) as Record<string, unknown>;
    } catch (err) {
      const message = catalogReadErrorMessage(err, filePath);
      return loadFailure([
        {
          code: "stage.load_error",
          message,
          category: "stage",
          ...yamlParsePosition(err),
        },
      ]);
    }
    return yield* loadStageFromRecordOutcomeEffect(raw, filePath, options);
  });
}

export async function loadStageOutcome(
  filePath: string,
  options: LoadStageOptions = {},
): Promise<LoadOutcome<StageConfig>> {
  const { scope, anchor } = folderLoadScope(filePath);
  return runEffect(
    loadStageInScopeEffect(scope, anchor, options).pipe(
      Effect.provide(catalogSourceFromInstance(scope.source)),
    ),
  );
}

export async function loadStageFromSourceOutcome(
  source: CatalogSource,
  stagePath: CatalogPath,
  options: LoadStageOptions & { display?: CatalogPathDisplay } = {},
): Promise<LoadOutcome<StageConfig>> {
  const scope = sourceLoadScope(source, options);
  return runEffect(
    loadStageInScopeEffect(scope, stagePath, options).pipe(
      Effect.provide(catalogSourceFromInstance(source)),
    ),
  );
}

export async function loadStageInScope(
  scope: CatalogLoadScope,
  stagePath: CatalogPath,
  options: LoadStageOptions = {},
): Promise<LoadOutcome<StageConfig>> {
  return runEffect(
    loadStageInScopeEffect(scope, stagePath, options).pipe(
      Effect.provide(catalogSourceFromInstance(scope.source)),
    ),
  );
}

export async function loadStage(filePath: string): Promise<StageConfig> {
  const outcome = await loadStageOutcome(filePath);
  if (!outcome.ok) {
    throw new Error(outcome.issues[0].message);
  }
  return outcome.value;
}
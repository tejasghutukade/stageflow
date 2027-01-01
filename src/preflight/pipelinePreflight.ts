import { Effect, Result } from "effect";
import { globalStageflowHome } from "../project/globalHome.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { runEffect } from "../effect/runEffect.js";
import type { LoadedPipeline } from "../types/pipeline.js";
import {
  collectEffectiveRequires,
  type ToolRequirement,
} from "../config/toolRequires.js";
import { mcpStoredGrantStatus, reconnectNeededMessage } from "../config/mcpOAuth.js";
import {
  partitionHostLogin,
  resolveStageMcpServersDetailed,
  StageMcpError,
} from "../config/resolveStageMcpServers.js";
import {
  assertSecretPresent,
  loadSecretRegistry,
  SecretUnavailableError,
} from "../runtime/stageSecrets.js";
import { isForeverDeniedSecret } from "../runtime/stageEnvironment.js";
import { missingToolMessage } from "./toolHints.js";
import { checkStageChannels, checkStageChannelsEffect, type ChannelCheckOptions } from "./channelChecks.js";
import {
  checkToolchainRequirements,
  curatedStageEnv,
  type CheckToolchainOptions,
  type ToolchainCheck,
  type ToolchainCheckResult,
} from "./toolchain.js";

export type PreflightCheckKind =
  | "toolchain"
  | "secret"
  | "mcp"
  | "channel";

export type PreflightItem = {
  kind: PreflightCheckKind;
  status:
    | "ok"
    | "missing_tool"
    | "tool_version_mismatch"
    | "unknown_version"
    | "secret_unavailable"
    | "stage.unknown_secret"
    | "stage.denied_secret"
    | "unresolved_var"
    | "missing_catalog"
    | "unknown_server"
    | "invalid_config"
    | "untrusted_config_origin"
    | "needs_auth"
    | "insufficient_scope"
    | "connect_failed"
    | "channel_check_failed"
    | "capability_disabled";
  tool?: string;
  required?: string;
  found?: string;
  path?: string;
  secret?: string;
  stageId?: string;
  server?: string;
  /** Connection id for `kind: "channel"`. */
  connection?: string;
  /** Provider-neutral channel error code, such as CHANNEL_AUTH_FAILED. */
  channelCode?: string;
  retryable?: boolean;
  message?: string;
};

export type PipelinePreflightResult = {
  ok: boolean;
  checks: PreflightItem[];
  requirements: ToolRequirement[];
  toolchain: ToolchainCheckResult;
};

function toolchainItems(checks: ToolchainCheck[]): PreflightItem[] {
  return checks.map((c) => ({
    kind: "toolchain" as const,
    status: c.status,
    tool: c.tool,
    required: c.required,
    found: c.found,
    path: c.path,
    ...(c.status === "missing_tool" && missingToolMessage(c.tool) ? { message: missingToolMessage(c.tool) } : {}),
  }));
}

export async function checkStageSecretsPresence(
  loaded: LoadedPipeline,
  hostEnv: NodeJS.ProcessEnv = process.env,
  owner?: OwnerScope,
): Promise<PreflightItem[]> {
  const registry = await loadSecretRegistry(hostEnv, globalStageflowHome(), owner);
  const items: PreflightItem[] = [];
  for (const stage of loaded.stages) {
    for (const decl of stage.secrets ?? []) {
      if (isForeverDeniedSecret(decl.name)) {
        items.push({
          kind: "secret",
          status: "stage.denied_secret",
          secret: decl.name,
          stageId: stage.id,
          message: `secret "${decl.name}" is permanently denied`,
        });
        continue;
      }
      try {
        await assertSecretPresent(decl.name, registry, hostEnv);
        items.push({
          kind: "secret",
          status: "ok",
          secret: decl.name,
          stageId: stage.id,
        });
      } catch (err) {
        if (err instanceof SecretUnavailableError) {
          items.push({
            kind: "secret",
            status: "secret_unavailable",
            secret: decl.name,
            stageId: stage.id,
            message: err.message,
          });
          continue;
        }
        const message = err instanceof Error ? err.message : String(err);
        if (message.startsWith("stage.unknown_secret")) {
          items.push({
            kind: "secret",
            status: "stage.unknown_secret",
            secret: decl.name,
            stageId: stage.id,
            message: `unknown secret "${decl.name}" is not in the Host secret registry`,
          });
          continue;
        }
        items.push({
          kind: "secret",
          status: "secret_unavailable",
          secret: decl.name,
          stageId: stage.id,
          message,
        });
      }
    }
  }
  return items;
}

function checkStageMcpResolutionEffect(
  loaded: LoadedPipeline,
  options: {
    projectRoot: string;
    hostEnv?: NodeJS.ProcessEnv;
    owner?: OwnerScope;
  },
): Effect.Effect<PreflightItem[], Error> {
  return Effect.gen(function* () {
    const hostEnv = options.hostEnv ?? process.env;
    const stageEnv: NodeJS.ProcessEnv = { ...curatedStageEnv(hostEnv) };
    const registry = yield* Effect.promise(() => loadSecretRegistry(hostEnv, globalStageflowHome(), options.owner));

    for (const stage of loaded.stages) {
      for (const decl of stage.secrets ?? []) {
        // A missing secret is reported by checkStageSecretsPresence. A try/catch would not see a failed yield*.
        const present = yield* Effect.result(Effect.tryPromise(() => assertSecretPresent(decl.name, registry, hostEnv)));
        if (Result.isFailure(present) || registry.get(decl.name)?.kind !== "env") continue;
        const plain = hostEnv[decl.name];
        const filePath = hostEnv[`${decl.name}_FILE`];
        if (plain !== undefined && plain.length > 0) {
          stageEnv[decl.name] = plain;
        } else if (filePath !== undefined && filePath.length > 0) {
          yield* Effect.tryPromise({
            try: async () => {
              const { readFileSync } = await import("node:fs");
              stageEnv[decl.name] = readFileSync(filePath, "utf8").replace(/\r?\n$/, "");
            },
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          }).pipe(Effect.catch(() => Effect.void));
        }
      }
    }

    const items: PreflightItem[] = [];

    for (const stage of loaded.stages) {
      const allowlist = stage.mcp ?? [];
      if (allowlist.length === 0) continue;
      const resolutionResult = yield* Effect.result(
        Effect.tryPromise({
          try: () =>
            resolveStageMcpServersDetailed({
              projectRoot: options.projectRoot,
              allowlist,
              env: stageEnv,
              stageId: stage.id,
              scope: { kind: "stage", secrets: (stage.secrets ?? []).map((d) => d.name) },
            }),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }),
      );
      if (Result.isFailure(resolutionResult)) {
        const err = resolutionResult.failure;
        if (err instanceof StageMcpError) {
          items.push({
            kind: "mcp",
            status: err.code as PreflightItem["status"],
            stageId: stage.id,
            message: err.message,
          });
        } else {
          items.push({
            kind: "mcp",
            status: "invalid_config",
            stageId: stage.id,
            message: err.message,
          });
        }
        continue;
      }
      const resolution = resolutionResult.success;
      const split = yield* Effect.tryPromise({
        try: () => partitionHostLogin(resolution),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      const hostLogin = new Map(split.hostLogin.map((server) => [server.name, server.url]));
      for (const server of allowlist) {
        if (!hostLogin.has(server)) {
          items.push({ kind: "mcp", status: "ok", server, stageId: stage.id });
          continue;
        }
        const stored = yield* Effect.tryPromise({
          try: () => mcpStoredGrantStatus(server, hostLogin.get(server)),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
        const status = stored === "unavailable"
          ? "connect_failed"
          : stored === "authenticated"
            ? "ok"
            : "needs_auth";
        items.push({
          kind: "mcp",
          status,
          server,
          stageId: stage.id,
          ...(status === "ok"
            ? {}
            : { message: stored === "reconnect_needed" ? reconnectNeededMessage(server) : status }),
        });
      }
    }

    return items;
  });
}

export async function checkStageMcpResolution(
  loaded: LoadedPipeline,
  options: {
    projectRoot: string;
    hostEnv?: NodeJS.ProcessEnv;
  },
): Promise<PreflightItem[]> {
  return runEffect(checkStageMcpResolutionEffect(loaded, options));
}

function runPipelinePreflightEffect(
  loaded: LoadedPipeline,
  options: {
    projectRoot: string;
    hostEnv?: NodeJS.ProcessEnv;
    toolchain?: CheckToolchainOptions;
    strict?: boolean;
    forStart?: boolean;
    owner?: OwnerScope;
    channels?: Pick<ChannelCheckOptions, "providers" | "retryDelaysMs" | "attemptTimeoutMs">;
  },
): Effect.Effect<PipelinePreflightResult, Error> {
  return Effect.gen(function* () {
    const hostEnv = options.hostEnv ?? process.env;
    const strict = options.strict === true;
    const forStart = options.forStart === true;

    const reqOutcome = collectEffectiveRequires({
      pipelineRequires: loaded.pipeline.requires,
      stageRequires: loaded.stages.map((s) => s.requires),
      pipelineId: loaded.pipeline.id,
    });
    const requirements = reqOutcome.ok ? reqOutcome.value : [];

    const toolchain = checkToolchainRequirements(requirements, {
      ...options.toolchain,
      env: hostEnv,
      strict: forStart ? false : strict,
      failOnUnknownVersion: forStart ? false : strict,
    });

    const secretChecks = yield* Effect.promise(() => checkStageSecretsPresence(loaded, hostEnv, options.owner));
    const mcpChecks = yield* checkStageMcpResolutionEffect(loaded, {
      projectRoot: options.projectRoot,
      hostEnv,
      owner: options.owner,
    });

    const channelChecks = yield* checkStageChannelsEffect(loaded, {
      projectRoot: options.projectRoot,
      hostEnv,
      ...(options.owner !== undefined ? { owner: options.owner } : {}),
      ...options.channels,
    });

    const checks: PreflightItem[] = [
      ...toolchainItems(toolchain.checks),
      ...secretChecks,
      ...mcpChecks,
      ...channelChecks,
    ];

    const ok =
      toolchain.ok &&
      !secretChecks.some((c) => c.status !== "ok") &&
      !mcpChecks.some((c) => c.status !== "ok") &&
      !channelChecks.some((c) => c.status !== "ok");

    return { ok, checks, requirements, toolchain };
  });
}

export async function runPipelinePreflight(
  loaded: LoadedPipeline,
  options: {
    projectRoot: string;
    hostEnv?: NodeJS.ProcessEnv;
    toolchain?: CheckToolchainOptions;
    /** When true (doctor --strict / explicit), unknown_version fails. */
    strict?: boolean;
    /** start_run: unknown_version passes; missing/mismatch fail. */
    forStart?: boolean;
    owner?: OwnerScope;
    channels?: Pick<ChannelCheckOptions, "providers" | "retryDelaysMs" | "attemptTimeoutMs">;
  },
): Promise<PipelinePreflightResult> {
  return runEffect(runPipelinePreflightEffect(loaded, options));
}

export function preflightFailureCode(
  result: PipelinePreflightResult,
  options: { strict?: boolean; forStart?: boolean } = {},
): string | undefined {
  for (const check of result.checks) {
    if (check.status === "ok") continue;
    if (check.status === "unknown_version") {
      if (options.forStart) continue;
      if (!options.strict) continue;
      return "unknown_version";
    }
    return check.status;
  }
  return undefined;
}

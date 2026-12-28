import { sqliteArtifactStore } from "../runstore/sqlite/artifactStore.js";
import { LOCAL_OWNER } from "../owner/ownerScope.js";
import { accessSync, constants } from "node:fs";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { listProviderEnvCredentials } from "../agent/bootProviderConfig.js";
import { getCredentialSourceSettings } from "../agent/providerAuth.js";
import {
  probeGitVersion,
  runReadyzChecks,
  type ReadyzResult,
} from "../diagnostics/checks.js";
import { findMissingMcpCommands } from "../preflight/mcpCommands.js";
import { assertBashAvailable } from "../preflight/bash.js";
import { warnMissingCaPaths } from "../preflight/tls.js";
import {
  runPipelinePreflight,
  type PipelinePreflightResult,
} from "../preflight/pipelinePreflight.js";
import { loadPipelineOutcome } from "../config/loadPipeline.js";
import { MCP_CATALOG_FILENAME } from "../config/resolveStageMcpServers.js";
import { MIN_NODE } from "../evals/engine/promptfoo/pinned.js";
import { engineStatus } from "../evals/engine/promptfoo/status.js";
import { globalStageflowHome } from "../project/globalHome.js";
import { createRunStore } from "../runstore/createStore.js";
import {
  readFilesystemSize,
  resolveMinFreeDiskFloor,
} from "../runstore/diskUsage.js";
import type { RunStore } from "../runstore/port.js";
import { artifactSearchDoctorCheck, publishedArtifactStoreDoctorCheck } from "../diagnostics/artifactStoreCheck.js";
import { runStoreIntegrityCheck } from "../runstore/sqlite/applyStorePragmas.js";
import Database from "better-sqlite3";
import { readDoctorUpdateSection, type DoctorUpdateSection } from "../diagnostics/updateDoctor.js";
import type { InstallDescriptor } from "../update/types.js";
import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";

export type DoctorCheckStatus = "pass" | "warn" | "fail" | "skipped";

export type DoctorCheck = {
  id: string;
  status: DoctorCheckStatus;
  message: string;
  code?: string;
  issues?: Array<{ code: string; count: number; examples: string[] }>;
};

export type DoctorResult = {
  ok: boolean;
  checks: DoctorCheck[];
  preflight?: PipelinePreflightResult;
  update?: DoctorUpdateSection;
};


function doctorCall<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error =>
        cause instanceof Error ? cause : new Error(String(cause)),
    }),
  );
}

export type DoctorCommandIo = {
  log: (line: string) => void;
  error: (line: string) => void;
};

const defaultIo: DoctorCommandIo = {
  log: (line) => console.log(line),
  error: (line) => console.error(line),
};

function mapReadyzChecks(result: ReadyzResult, home: string): DoctorCheck[] {
  const out: DoctorCheck[] = [];
  const { checks } = result;

  if (checks.store_openable) {
    out.push({
      id: "store_openable",
      status: "pass",
      message: "Run store is openable",
    });
  } else {
    out.push({
      id: "store_openable",
      status: "fail",
      code: "store_not_openable",
      message: "Run store could not be opened or queried",
    });
  }

  if (checks.home_writable) {
    out.push({
      id: "home_writable",
      status: "pass",
      message: `${home} is writable`,
    });
  } else {
    const uid = process.getuid?.() ?? 0;
    const gid = process.getgid?.() ?? 0;
    out.push({
      id: "home_writable",
      status: "fail",
      code: "home_not_writable",
      message: `STAGEFLOW_HOME is not writable (${home}). Running as uid=${uid} gid=${gid}. Try: sudo chown -R ${uid}:${gid} ${home}`,
    });
  }

  if (checks.migrations_complete) {
    out.push({
      id: "migrations_complete",
      status: "pass",
      message: "Store migrations are complete",
    });
  } else {
    out.push({
      id: "migrations_complete",
      status: "fail",
      code: "migrations_incomplete",
      message: "Store schema migrations are incomplete",
    });
  }

  return out;
}

function storeIntegrityDoctorCheck(store: RunStore): DoctorCheck {
  const connection = (
    store as {
      connection?: {
        pragma?: (q: string, opts?: { simple?: boolean }) => unknown;
      };
    }
  ).connection;
  if (connection === undefined || typeof connection.pragma !== "function") {
    return {
      id: "store_integrity",
      status: "skipped",
      message: "Store has no sqlite connection for integrity_check",
    };
  }
  const outcome = runStoreIntegrityCheck({
    pragma: (source, options) => connection.pragma!(source, options),
  });
  if (outcome.ok) {
    return {
      id: "store_integrity",
      status: "pass",
      message: "PRAGMA integrity_check passed",
    };
  }
  return {
    id: "store_integrity",
    status: "fail",
    code: "store_integrity_failed",
    message: `store_integrity_failed: integrity_check returned ${outcome.detail}. Refuse to serve; restore with sf restore.`,
  };
}

async function gitDoctorCheck(gitPresent: boolean): Promise<DoctorCheck> {
  if (!gitPresent) {
    return {
      id: "git",
      status: "fail",
      code: "git_not_present",
      message: "git was not found on PATH",
    };
  }
  const version = await doctorCall(() => probeGitVersion());
  return {
    id: "git",
    status: "pass",
    message: version ?? "git is present",
  };
}

function bashCheck(): DoctorCheck {
  try {
    const bashPath = assertBashAvailable();
    return { id: "bash", status: "pass", message: `bash at ${bashPath}` };
  } catch (err) {
    return {
      id: "bash",
      status: "fail",
      code: "bash_not_found",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

function nodeVersionCheck(): DoctorCheck {
  const major = Number(process.versions.node.split(".")[0]);
  if (major >= 20) {
    return {
      id: "node",
      status: "pass",
      message: `Node ${process.version}`,
    };
  }
  return {
    id: "node",
    status: "warn",
    message: `Node ${process.version}; engines floor may differ from Pi/better-sqlite3 (not bumping engines.node)`,
  };
}

function evalEngineCheck(home: string): DoctorCheck {
  const status = engineStatus({ home });
  if (!status.installed) {
    return {
      id: "eval_engine",
      status: "skipped",
      message: `Eval engine not installed (optional; promptfoo ${status.pinned}). Run \`${status.installCommand}\``,
    };
  }
  if (!status.nodeOk) {
    return {
      id: "eval_engine",
      status: "warn",
      code: "EVAL_NODE_TOO_OLD",
      message: `Eval engine promptfoo ${status.version} installed, but Node ${status.node} is below the ${MIN_NODE} evals need`,
    };
  }
  return {
    id: "eval_engine",
    status: "pass",
    message: `Eval engine promptfoo ${status.version}`,
  };
}

function credentialsCheck(cwd: string, env: NodeJS.ProcessEnv): DoctorCheck {
  const rows = listProviderEnvCredentials(env);
  let sourceNote = "";
  try {
    const settings = getCredentialSourceSettings(cwd);
    const source =
      settings.credentialSource ?? settings.binding.source;
    sourceNote = `; credentialSource=${source}`;
  } catch {
    /* ignore settings read failures */
  }
  const conflictIds = rows
    .filter((row) => row.state === "conflict")
    .map((row) => row.providerId);
  if (conflictIds.length > 0) {
    return {
      id: "credentials",
      status: "fail",
      code: "provider_env_conflict",
      message: `Set only one of STAGEFLOW_PROVIDER_*_API_KEY or *_API_KEY_FILE per provider (conflict: ${conflictIds.join(", ")})${sourceNote}`,
    };
  }
  const unreadableIds = rows
    .filter((row) => row.state === "unreadable")
    .map((row) => row.providerId);
  const setIds = rows.filter((row) => row.state === "set").map((row) => row.providerId);
  if (unreadableIds.length > 0) {
    const detail = `Unreadable STAGEFLOW_PROVIDER_*_API_KEY_FILE for: ${unreadableIds.join(", ")}`;
    if (setIds.length > 0) {
      return {
        id: "credentials",
        status: "warn",
        code: "provider_env_unreadable",
        message: `Provider credentials in env: ${setIds.join(", ")}; ${detail}${sourceNote}`,
      };
    }
    return {
      id: "credentials",
      status: "warn",
      code: "provider_env_unreadable",
      message: `${detail}${sourceNote}`,
    };
  }
  if (setIds.length === 0) {
    return {
      id: "credentials",
      status: "warn",
      message: `No STAGEFLOW_PROVIDER_*_API_KEY set${sourceNote}`,
    };
  }
  return {
    id: "credentials",
    status: "pass",
    message: `Provider credentials in env: ${setIds.join(", ")}${sourceNote}`,
  };
}

function tlsCheck(env: NodeJS.ProcessEnv): DoctorCheck {
  const missing = warnMissingCaPaths(env);
  if (missing.length === 0) {
    const configured = ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR"].filter(
      (name) => Boolean(env[name]?.trim()),
    );
    if (configured.length === 0) {
      return {
        id: "tls_ca_paths",
        status: "skipped",
        message: "No NODE_EXTRA_CA_CERTS / SSL_CERT_FILE / SSL_CERT_DIR set",
      };
    }
    return {
      id: "tls_ca_paths",
      status: "pass",
      message: `CA paths exist: ${configured.join(", ")}`,
    };
  }
  return {
    id: "tls_ca_paths",
    status: "warn",
    code: "ca_path_missing",
    message: missing
      .map((w) => `${w.name}=${w.path} does not exist`)
      .join("; "),
  };
}

async function freeDiskCheck(
  home: string,
  env: NodeJS.ProcessEnv,
): Promise<DoctorCheck> {
  try {
    const size = await doctorCall(() => readFilesystemSize(home));
    const floor = resolveMinFreeDiskFloor(
      env.STAGEFLOW_MIN_FREE_DISK_BYTES,
      size.totalBytes,
    );
    const freeGiB = (size.freeBytes / (1024 * 1024 * 1024)).toFixed(2);
    if (floor === 0) {
      return {
        id: "free_disk",
        status: "pass",
        message: `${home} has ${freeGiB} GiB free (free-disk admission disabled)`,
      };
    }
    if (size.freeBytes < floor) {
      return {
        id: "free_disk",
        status: "warn",
        code: "insufficient_disk",
        message: `${home} has ${freeGiB} GiB free (below floor ${floor} bytes)`,
      };
    }
    return {
      id: "free_disk",
      status: "pass",
      message: `${home} has ${freeGiB} GiB free`,
    };
  } catch (err) {
    return {
      id: "free_disk",
      status: "warn",
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

async function mcpCommandsCheck(cwd: string): Promise<DoctorCheck[]> {
  const mcpPath = path.join(cwd, MCP_CATALOG_FILENAME);
  try {
    accessSync(mcpPath, constants.R_OK);
  } catch {
    return [
      {
        id: "mcp_commands",
        status: "skipped",
        message: `No ${MCP_CATALOG_FILENAME} in ${cwd}`,
      },
    ];
  }
  try {
    const raw = JSON.parse(await doctorCall(() => readFile(mcpPath, "utf8"))) as {
      mcpServers?: Record<string, { command?: string }>;
    };
    const missing = findMissingMcpCommands(raw.mcpServers ?? {});
    if (missing.length === 0) {
      return [
        {
          id: "mcp_commands",
          status: "pass",
          message: "All .mcp.json commands found on PATH",
        },
      ];
    }
    return missing.map((m) => ({
      id: `mcp_command:${m.serverName}`,
      status: "warn" as const,
      code: "command_not_on_path",
      message: `MCP server "${m.serverName}" command "${m.command}" is not on PATH`,
    }));
  } catch (err) {
    return [
      {
        id: "mcp_commands",
        status: "warn",
        message: err instanceof Error ? err.message : String(err),
      },
    ];
  }
}

function updateSectionToChecks(update: DoctorUpdateSection): DoctorCheck[] {
  const cap =
    update.capability.kind === "auto"
      ? "one-click update available"
      : update.capability.kind === "command"
        ? `manual update (${update.capability.reason})`
        : `notify only (${update.capability.reason})`;
  const availability = update.available
    ? update.latest
      ? `update available: ${update.latest}`
      : "update available"
    : "up to date";
  const checks: DoctorCheck[] = [
    {
      id: "update_install",
      status: "pass",
      message: `Install method ${update.installMethod}; ${cap}`,
    },
    {
      id: "update_available",
      status: update.available ? "warn" : "pass",
      message: `${availability} (current ${update.current})`,
    },
  ];
  if (update.interrupted) {
    checks.push({
      id: "update_interrupted",
      status: "warn",
      code: "update_interrupted",
      message: `Interrupted update at step ${update.interrupted.step} (${update.interrupted.fromVersion} → ${update.interrupted.toVersion}). ${update.interrupted.recoveryInstructions}`,
    });
  }
  return checks;
}

function preflightToDoctorChecks(
  preflight: PipelinePreflightResult,
  strict: boolean,
): DoctorCheck[] {
  return preflight.checks.map((c, i) => {
    const id =
      c.kind === "toolchain"
        ? `toolchain:${c.tool ?? i}`
        : c.kind === "secret"
          ? `secret:${c.secret ?? i}`
          : c.kind === "channel"
            ? `channel:${c.connection ?? i}`
            : `mcp:${c.server ?? c.stageId ?? i}`;
    let status: DoctorCheckStatus = "pass";
    if (c.status === "ok") {
      status = "pass";
    } else if (c.status === "unknown_version" && !strict) {
      status = "warn";
    } else {
      status = "fail";
    }
    return {
      id,
      status,
      code: c.status === "ok" ? undefined : c.status,
      message:
        c.message ??
        (c.kind === "toolchain"
          ? `${c.tool}: ${c.status}${c.required ? ` (required ${c.required})` : ""}${c.found ? `; found ${c.found}` : ""}`
          : c.status),
    };
  });
}

export async function runDoctorChecks(options?: {
  cwd?: string;
  homeDir?: string;
  store?: RunStore;
  env?: NodeJS.ProcessEnv;
  pipeline?: string;
  strict?: boolean;
  installProbe?: () => InstallDescriptor;
}): Promise<DoctorResult> {
  const cwd = options?.cwd ?? process.cwd();
  const home = options?.homeDir ?? globalStageflowHome();
  const env = options?.env ?? process.env;
  const strict = options?.strict === true;
  const checks: DoctorCheck[] = [];

  let store = options?.store;
  let closeStore = false;
  if (store === undefined) {
    try {
      store = createRunStore({ rootDir: home, openerMode: "migrate" });
      closeStore = true;
    } catch (err) {
      checks.push({
        id: "store_openable",
        status: "fail",
        code: "store_not_openable",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (store !== undefined) {
    const readyz = await doctorCall(() => runReadyzChecks({
      store,
      homeDir: home,
      bypassCache: true,
    }));
    checks.push(...mapReadyzChecks(readyz, home));
    checks.push(storeIntegrityDoctorCheck(store));
    const sqliteConnection = (
      store as { connection?: Database.Database }
    ).connection;
    if (sqliteConnection !== undefined && typeof sqliteConnection.prepare === "function") {
      const artifact = await doctorCall(() => publishedArtifactStoreDoctorCheck(sqliteArtifactStore(sqliteConnection), LOCAL_OWNER, home));
      checks.push({
        id: artifact.id,
        status: artifact.status,
        message: artifact.message,
        ...(artifact.code !== undefined ? { code: artifact.code } : {}),
        ...(artifact.issues !== undefined ? { issues: artifact.issues } : {}),
      });
      const search = await artifactSearchDoctorCheck(sqliteArtifactStore(sqliteConnection), LOCAL_OWNER);
      checks.push({
        id: search.id,
        status: search.status,
        message: search.message,
      });
    }
    checks.push(await doctorCall(() => gitDoctorCheck(readyz.checks.git_present)));
  }

  checks.push(bashCheck());
  checks.push(nodeVersionCheck());
  checks.push(credentialsCheck(cwd, env));
  checks.push(tlsCheck(env));
  checks.push(await doctorCall(() => freeDiskCheck(home, env)));
  checks.push(...(await doctorCall(() => mcpCommandsCheck(cwd))));
  checks.push(evalEngineCheck(home));

  const update = readDoctorUpdateSection({
    homeDir: home,
    ...(options?.installProbe ? { probe: options.installProbe } : {}),
  });
  checks.push(...updateSectionToChecks(update));

  let preflight: PipelinePreflightResult | undefined;
  if (options?.pipeline !== undefined) {
    const pipeline = options.pipeline;
    const outcome = await doctorCall(() => loadPipelineOutcome(pipeline, { cwd }));
    if (!outcome.ok) {
      checks.push({
        id: "pipeline_load",
        status: "fail",
        code: outcome.issues[0]?.code ?? "pipeline.load_error",
        message: outcome.issues[0]?.message ?? "Failed to load pipeline",
      });
    } else {
      preflight = await doctorCall(() => runPipelinePreflight(outcome.value, {
        projectRoot: cwd,
        hostEnv: env,
        strict,
      }));
      checks.push(...preflightToDoctorChecks(preflight, strict));
    }
  }

  if (closeStore && store !== undefined) {
    try {
      await doctorCall(() => store.close());
    } catch {
      /* ignore */
    }
  }

  const ok = !checks.some((c) => c.status === "fail");
  return { ok, checks, update, ...(preflight !== undefined ? { preflight } : {}) };
}

type ParsedDoctorArgs = {
  help: boolean;
  json: boolean;
  strict: boolean;
  pipeline?: string;
};

function parseDoctorArgs(args: string[]): ParsedDoctorArgs {
  let help = false;
  let json = false;
  let strict = false;
  let pipeline: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--pipeline") {
      const value = args[++i];
      if (value === undefined || value.length === 0) {
        throw new Error("Missing value for --pipeline");
      }
      pipeline = value;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  return { help, json, strict, pipeline };
}

export async function runDoctorCommand(
  args: string[],
  options: {
    cwd?: string;
    io?: Partial<DoctorCommandIo>;
    runChecks?: typeof runDoctorChecks;
  } = {},
): Promise<number> {
  const out: DoctorCommandIo = { ...defaultIo, ...options.io };
  const runChecks = options.runChecks ?? runDoctorChecks;
  try {
    const parsed = parseDoctorArgs(args);
    if (parsed.help) {
      out.error(DOCTOR_USAGE);
      return 0;
    }
    const result = await doctorCall(() => runChecks({
      cwd: options.cwd,
      pipeline: parsed.pipeline,
      strict: parsed.strict,
    }));
    if (parsed.json) {
      out.log(JSON.stringify(result, null, 2));
    } else {
      for (const check of result.checks) {
        out.log(`[${check.status}] ${check.id}: ${check.message}`);
      }
      if (!result.ok) {
        out.error(
          "sf doctor reported failures. Do not use doctor as a container HEALTHCHECK; use GET /livez.",
        );
      }
    }
    return result.ok ? 0 : 1;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    out.error(message);
    out.error(DOCTOR_USAGE);
    return 1;
  }
}

export const DOCTOR_USAGE = `Usage:
  sf doctor [--json] [--pipeline <path>] [--strict]

Run Host preflight checks (shared /readyz store/home/migrations/git, full PRAGMA integrity_check, plus bash, Node, credentials, TLS CA paths, free disk, MCP commands, cached update availability, install method, and interrupted-update recovery from the local journal).
With --pipeline, also checks pipeline requires:/secrets:/mcp against the toolchain manifest and curated stage env.
--strict treats unknown_version as failure (default: warn/pass).
Do not use sf doctor as a container HEALTHCHECK — use GET /livez instead.
`;

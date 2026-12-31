#!/usr/bin/env node

import "./telemetry/installEnvSnapshot.js";
import { runWithOwner } from "./owner/context.js";
import { LOCAL_OWNER, ownerScope, type OwnerScope } from "./owner/ownerScope.js";
import "./artifacts/library/telemetryEnv.js";
import { spawn } from "node:child_process";
import { A2A_USAGE, runA2aCommand } from "./cli/a2aCommand.js";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { globalStageBackendFromManifest, resolveStagePort } from "./agent/resolveStagePort.js";
import { readOpenRouterMaxTokens } from "./config/hostConfig.js";
import { BROWSER_USAGE, runBrowserCommand } from "./cli/browserCommand.js";
import { ARTIFACT_USAGE, runArtifactCommand } from "./cli/artifactCommand.js";
import {
  ENVELOPE_USAGE,
  runEnvelopeCommand,
} from "./cli/envelopeCommand.js";
import {
  EXPORT_RUN_USAGE,
  runExportRunCommand,
} from "./cli/exportRunCommand.js";
import {
  DEBUG_RUN_USAGE,
  runDebugRunCommand,
} from "./cli/debugRunCommand.js";
import {
  BACKUP_USAGE,
  runBackupCommand,
} from "./cli/backupCommand.js";
import { ARCHIVE_USAGE, runArchiveCommand } from "./cli/archiveCommand.js";
import {
  RESTORE_USAGE,
  runRestoreCommand,
} from "./cli/restoreCommand.js";
import {
  EXPORT_ALL_USAGE,
  runExportAllCommand,
} from "./cli/exportAllCommand.js";
import { INIT_USAGE, runInitCommand } from "./cli/initCommand.js";
import { PROVIDERS_USAGE, runProvidersCommand } from "./cli/providersCommand.js";
import { RUN_USAGE, runRunCommand } from "./cli/runCommand.js";
import { RUN_STAGE_USAGE, runRunStageCommand } from "./cli/runStageCommand.js";
import { RUNS_USAGE, runRunsCommand } from "./cli/runsCommand.js";
import { AGENTS_USAGE, runAgentsCommand } from "./cli/agentsCommand.js";
import { TRIGGER_USAGE, runTriggerCommand } from "./cli/triggerCommand.js";
import { PUBLISH_USAGE, runPublishCommand } from "./cli/publishCommand.js";
import { EVAL_USAGE, runEvalCommand } from "./cli/evalCommand.js";
import { resolveOperatorCatalog } from "./cli/operatorCatalog.js";
import { SKILLS_USAGE, runSkillsCommand } from "./cli/skillsCommand.js";
import { VALIDATE_USAGE, runValidateCommand } from "./cli/validateCommand.js";
import { GRAPH_USAGE, runGraphCommand } from "./cli/graphCommand.js";
import { MIGRATE_YAML_USAGE, runMigrateYamlCommand } from "./cli/migrateYamlCommand.js";
import { DOCTOR_USAGE, runDoctorCommand } from "./cli/doctorCommand.js";
import { READY_USAGE, runReadyCommand } from "./cli/readyCommand.js";
import { HOST_USAGE, runHostCommand } from "./cli/hostCommand.js";
import { TELEMETRY_USAGE, runTelemetryCommand } from "./cli/telemetryCommand.js";
import { UPDATE_USAGE, runUpdateCommand } from "./cli/updateCommand.js";
import { STARTERS_USAGE, runStartersCommand } from "./cli/startersCommand.js";
import { pinStageflowHome } from "./project/globalHome.js";
import { resolveStageflowContext } from "./project/resolveStageflowContext.js";
import { exitForOutcome, runStageWorker } from "./runtime/stageWorker.js";
import { scheduleExitWithDrain } from "./runtime/stageWorkerProtocol.js";
import { SF_STAGE_WORKER } from "./runtime/stageWorkerProtocol.js";
import type { OperatorCatalog } from "./runtime/stageAttemptBootstrap.js";
import { STAGE_BUILTIN_TOOL_NAMES, type StageBuiltinToolName } from "./tools/stageToolNames.js";
import { DEFAULT_PORT, startUiServer } from "./server/http.js";
import { startMcpServer } from "./server/mcpHost.js";
import { resolveListenHost } from "./server/listenHost.js";
import {
  assertBindAllowed,
  BindRefusedError,
  activeControlTokenSource,
  commitHostControlToken,
  ensureHostControlToken,
  retireGeneratedControlToken,
  generatedControlTokenLines,
  loadControlTokens,
  resolveClientBearerToken,
  type EnsuredHostControlToken,
} from "./server/controlToken.js";
import { warnIfHostUsesOtherHome } from "./cli/hostHomeWarning.js";
import { readStageflowHomeId } from "./diagnostics/checks.js";
import {
  oldHostRunningMessage,
  otherHostHomeMessage,
  probeStageflowHost,
  SF_SERVICE_CHILD,
} from "./server/ensureGlobalService.js";
import { resolveMcpStateless } from "./mcp/server.js";
import { PACKAGE_VERSION, BUILD_SHA } from "./package-meta.js";
import { installProxyDispatcher } from "./net/proxy.js";
import { warnMissingCaPaths } from "./preflight/tls.js";
import { logger as cliLogger } from "./logging/logger.js";

const UI_USAGE_LINE = `sf ui [--host <addr>] [--port ${DEFAULT_PORT}] [--no-open] [--mcp-stateless]`;
const MCP_USAGE_LINE = `sf mcp [--host <addr>] [--port ${DEFAULT_PORT}] [--mcp-stateless]`;

const UI_USAGE = `Usage:
  ${UI_USAGE_LINE}`;

const MCP_USAGE = `Usage:
  ${MCP_USAGE_LINE}`;

const COMMAND_USAGE: Record<string, string> = {
  init: INIT_USAGE,
  run: RUN_USAGE,
  "run-stage": RUN_STAGE_USAGE,
  validate: VALIDATE_USAGE,
  doctor: DOCTOR_USAGE,
  ready: READY_USAGE,
  host: HOST_USAGE,
  starters: STARTERS_USAGE,
  graph: GRAPH_USAGE,
  a2a: A2A_USAGE,
  "migrate-yaml": MIGRATE_YAML_USAGE,
  artifact: ARTIFACT_USAGE,
  envelope: ENVELOPE_USAGE,
  "export-run": EXPORT_RUN_USAGE,
  "debug-run": DEBUG_RUN_USAGE,
  backup: BACKUP_USAGE,
  archive: ARCHIVE_USAGE,
  restore: RESTORE_USAGE,
  export: EXPORT_ALL_USAGE,
  runs: RUNS_USAGE,
  trigger: TRIGGER_USAGE,
  publish: PUBLISH_USAGE,
  eval: EVAL_USAGE,
  agents: AGENTS_USAGE,
  providers: PROVIDERS_USAGE,
  skills: SKILLS_USAGE,
  browser: BROWSER_USAGE,
  telemetry: TELEMETRY_USAGE,
  update: UPDATE_USAGE,
  ui: UI_USAGE,
  mcp: MCP_USAGE,
};

const USAGE = `Usage:
  sf init
  sf run --task <path> --pipeline <path> [--checkout <path>] [--repository <owner/repo>] [--ref <ref>] [--json] [--include stages] [--skip-gates] [--git-sha <sha>] [--ci-pr-url <url>] [--ci-job-url <url>] [--operator-cwd <path>] [--operator-agent-dir <path>]
  sf run-stage (--stage <path> | --stage-inline '<json>') (--task <path> | --task-inline '<json>' | --envelope-ref <runId>:<stageId>[:<attempt>]) [--checkout <path>] [--model <id>] [--blocking] [--timeout-ms <n>] [--json]
  sf validate [--pipeline <path>] [--task <path>] [--strict] [--json]
  sf ready [--json] [--pipeline <path>]
  sf telemetry status|on|off [--json]
  sf update --check [--json]
  sf update [--yes] [--json]
  sf update --rollback [--yes] [--json]
  sf doctor [--json] [--pipeline <path>] [--strict]
  sf host status [--json]
  sf starters list|install [--json]
  sf graph --pipeline <path> [--json]
  sf migrate-yaml [path] [--root <path>] [--write] [--json] [--force]
  sf artifact list [--q <text>] [--kind <kind>] [--owner <pipeline:stage|agent:id>] [--tag <tag>] [--status <available|expired>] [--live] [--sort <updated|title|size>] [--order <asc|desc>] [--project-root <wire id or path>] [--limit <n>] [--json]
  sf artifact show <key> [--project-root <wire id or path>] [--json]
  sf artifact publish --owner <pipeline:stage|agent:id> --id <id> --kind <kind> --title <title> [--description <text>] [--tag <tag>]... [--summary <text>] [--project-root <wire id or path>] (--file <path> | --stdin) [--json]
  sf artifact delete <key> [--project-root <wire id or path>] [--yes] [--json]
  sf artifact origins <key> [--project-root <wire id or path>] [--json]
  sf artifact approve-origins <key> [--hash <h>] [--yes] [--project-root <wire id or path>] [--json]
  sf artifact revoke-origins <key> [--hash <h>] [--project-root <wire id or path>] [--json]
  sf artifact read --run <runId> --path <relPath> [--out <file>]
  sf envelope get --run <runId> --stage <stageId> [--json] [--from <sf-run.json>] [--detect-stage <id>] [--format envelope|handoff]
  sf export-run --run <runId> [--from <sf-run.json>] [--out <file>]
  sf debug-run <runId> [--out <file>]
  sf backup [--out <file>] [--db-only] [--no-credentials] [--include-a2a-artifacts] [--json]
  sf archive [--out <file>] [--include-secrets] [--include-a2a-artifacts] [--json]
  sf restore <file> [--force] [--json]
  sf export --all [--status <status>] [--since <iso>] [--pipeline <id-or-path>] [--out <file>]
  sf runs list [--status created|running|succeeded|failed] [--since <iso>] [--pipeline <id-or-path>] [--json]
  sf runs show --run <runId> [--from <sf-run.json>] [--json]
  sf runs verify --run <runId> --stage <stageId> [--json]
  sf runs recover --run <runId> --stage <stageId> [--guidance <text>] [--stop] [--json]
  sf runs waiting [--run <runId>] [--json]
  sf runs wait --run <runId> [--from <sf-run.json>] [--until any|waiting|terminal] [--timeout-ms <n>] [--json]
  sf runs answer --run <runId> --stage <stageId> [--answer '<json>'] [--json]
  sf runs retry --run <runId> --stage <stageId> [--json]
  sf runs resume --run <runId> --stage <stageId> [--json]
  sf runs abandon --run <runId> --stage <stageId> [--json]
  sf runs rerun --run <runId> [--pinned] [--json]
  sf trigger …   (see sf trigger --help)
  sf publish <pipeline-file|agent-id> --channel <name> [--revision <hash|n>] [--json]
  sf eval …      (see sf eval --help)
  sf agents …    (see sf agents --help)
  ${UI_USAGE_LINE}
  ${MCP_USAGE_LINE}
  sf providers list [--json]
  sf providers status [--provider <id>]
  sf providers detect
  sf providers source [get | set sf_owned]
  sf providers login <providerId> [--type api_key|oauth] [--api-key-env <VAR>]
  sf providers logout <providerId>
  sf skills list
  sf skills install --from-path <dir> [--skill-name <name>]
  sf skills install --from-zip <url-or-path> [--skill-name <name>] [--checksum sha256:<hex>]
  sf browser profiles [--json]
  sf browser status <name> [--json]
  sf browser check <name> --url <url> --logged-in <glob> [--logged-out <glob>]... [--headless] [--json]
  sf browser login <name> --url <login-url> --logged-in <glob> [--timeout-sec <n>]
  sf browser clear <name> [--yes]
  sf --version
  sf -V
  sf --help
  sf <command> --help
  sf a2a status|enable|reload [--json]
  sf a2a caller list|create|revoke [<id>] [--json]
  sf a2a publication list|create|edit|remove [<id>] [<file>] [--json]
  sf a2a validate|list [--config <path>]
  sf a2a add-caller <id> [--config <path>] [--token-env <NAME>]

Stageflow (sf) runs YAML-defined automatic stage pipelines.

Store backend: SF_STORE=sqlite only. SF_STORE=disk is rejected; disk-era .stageflow/runs trees import when the SQLite store is empty. Data under ~/.stageflow/.
`;

function isHelpFlag(arg: string): boolean {
  return arg === "--help" || arg === "-h";
}

export function resolveCliHelp(
  argv: string[],
): { text: string; exitCode: number } | undefined {
  const parsed = parseArgs(argv);
  if (parsed.help) {
    return { text: USAGE, exitCode: argv.slice(2).length === 0 ? 1 : 0 };
  }
  if (parsed.commandHelp !== undefined) {
    const text = COMMAND_USAGE[parsed.commandHelp];
    if (text === undefined) return undefined;
    return { text, exitCode: 0 };
  }
  return undefined;
}

function parseArgs(argv: string[]): {
  help: boolean;
  commandHelp?: string;
  version?: boolean;
  versionJson?: boolean;
  command?: string;
  task?: string;
  pipeline?: string;
  port?: number;
  host?: string;
  noOpen?: boolean;
  checkout?: string;
  repository?: string;
  ref?: string;
  mcpStateless?: boolean;
} {
  const args = argv.slice(2);
  if (args.length === 0) {
    return { help: true };
  }
  if (args[0] !== undefined && isHelpFlag(args[0]) && args.length === 1) {
    return { help: true };
  }
  if (args[0] === "--version" || args[0] === "-V") {
    const versionJson = args.includes("--json");
    const rest = args.slice(1).filter((a) => a !== "--json");
    if (rest.length > 0) {
      throw new Error(`Unexpected argument: ${rest[0]}`);
    }
    return { help: false, version: true, versionJson };
  }

  const command = args[0];
  if (
    command !== undefined &&
    Object.hasOwn(COMMAND_USAGE, command) &&
    args.slice(1).some(isHelpFlag)
  ) {
    return { help: false, commandHelp: command };
  }
  if (
    command === "providers" ||
    command === "validate" ||
    command === "doctor" ||
    command === "ready" ||
    command === "telemetry" ||
    command === "update" ||
    command === "host" ||
    command === "starters" ||
    command === "graph" ||
    command === "a2a" ||
    command === "migrate-yaml" ||
    command === "run" ||
    command === "run-stage" ||
    command === "init" ||
    command === "artifact" ||
    command === "envelope" ||
    command === "export-run" ||
    command === "debug-run" ||
    command === "backup" ||
    command === "archive" ||
    command === "restore" ||
    command === "export" ||
    command === "runs" ||
    command === "trigger" ||
    command === "publish" ||
    command === "eval" ||
    command === "agents" ||
    command === "skills" ||
    command === "browser"
  ) {
    return { help: false, command };
  }

  if (args.some(isHelpFlag)) {
    return { help: true };
  }

  let task: string | undefined;
  let pipeline: string | undefined;
  let port: number | undefined;
  let host: string | undefined;
  let noOpen = false;
  let checkout: string | undefined;
  let repository: string | undefined;
  let ref: string | undefined;
  let mcpStateless = false;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--task") {
      task = args[++i];
    } else if (args[i] === "--pipeline") {
      pipeline = args[++i];
    } else if (args[i] === "--checkout") {
      const raw = args[++i];
      if (raw === undefined || raw.length === 0) {
        throw new Error("Missing value for --checkout");
      }
      checkout = raw;
    } else if (args[i] === "--repository") {
      const raw = args[++i];
      if (raw === undefined || raw.length === 0) {
        throw new Error("Missing value for --repository");
      }
      repository = raw;
    } else if (args[i] === "--ref") {
      const raw = args[++i];
      if (raw === undefined || raw.length === 0) {
        throw new Error("Missing value for --ref");
      }
      ref = raw;
    } else if (args[i] === "--port") {
      const raw = args[++i];
      port = Number(raw);
      if (!Number.isFinite(port) || port <= 0) {
        throw new Error(`Invalid --port: ${raw}`);
      }
    } else if (args[i] === "--host") {
      const raw = args[++i];
      if (raw === undefined || raw.length === 0) {
        throw new Error("Missing value for --host");
      }
      host = raw;
    } else if (args[i] === "--no-open") {
      noOpen = true;
    } else if (args[i] === "--mcp-stateless") {
      mcpStateless = true;
    }
  }
  return {
    help: false,
    command,
    task,
    pipeline,
    port,
    host,
    noOpen,
    checkout,
    repository,
    ref,
    mcpStateless,
  };
}

export function parseRunStageArgs(argv: string[]): {
  runId: string;
  stageId: string;
  /** The run's owner. Absent means the local owner (a worker started by hand). */
  owner: OwnerScope;
  mode?: "run" | "resume" | "feedback_resume" | "new_session" | "timeout_resume";
  resumeAnswer?: unknown;
  resumeAnswerFromStdin?: boolean;
  attempt?: number;
  sessionFilePath?: string;
  operatorCatalog?: OperatorCatalog;
  skipGates?: boolean;
  builtinTools?: StageBuiltinToolName[];
} {
  let builtinTools: StageBuiltinToolName[] | undefined;
  let runId: string | undefined;
  let stageId: string | undefined;
  let owner: OwnerScope = LOCAL_OWNER;
  let mode: "run" | "resume" | "feedback_resume" | "new_session" | "timeout_resume" | undefined;
  let resumeAnswer: unknown;
  let resumeAnswerFromStdin = false;
  let attempt: number | undefined;
  let sessionFilePath: string | undefined;
  let operatorCwd: string | undefined;
  let operatorAgentDir: string | undefined;
  let skipGates = false;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--stageflow-home") {
      i += 1;
      continue;
    }
    if (argv[i] === "--run-id") {
      runId = argv[++i];
    } else if (argv[i] === "--stage-id") {
      stageId = argv[++i];
    } else if (argv[i] === "--owner") {
      owner = ownerScope(argv[++i] ?? "");
    } else if (argv[i] === "--mode") {
      const raw = argv[++i];
      if (
        raw !== "run" &&
        raw !== "resume" &&
        raw !== "feedback_resume" &&
        raw !== "new_session" &&
        raw !== "timeout_resume"
      ) {
        throw new Error(
          "--mode must be run, resume, feedback_resume, new_session, or timeout_resume",
        );
      }
      mode = raw;
    } else if (argv[i] === "--resume-answer") {
      const raw = argv[++i];
      if (raw === undefined) {
        throw new Error("Missing value for --resume-answer");
      }
      try {
        resumeAnswer = JSON.parse(raw) as unknown;
      } catch {
        throw new Error("--resume-answer must be valid JSON");
      }
    } else if (argv[i] === "--resume-answer-stdin") {
      resumeAnswerFromStdin = true;
    } else if (argv[i] === "--attempt") {
      const raw = argv[++i];
      if (raw === undefined) {
        throw new Error("Missing value for --attempt");
      }
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error("--attempt must be a positive integer");
      }
      attempt = parsed;
    } else if (argv[i] === "--session-file") {
      sessionFilePath = argv[++i];
      if (sessionFilePath === undefined) {
        throw new Error("Missing value for --session-file");
      }
    } else if (argv[i] === "--operator-cwd") {
      operatorCwd = argv[++i];
      if (operatorCwd === undefined) {
        throw new Error("Missing value for --operator-cwd");
      }
    } else if (argv[i] === "--operator-agent-dir") {
      operatorAgentDir = argv[++i];
      if (operatorAgentDir === undefined) {
        throw new Error("Missing value for --operator-agent-dir");
      }
    } else if (argv[i] === "--skip-gates") {
      skipGates = true;
    } else if (argv[i] === "--builtin-tools") {
      // Comma-separated; an empty value leaves the stage no built-in tools.
      const names = (argv[++i] ?? "").split(",");
      builtinTools = STAGE_BUILTIN_TOOL_NAMES.filter((name) => names.includes(name));
    }
  }
  if (!runId || !stageId) {
    throw new Error("Missing --run-id and/or --stage-id");
  }
  const operatorCatalog = resolveOperatorCatalog({
    flags: { operatorCwd, operatorAgentDir },
    env: process.env,
    defaultCwd: process.cwd(),
  });
  return {
    runId,
    stageId,
    owner,
    mode,
    resumeAnswer,
    ...(resumeAnswerFromStdin ? { resumeAnswerFromStdin } : {}),
    attempt,
    sessionFilePath,
    skipGates,
    operatorCatalog,
    ...(builtinTools !== undefined ? { builtinTools } : {}),
  };
}

async function nativeModuleCheck(): Promise<number> {
  try {
    const mod = await import("better-sqlite3");
    const db = new mod.default(":memory:");
    db.prepare("select 1 as ok").get();
    db.close();
    console.log("ok");
    process.exit(0);
  } catch {
    console.error("native-check failed");
    process.exit(1);
  }
}

async function handleInternalRunStage(argv: string[]): Promise<number> {
  if (process.env[SF_STAGE_WORKER] !== "1") {
    process.env[SF_STAGE_WORKER] = "1";
  }
  installProxyDispatcher(process.env, {
    log: (msg) => cliLogger.info("proxy.dispatcher", msg),
  });
  const parsed = parseRunStageArgs(argv);
  if (parsed.resumeAnswerFromStdin) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    try {
      parsed.resumeAnswer = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
    } catch {
      throw new Error("--resume-answer must be valid JSON");
    }
  }
  const outcome = await runStageWorker({
    owner: parsed.owner,
    runId: parsed.runId,
    stageId: parsed.stageId,
    rootDir: process.cwd(),
    mode:
      parsed.mode ??
      (parsed.resumeAnswer !== undefined ? "resume" : "run"),
    resumeAnswer: parsed.resumeAnswer,
    attempt: parsed.attempt,
    sessionFilePath: parsed.sessionFilePath,
    operatorCatalog: parsed.operatorCatalog,
    skipGates: parsed.skipGates,
    ...(parsed.builtinTools !== undefined ? { builtinTools: parsed.builtinTools } : {}),
  });
  return exitForOutcome(outcome);
}

function defaultOpenBrowser(url: string): void {
  const platform = process.platform;
  let child;
  if (platform === "darwin") {
    child = spawn("open", [url], { detached: true, stdio: "ignore" });
  } else if (platform === "win32") {
    child = spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" });
  } else {
    child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
  }
  child.on("error", () => {});
  child.unref();
}

let openBrowserImpl: (url: string) => void = defaultOpenBrowser;

export function setOpenBrowserForTests(fn: ((url: string) => void) | undefined): void {
  openBrowserImpl = fn ?? defaultOpenBrowser;
}

function openBrowser(url: string): void {
  openBrowserImpl(url);
}

function isNoOpenEnabled(
  flag: boolean | undefined,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (flag) return true;
  const raw = env.STAGEFLOW_NO_OPEN;
  if (raw === undefined || raw.trim() === "") return false;
  const normalized = raw.trim().toLowerCase();
  return normalized !== "0" && normalized !== "false";
}

function pinStageWorkerHomeFromArgv(argv: string[]): void {
  const args = argv.slice(2);
  if (args[0] !== "internal" || args[1] !== "run-stage") return;
  process.env[SF_STAGE_WORKER] = "1";
  const fromEnv = process.env.SF_WORKER_STAGEFLOW_HOME;
  const flag = args.indexOf("--stageflow-home");
  const fromArg = flag >= 0 ? args[flag + 1] : undefined;
  const value = fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : fromArg;
  if (value !== undefined && value.length > 0) {
    pinStageflowHome(value, { exportEnv: false });
  }
  delete process.env.SF_WORKER_STAGEFLOW_HOME;
  delete process.env.STAGEFLOW_HOME;
}

export function main(argv: string[]): Promise<number> {
  return runWithOwner(LOCAL_OWNER, () => runMain(argv));
}

async function runMain(argv: string[]): Promise<number> {
  try {
    pinStageWorkerHomeFromArgv(argv);
    installProxyDispatcher(process.env, {
      log: (msg) => cliLogger.info("proxy.dispatcher", msg),
    });
    for (const warning of warnMissingCaPaths(process.env)) {
      cliLogger.warn(
        "tls.ca_missing",
        `${warning.name} points to missing path: ${warning.path}`,
      );
    }
    const help = resolveCliHelp(argv);
    if (help) {
      console.log(help.text);
      return help.exitCode;
    }
    const parsed = parseArgs(argv);
    if (parsed.version) {
      if (parsed.versionJson) {
        console.log(
          JSON.stringify({
            version: PACKAGE_VERSION,
            build_sha: BUILD_SHA,
          }),
        );
      } else {
        console.log(PACKAGE_VERSION);
      }
      return 0;
    }

    if (argv[2] === "internal" && argv[3] === "native-check") {
      if (argv.length !== 4) {
        console.error("Unknown arguments");
        return 1;
      }
      return nativeModuleCheck();
    }

    const ctx = await resolveStageflowContext(process.cwd());

    await warnIfHostUsesOtherHome(parsed.command);

    if (parsed.command === "a2a") {
      return runA2aCommand(argv.slice(3), { cwd: ctx.invocationCwd, projectRoot: ctx.projectRoot });
    }

    if (parsed.command === "init") {
      return runInitCommand(argv.slice(3), { cwd: ctx.invocationCwd });
    }

    if (parsed.command === "validate") {
      return runValidateCommand(argv.slice(3), {
        cwd: ctx.invocationCwd,
        projectRoot: ctx.projectRoot,
      });
    }

    if (parsed.command === "doctor") {
      return runDoctorCommand(argv.slice(3), { cwd: ctx.invocationCwd });
    }

    if (parsed.command === "ready") {
      return runReadyCommand(argv.slice(3), { cwd: ctx.invocationCwd });
    }

    if (parsed.command === "telemetry") {
      return runTelemetryCommand(argv.slice(3));
    }

    if (parsed.command === "update") {
      return runUpdateCommand(argv.slice(3));
    }

    if (parsed.command === "host") {
      return runHostCommand(argv.slice(3));
    }

    if (parsed.command === "starters") {
      return runStartersCommand(argv.slice(3), { cwd: ctx.invocationCwd });
    }

    if (parsed.command === "graph") {
      return runGraphCommand(argv.slice(3), {
        cwd: ctx.invocationCwd,
        projectRoot: ctx.projectRoot,
      });
    }

    if (parsed.command === "migrate-yaml") {
      return runMigrateYamlCommand(argv.slice(3), {
        cwd: ctx.invocationCwd,
        projectRoot: ctx.projectRoot,
      });
    }

    if (parsed.command === "run") {
      return runRunCommand(argv.slice(3), {
        cwd: ctx.invocationCwd,
      });
    }

    if (parsed.command === "run-stage") {
      return runRunStageCommand(argv.slice(3), {
        cwd: ctx.invocationCwd,
      });
    }

    if (parsed.command === "artifact") {
      return runArtifactCommand(argv.slice(3), {
        cwd: ctx.invocationCwd,
        projectRoot: ctx.projectRoot,
      });
    }

    if (parsed.command === "envelope") {
      return runEnvelopeCommand(argv.slice(3), {
        cwd: ctx.invocationCwd,
        projectRoot: ctx.projectRoot,
      });
    }

    if (parsed.command === "export-run") {
      return runExportRunCommand(argv.slice(3), {
        cwd: ctx.invocationCwd,
        projectRoot: ctx.projectRoot,
      });
    }

    if (parsed.command === "debug-run") {
      return runDebugRunCommand(argv.slice(3), {
        cwd: ctx.invocationCwd,
        projectRoot: ctx.projectRoot,
      });
    }

    if (parsed.command === "backup") {
      return runBackupCommand(argv.slice(3), {
        cwd: ctx.invocationCwd,
      });
    }

    if (parsed.command === "archive") {
      return runArchiveCommand(argv.slice(3));
    }

    if (parsed.command === "restore") {
      return runRestoreCommand(argv.slice(3));
    }

    if (parsed.command === "export") {
      return runExportAllCommand(argv.slice(3), {
        cwd: ctx.invocationCwd,
      });
    }

    if (parsed.command === "runs") {
      return runRunsCommand(argv.slice(3), {
        cwd: ctx.invocationCwd,
      });
    }

    if (parsed.command === "trigger") {
      return runTriggerCommand(argv.slice(3), {
        cwd: ctx.invocationCwd,
      });
    }

    if (parsed.command === "publish") {
      return runPublishCommand(argv.slice(3), {
        cwd: ctx.invocationCwd,
        projectRoot: ctx.projectRoot,
      });
    }

    if (parsed.command === "eval") {
      return runEvalCommand(argv.slice(3), {
        cwd: ctx.invocationCwd,
        projectRoot: ctx.projectRoot,
      });
    }

    if (parsed.command === "agents") {
      return runAgentsCommand(argv.slice(3), {
        cwd: ctx.invocationCwd,
      });
    }

    if (parsed.command === "providers") {
      return runProvidersCommand(argv.slice(3), ctx.invocationCwd);
    }

    if (parsed.command === "skills") {
      return runSkillsCommand(argv.slice(3), {
        cwd: ctx.invocationCwd,
        projectRoot: ctx.projectRoot,
      });
    }

    if (parsed.command === "browser") {
      return runBrowserCommand(argv.slice(3));
    }

    const globalAgent = globalStageBackendFromManifest(ctx.manifest);

    if (parsed.command === "ui") {
      const listenHost = resolveListenHost({ flag: parsed.host });
      const already = await printIfHostAlreadyRunning({
        port: parsed.port,
        host: parsed.host,
        command: "ui",
        noOpen: parsed.noOpen,
      });
      if (already !== null) return already;
      const ensuredToken = ensureHostControlToken();
      const tokens = loadControlTokens(process.env, ensuredToken.token);
      assertBindAllowed(listenHost, tokens);
      const mcpStateless = resolveMcpStateless({
        mcpStateless: parsed.mcpStateless,
      });
      const host = await startUiServer({
        agent: resolveStagePort({ global: globalAgent }, { openRouterMaxTokens: readOpenRouterMaxTokens(process.env) }),
        cwd: ctx.invocationCwd,
        rootDir: ctx.projectRoot,
        port: parsed.port,
        host: listenHost,
        mcpStateless,
        controlTokens: tokens,
      });
      const tokenSaved = commitHostControlTokenOrWarn(ensuredToken);
      retireGeneratedControlToken(ensuredToken);
      if (host.store) {
        try {
          await host.store.ensureProject(LOCAL_OWNER, ctx.projectRoot);
        } catch {
          // The console still serves seeded catalogs when this project cannot be registered.
        }
      }
      console.log(`Operator console: ${host.url}`);
      console.log(`MCP endpoint: ${host.mcpUrl}`);
      if (tokenSaved) printGeneratedControlToken(ensuredToken);
      if (!isNoOpenEnabled(parsed.noOpen)) {
        openBrowser(consoleOpenUrl(host.url, host.consoleLogin.mint()));
      }
      const outcome = await host.shutdown.whenDrained();
      return outcome.exitCode;
    }

    if (parsed.command === "mcp") {
      if (parsed.noOpen) {
        throw new Error("--no-open is only valid with sf ui");
      }
      const listenHost = resolveListenHost({ flag: parsed.host });
      const already = await printIfHostAlreadyRunning({
        port: parsed.port,
        host: parsed.host,
        command: "mcp",
      });
      if (already !== null) return already;
      const ensuredToken = ensureHostControlToken();
      const tokens = loadControlTokens(process.env, ensuredToken.token);
      assertBindAllowed(listenHost, tokens);
      const mcpStateless = resolveMcpStateless({
        mcpStateless: parsed.mcpStateless,
      });
      const host = await startMcpServer({
        agent: resolveStagePort({ global: globalAgent }, { openRouterMaxTokens: readOpenRouterMaxTokens(process.env) }),
        cwd: ctx.invocationCwd,
        rootDir: ctx.projectRoot,
        port: parsed.port,
        host: listenHost,
        mcpStateless,
        controlTokens: tokens,
      });
      const tokenSaved = commitHostControlTokenOrWarn(ensuredToken);
      retireGeneratedControlToken(ensuredToken);
      console.log(`MCP endpoint: ${host.mcpUrl}`);
      if (tokenSaved) printGeneratedControlToken(ensuredToken);
      const outcome = await host.shutdown.whenDrained();
      return outcome.exitCode;
    }

    if (parsed.command === "internal") {
      const subArgs = argv.slice(3);
      const subcommand = subArgs[0];
      if (subcommand !== "run-stage") {
        console.error(`Unknown internal command: ${subcommand ?? "(none)"}`);
        return 1;
      }
      return handleInternalRunStage(subArgs.slice(1));
    }

    console.error(`Unknown command: ${parsed.command}`);
    console.error(USAGE);
    return 1;
  } catch (err) {
    if (err instanceof BindRefusedError) {
      console.error(err.message);
      return err.exitCode;
    }
    const message = err instanceof Error ? err.message : String(err);
    console.error(
      (err as { code?: unknown } | null)?.code === "host_locked" && !message.startsWith("host_locked")
        ? `host_locked: ${message}`
        : message,
    );
    return 1;
  }
}

function probeUrl(listenHost: string, port: number): string {
  const host =
    listenHost === "0.0.0.0" || listenHost === "::" ? "127.0.0.1" : listenHost;
  const hostname = host.includes(":") ? `[${host}]` : host;
  return `http://${hostname}:${port}`;
}

async function printIfHostAlreadyRunning(options: {
  port: number | undefined;
  host?: string;
  command: "ui" | "mcp";
  noOpen?: boolean;
}): Promise<number | null> {
  const bound = options.port ?? DEFAULT_PORT;
  const listenHost = resolveListenHost({ flag: options.host });
  const base = probeUrl(listenHost, bound);
  const probed = await probeStageflowHost(base, { expectedHomeId: () => readStageflowHomeId() });
  if (probed === "foreign") {
    console.error(`Port ${bound} is in use by another program. Use --port.`);
    return 1;
  }
  if (probed === "old_stageflow") {
    console.error(oldHostRunningMessage(bound));
    return 1;
  }
  if (probed === "other_home") {
    console.error(otherHostHomeMessage(bound));
    return 1;
  }
  if (probed !== "up" && probed !== "starting") return null;
  console.log(`Stageflow is already running at ${base}`);
  console.log(`Operator console: ${base}`);
  const source = activeControlTokenSource();
  if (source.tokenFile !== null) {
    console.log(`Control token file: ${source.tokenFile}`);
  } else if (source.source === "env") {
    console.log("Control token: set by the operator in STAGEFLOW_CONTROL_TOKEN");
  }
  if (options.command === "ui" && !isNoOpenEnabled(options.noOpen)) {
    openBrowser(consoleOpenUrl(base, await mintConsoleLoginCodeOverHttp(base)));
  }
  return 0;
}

async function mintConsoleLoginCodeOverHttp(base: string): Promise<string | undefined> {
  const token = resolveClientBearerToken("POST");
  if (token === undefined) return undefined;
  try {
    const res = await fetch(`${base}/api/console-login/mint`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return undefined;
    const body = (await res.json()) as { code?: unknown };
    return typeof body.code === "string" && body.code.length > 0 ? body.code : undefined;
  } catch {
    return undefined;
  }
}

function revealControlToken(): boolean {
  return process.env[SF_SERVICE_CHILD] !== "1";
}

export function consoleOpenUrl(baseUrl: string, code: string | undefined): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return baseUrl;
  }
  const host = parsed.hostname;
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
    return baseUrl;
  }
  if (code === undefined || code.length === 0) return baseUrl;
  parsed.hash = `code=${encodeURIComponent(code)}`;
  return parsed.toString();
}

/** Save a minted token. On failure the Host keeps running with it in memory; returns false so the caller skips the normal lines. */
function commitHostControlTokenOrWarn(ensured: EnsuredHostControlToken): boolean {
  try {
    commitHostControlToken(ensured);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? "unknown";
    if (ensured.token) process.env.STAGEFLOW_CONTROL_TOKEN = ensured.token;
    if (revealControlToken() && ensured.token) {
      console.error(
        `Could not save the control token to ${ensured.filePath} (${code}). This Host keeps running with the token below; it changes on the next start.`,
      );
      console.log(`Control token: ${ensured.token}`);
    } else {
      console.error(
        `Could not save the control token to ${ensured.filePath} (${code}). Other sf commands cannot authenticate to this Host. Fix the file and restart it.`,
      );
    }
    return false;
  }
}

function printGeneratedControlToken(ensured: EnsuredHostControlToken): void {
  for (const line of generatedControlTokenLines(ensured, {
    revealToken: revealControlToken(),
  })) {
    console.log(line);
  }
}

function normalizeCliEntry(filePath: string): string {
  const resolved = path.resolve(filePath);
  let canonical: string;
  try {
    canonical = realpathSync(resolved);
  } catch {
    canonical = resolved;
  }
  return canonical.replace(/\.(?:[cm]?[jt]s)$/i, "");
}

export function sameCliEntry(a: string, b: string): boolean {
  return normalizeCliEntry(a) === normalizeCliEntry(b);
}

function isDirectCliInvocation(): boolean {
  const self = fileURLToPath(import.meta.url);
  return process.argv.slice(1).some((arg) => sameCliEntry(arg, self));
}

if (isDirectCliInvocation()) {
  main(process.argv)
    .then((code) => {
      scheduleExitWithDrain(code);
    })
    .catch((err) => {
      console.error(err instanceof Error ? err.message : String(err));
      scheduleExitWithDrain(1);
    });
}

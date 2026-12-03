import {
  validateCatalog as defaultValidateCatalog,
  type ValidationResult,
} from "../config/validateCatalog.js";
import {
  exitCodeForValidation,
  formatValidationHuman,
  formatValidationJson,
  runValidateCliCall,
} from "./validateOutput.js";
import { resolveCliProjectRootLocal } from "./resolveCliProjectRoot.js";

export const VALIDATE_USAGE = `Usage:
  sf validate [--project-root <id-or-path>] [--pipeline <path>] [--task <path>] [--trigger <path>] [--strict] [--json]

  With no flags, validates all pipelines and tasks declared in stageflow.yaml (manifest-all).
  --pipeline validates one pipeline file (includes uses:/include: transitively).
  --task validates one task file.
  --trigger validates one trigger file, including its pipeline/task refs.`;

export type ValidateCommandIo = {
  log: (line: string) => void;
  error: (line: string) => void;
};

const defaultIo: ValidateCommandIo = {
  log: (line) => console.log(line),
  error: (line) => console.error(line),
};

type ParsedValidateArgs = {
  help: boolean;
  projectRoot?: string;
  pipeline?: string;
  task?: string;
  trigger?: string;
  strict: boolean;
  json: boolean;
};

function parseValidateArgs(args: string[]): ParsedValidateArgs {
  if (args.length === 0) {
    return { help: false, strict: false, json: false };
  }
  if (args[0] === "--help" || args[0] === "-h") {
    return { help: true, strict: false, json: false };
  }

  let projectRoot: string | undefined;
  let pipeline: string | undefined;
  let task: string | undefined;
  let trigger: string | undefined;
  let strict = false;
  let json = false;
  let help = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--project-root") {
      const value = args[++i];
      if (value === undefined || value.length === 0) {
        throw new Error("Missing value for --project-root");
      }
      projectRoot = value;
    } else if (arg === "--pipeline") {
      const value = args[++i];
      if (value === undefined || value.length === 0) {
        throw new Error("Missing value for --pipeline");
      }
      pipeline = value;
    } else if (arg === "--task") {
      const value = args[++i];
      if (value === undefined || value.length === 0) {
        throw new Error("Missing value for --task");
      }
      task = value;
    } else if (arg === "--trigger") {
      const value = args[++i];
      if (value === undefined || value.length === 0) {
        throw new Error("Missing value for --trigger");
      }
      trigger = value;
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }

  const scopedFlagCount = [pipeline, task, trigger].filter((v) => v !== undefined).length;
  if (scopedFlagCount > 1) {
    throw new Error("Use at most one of --pipeline, --task, or --trigger");
  }

  return { help, projectRoot, pipeline, task, trigger, strict, json };
}

export async function runValidateCommand(
  args: string[],
  options: {
    cwd?: string;
    projectRoot?: string;
    io?: Partial<ValidateCommandIo>;
    validateCatalog?: (
      options: Parameters<typeof defaultValidateCatalog>[0],
    ) => Promise<ValidationResult>;
  } = {},
): Promise<number> {
  const shellCwd = options.cwd ?? process.cwd();
  const out: ValidateCommandIo = { ...defaultIo, ...options.io };
  const validateCatalogFn = options.validateCatalog ?? defaultValidateCatalog;

  try {
    const parsed = parseValidateArgs(args);
    if (parsed.help) {
      out.error(VALIDATE_USAGE);
      return 0;
    }

    let cwd = shellCwd;
    let projectRoot = options.projectRoot ?? shellCwd;
    if (parsed.projectRoot !== undefined) {
      const resolved = resolveCliProjectRootLocal(parsed.projectRoot);
      if (!resolved) {
        throw new Error(`Unknown project_root: ${parsed.projectRoot.trim()}`);
      }
      cwd = resolved.rootPath;
      projectRoot = resolved.rootPath;
    }

    const scope = parsed.pipeline
      ? "pipeline"
      : parsed.task
        ? "task"
        : parsed.trigger
          ? "trigger"
          : "full";

    const result = await runValidateCliCall(() =>
      validateCatalogFn({
        scope,
        cwd,
        projectRoot,
        pipeline: parsed.pipeline,
        task: parsed.task,
        trigger: parsed.trigger,
        strict: parsed.strict,
      }),
    );

    if (parsed.json) {
      out.log(formatValidationJson(result));
    } else {
      out.log(formatValidationHuman(result, { strict: parsed.strict }));
    }

    return exitCodeForValidation(result);
  } catch (err) {
    const message =
      err instanceof Error
        ? err.message
        : typeof err === "string"
          ? err
          : "Validate command failed";
    out.error(message);
    out.error(VALIDATE_USAGE);
    return 1;
  }
}

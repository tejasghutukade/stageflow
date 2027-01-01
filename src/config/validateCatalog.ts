import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { InlinePipelineDefinition, LoadedPipeline } from "../types/pipeline.js";
import type { TriggerFile } from "../types/trigger.js";
import { globalStageflowHome } from "../project/globalHome.js";
import {
  INLINE_PIPELINE_PATH,
  loadPipelineFromObjectOutcome,
  loadPipelineOutcome,
  resolvePipelinePath,
} from "./loadPipeline.js";
import type { LoadIssue } from "./loadOutcome.js";
import { loadStageOutcome } from "./loadStage.js";
import { loadTaskOutcome } from "./loadTask.js";
import { loadTriggerOutcome } from "./loadTrigger.js";
import { secretRefError, triggerSourceTakesSecret } from "./triggerSecret.js";
import { githubMatchActionError, isGithubTriggerAction } from "./githubTriggerAction.js";
import { ModelCatalog } from "../models/catalog.js";
import { loadEvalCatalog } from "./evalCatalog.js";
import { evalFindingsFromIssues } from "./validateEval.js";
import { readYamlObject } from "./readYamlObject.js";
import { stageFilenameStem } from "./stageFilenameStem.js";
import { resolveCatalogContext } from "./resolveCatalogContext.js";
import { getCatalogScanPaths } from "./browseCatalog.js";
import { manifestPathForProject } from "./loadStageflowManifest.js";
import {
  MCP_CATALOG_FILENAME,
  StageMcpError,
  assertMcpAllowlistKnown,
  loadMcpCatalog,
  mcpCatalogPath,
} from "./resolveStageMcpServers.js";
import { loadSecretRegistry } from "../runtime/stageSecrets.js";
import { isForeverDeniedSecret } from "../runtime/stageEnvironment.js";
import { findMissingMcpCommands } from "../preflight/mcpCommands.js";
import { ChannelError } from "../channels/errors.js";
import { ChannelRegistry } from "../channels/registry.js";
import { validateStageChannels } from "../channels/stageChannels.js";
import type { AnyChannelProvider } from "../channels/types.js";
import { currentMemoryOwner, inspectMemory, memoryStoreOr } from "../memory/host.js";
import type { MemoryStorePort } from "../memory/store.js";
import { findingsForModelPlaceholders } from "./modelPlaceholder.js";
import { getRequestOwner, runWithOwner } from "../owner/context.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { asAgentBackendId } from "../agent/agentBackend.js";
import { resolveStageBackend } from "../agent/resolveStagePort.js";
import { loadStageflowManifestOutcome } from "./loadStageflowManifest.js";
import {
  CAPABILITY_UNAVAILABLE_FINDING,
  capabilityUnavailableMessage,
  isCapabilityEnabled,
  isLocalToolServerEntry,
  localToolServerUse,
  unavailableStageCapability,
  isCapabilityDisabledByHost,
} from "../server/hostCapabilities.js";

export type ValidationSeverity = "error" | "warning";

export type ValidationCategory = "pipeline" | "stage" | "catalog" | "task" | "trigger" | "eval" | "dataset";

export type ValidationFindingCode =
  | "pipeline.invalid_shape"
  | "pipeline.dag_error"
  | "pipeline.missing_stage"
  | "pipeline.load_error"
  | "pipeline.string_stage_ref"
  | "pipeline.stage_uses_inline_conflict"
  | "pipeline.stage_missing_body"
  | "pipeline.stage_id_mismatch"
  | "pipeline.stage_wrapper_skill_rejected"
  | "pipeline.invalid_completion"
  | "catalog.path_case_mismatch"
  | "pipeline.invalid_recovery"
  | "pipeline.include_cycle"
  | "pipeline.include_invalid"
  | "pipeline.include_duplicate_stage"
  | "pipeline.invalid_agent"
  | "pipeline.invalid_model"
  | "pipeline.invalid_independence"
  | "pipeline.invalid_verify"
  | "pipeline.io_incompatible"
  | "pipeline.model_applies"
  | "pipeline.route_if_invalid"
  | "pipeline.route_all_gated"
  | "pipeline.invalid_requires"
  | "pipeline.requires_conflict"
  | "pipeline.invalid_channels"
  | "pipeline.invalid_memories"
  | "pipeline.memory_unavailable"
  | "stage.invalid_shape"
  | "stage.invalid_model"
  | "stage.invalid_independence"
  | "stage.invalid_checkout_context"
  | "stage.checkout_context_unbound"
  | "stage.missing_model"
  | "stage.invalid_payload_schema"
  | "stage.invalid_clone_input_schema"
  | "stage.unresolved_schema_ref"
  | "stage.invalid_clone_actions"
  | "stage.invalid_gate_kinds"
  | "stage.invalid_pre_emit_checks"
  | "stage.invalid_timeout_ms"
  | "stage.invalid_skill"
  | "stage.invalid_mcp"
  | "stage.invalid_channels"
  | "stage.channel_unavailable"
  | "stage.capability_unavailable"
  | "stage.invalid_browser"
  | "stage.invalid_artifacts"
  | "stage.invalid_secrets"
  | "stage.unknown_secret"
  | "stage.denied_secret"
  | "stage.invalid_requires"
  | "stage.invalid_agent"
  | "stage.invalid_io"
  | "stage.load_error"
  | "stage.id_filename_mismatch"
  | "task.invalid_shape"
  | "task.load_error"
  | "task.entry_input_unmet"
  | "task.binding_conflict"
  | "task.repository_ref_required"
  | "task.ref_without_repository"
  | "task.repository_invalid"
  | "trigger.invalid_shape"
  | "trigger.load_error"
  | "trigger.revision_conflict"
  | "trigger.unknown_pipeline"
  | "trigger.unknown_task"
  | "trigger.github_action_required"
  | "trigger.invalid_github_action"
  | "trigger.invalid_secret_ref"
  | "catalog.duplicate_pipeline_id"
  | "catalog.manifest_missing"
  | "catalog.manifest_invalid"
  | "catalog.empty_catalog"
  | "catalog.manifest_load_error"
  | "catalog.invalid_mcp"
  | "catalog.mcp_command_missing"
  | "catalog.mixed_yaml_dialect"
  | "catalog.legacy_yaml"
  | "catalog.stageflow_home_absolute_path"
  | "catalog.model_placeholder"
  | "function.missing"
  | "function.kind_mismatch"
  | "function.grant_not_requested"
  | "function.under_granted"
  | "function.invalid"
  | "function.format_conflict"
  | "function.id_conflict"
  | "function.routing_requires_route"
  | "function.routing_conflicts_with_if";

export type ValidationFinding = {
  severity: ValidationSeverity;
  code: ValidationFindingCode | string;
  path: string;
  message: string;
  category: ValidationCategory;
  pipelineId?: string;
  stageId?: string;
  line?: number;
  column?: number;
};

export type ValidationScope = "full" | "pipeline" | "task" | "trigger" | "stage";

export type ValidateCatalogOptions = {
  cwd?: string;
  projectRoot?: string;
  scope: ValidationScope;
  pipeline?: string;
  task?: string;
  trigger?: string;
  stage?: string;
  stageContent?: string;
  strict?: boolean;
  /** Where pipelines' memories are looked up. Default: the folders under `$STAGEFLOW_HOME`. */
  memories?: MemoryStorePort;
};

export type ValidationResult = {
  scope: ValidationScope;
  ok: boolean;
  summary: { errors: number; warnings: number };
  findings: ValidationFinding[];
};

export function relPath(cwd: string, absPath: string): string {
  return path.relative(cwd, absPath).replace(/\\/g, "/");
}

const STRICT_CATALOG_WARNINGS = new Set<string>([
  "catalog.manifest_missing",
  "catalog.empty_catalog",
]);

const SEVERITY_RANK: Record<ValidationSeverity, number> = {
  error: 0,
  warning: 1,
};

function sortFindings(findings: ValidationFinding[]): ValidationFinding[] {
  return [...findings].sort((a, b) => {
    const pathCmp = a.path.localeCompare(b.path);
    if (pathCmp !== 0) return pathCmp;
    const sevCmp = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity];
    if (sevCmp !== 0) return sevCmp;
    const codeCmp = a.code.localeCompare(b.code);
    if (codeCmp !== 0) return codeCmp;
    return a.message.localeCompare(b.message);
  });
}

export function effectiveSeverity(
  finding: ValidationFinding,
  strict: boolean,
): ValidationSeverity {
  if (
    strict &&
    finding.severity === "warning" &&
    (STRICT_CATALOG_WARNINGS.has(finding.code) || finding.category === "eval")
  ) {
    return "error";
  }
  return finding.severity;
}

function summarizeFindings(
  findings: ValidationFinding[],
  strict: boolean,
): { errors: number; warnings: number } {
  let errors = 0;
  let warnings = 0;
  for (const finding of findings) {
    const severity = effectiveSeverity(finding, strict);
    if (severity === "error") errors++;
    else warnings++;
  }
  return { errors, warnings };
}

export function buildValidationResult(
  scope: ValidationScope,
  findings: ValidationFinding[],
  strict: boolean,
): ValidationResult {
  const sorted = sortFindings(findings);
  const summary = summarizeFindings(sorted, strict);
  const ok = summary.errors === 0;
  return { scope, ok, summary, findings: sorted };
}

type FindingBase = {
  cwd: string;
  absPath: string;
  message: string;
  code: ValidationFindingCode | string;
  category: ValidationCategory;
  pipelineId?: string;
  stageId?: string;
  severity?: ValidationSeverity;
};

function baseFinding(fields: FindingBase, severity: ValidationSeverity): ValidationFinding {
  return {
    severity,
    code: fields.code,
    path: relPath(fields.cwd, fields.absPath),
    message: fields.message,
    category: fields.category,
    ...(fields.pipelineId !== undefined ? { pipelineId: fields.pipelineId } : {}),
    ...(fields.stageId !== undefined ? { stageId: fields.stageId } : {}),
  };
}

function findingPipelineError(
  cwd: string,
  absPath: string,
  message: string,
  code: ValidationFindingCode,
  pipelineId?: string,
  stageId?: string,
): ValidationFinding {
  return baseFinding(
    {
      cwd,
      absPath,
      message,
      code,
      category: "pipeline",
      pipelineId,
      stageId,
    },
    "error",
  );
}

function findingStageError(
  cwd: string,
  absPath: string,
  message: string,
  code: ValidationFindingCode,
  stageId?: string,
): ValidationFinding {
  return baseFinding(
    {
      cwd,
      absPath,
      message,
      code,
      category: "stage",
      stageId,
    },
    "error",
  );
}

function findingTaskError(
  cwd: string,
  absPath: string,
  message: string,
  code: ValidationFindingCode,
): ValidationFinding {
  return baseFinding(
    {
      cwd,
      absPath,
      message,
      code,
      category: "task",
    },
    "error",
  );
}

function findingTriggerError(
  cwd: string,
  absPath: string,
  message: string,
  code: ValidationFindingCode,
): ValidationFinding {
  return baseFinding(
    {
      cwd,
      absPath,
      message,
      code,
      category: "trigger",
    },
    "error",
  );
}

function findingCatalog(
  cwd: string,
  absPath: string,
  message: string,
  code: ValidationFindingCode,
  severity: ValidationSeverity,
): ValidationFinding {
  return baseFinding(
    {
      cwd,
      absPath,
      message,
      code,
      category: "catalog",
    },
    severity,
  );
}

function withIssueLocation(finding: ValidationFinding, issue: LoadIssue): ValidationFinding {
  if (issue.line === undefined && issue.column === undefined) return finding;
  return {
    ...finding,
    ...(issue.line !== undefined ? { line: issue.line } : {}),
    ...(issue.column !== undefined ? { column: issue.column } : {}),
  };
}

export function findingsFromLoadIssues(
  cwd: string,
  absPath: string,
  issues: LoadIssue[],
): ValidationFinding[] {
  return issues.flatMap((issue) => {
    if (issue.category === "pipeline") {
      if (issue.code === "pipeline.model_applies" || issue.code === "pipeline.route_all_gated") {
        return [
          withIssueLocation(
            baseFinding(
              {
                cwd,
                absPath,
                message: issue.message,
                code: issue.code,
                category: "pipeline",
                pipelineId: issue.pipelineId,
                stageId: issue.stageId,
              },
              "warning",
            ),
            issue,
          ),
        ];
      }
      return [
        withIssueLocation(
          findingPipelineError(
            cwd,
            absPath,
            issue.message,
            issue.code as ValidationFindingCode,
            issue.pipelineId,
            issue.stageId,
          ),
          issue,
        ),
      ];
    }
    if (issue.category === "stage") {
      return [
        withIssueLocation(
          findingStageError(
            cwd,
            absPath,
            issue.message,
            issue.code as ValidationFindingCode,
            issue.stageId,
          ),
          issue,
        ),
      ];
    }
    if (issue.category === "task") {
      return [
        withIssueLocation(
          findingTaskError(
            cwd,
            absPath,
            issue.message,
            issue.code as ValidationFindingCode,
          ),
          issue,
        ),
      ];
    }
    if (issue.category === "trigger") {
      return [
        withIssueLocation(
          findingTriggerError(
            cwd,
            absPath,
            issue.message,
            issue.code as ValidationFindingCode,
          ),
          issue,
        ),
      ];
    }
    if (issue.category === "eval") {
      return evalFindingsFromIssues(relPath(cwd, absPath), [issue]);
    }
    if (issue.category === "catalog") {
      const code = issue.code as ValidationFindingCode;
      const severity =
        code === "catalog.manifest_missing" ||
        code === "catalog.empty_catalog" ||
        code === "catalog.legacy_yaml"
          ? "warning"
          : "error";
      return [withIssueLocation(findingCatalog(cwd, absPath, issue.message, code, severity), issue)];
    }
    return [];
  });
}

export function findingStageIdFilenameMismatch(
  cwd: string,
  absPath: string,
  fileStem: string,
  declaredId: string,
): ValidationFinding {
  return baseFinding(
    {
      cwd,
      absPath,
      message: `Stage id "${declaredId}" does not match filename stem "${fileStem}"`,
      code: "stage.id_filename_mismatch",
      category: "stage",
      stageId: declaredId,
    },
    "error",
  );
}

/** Parent readdir case check — warn by default; error under --strict. */
export async function findingPathCaseMismatch(
  cwd: string,
  referencedPath: string,
): Promise<ValidationFinding | null> {
  const { readdir } = await import("node:fs/promises");
  const abs = path.isAbsolute(referencedPath)
    ? referencedPath
    : path.resolve(cwd, referencedPath);
  const parent = path.dirname(abs);
  const base = path.basename(abs);
  let entries: string[];
  try {
    entries = await readdir(parent);
  } catch {
    return null;
  }
  const exact = entries.includes(base);
  if (exact) return null;
  const match = entries.find((e) => e.toLowerCase() === base.toLowerCase());
  if (match === undefined) return null;
  return baseFinding(
    {
      cwd,
      absPath: abs,
      message: `Path casing differs on disk: referenced "${base}" but found "${match}"`,
      code: "catalog.path_case_mismatch",
      category: "catalog",
    },
    "warning",
  );
}

async function checkStageIdFilename(
  cwd: string,
  stagePath: string,
): Promise<ValidationFinding | null> {
  const fileStem = stageFilenameStem(stagePath);
  try {
    const raw = await readYamlObject(stagePath);
    if (typeof raw?.id === "string" && raw.id !== fileStem) {
      return findingStageIdFilenameMismatch(cwd, stagePath, fileStem, raw.id);
    }
  } catch {
    // loadStageOutcome will report read errors
  }
  return null;
}

async function validateStageFile(
  cwd: string,
  stagePath: string,
): Promise<ValidationFinding[]> {
  const findings: ValidationFinding[] = [];
  const mismatch = await checkStageIdFilename(cwd, stagePath);
  if (mismatch) findings.push(mismatch);

  const outcome = await loadStageOutcome(stagePath);
  if (!outcome.ok) {
    findings.push(...findingsFromLoadIssues(cwd, stagePath, outcome.issues));
    return findings;
  }

  const fileStem = stageFilenameStem(stagePath);
  if (!mismatch && fileStem !== outcome.value.id) {
    findings.push(
      findingStageIdFilenameMismatch(cwd, stagePath, fileStem, outcome.value.id),
    );
  }

  return findings;
}

function collectMcpAllowlistNames(loaded: LoadedPipeline): string[] {
  const names = new Set<string>();
  for (const stage of loaded.stages) {
    for (const name of stage.mcp ?? []) {
      names.add(name);
    }
  }
  return [...names];
}

async function findingsForStageChannels(
  cwd: string,
  pipelinePath: string,
  loaded: LoadedPipeline,
  projectRoot: string,
  providers: readonly AnyChannelProvider[] | undefined,
  owner?: OwnerScope,
): Promise<ValidationFinding[]> {
  const users = loaded.stages.filter((stage) => (stage.channels?.length ?? 0) > 0);
  if (users.length === 0) return [];
  let registry: ChannelRegistry;
  try {
    registry = await ChannelRegistry.open({ cwd: projectRoot, owner: owner ?? getRequestOwner(), providers });
  } catch (error) {
    const code = error instanceof ChannelError ? error.code : "CHANNEL_INVALID_INPUT";
    const field = error instanceof ChannelError && error.detail?.connectionId
      ? ` (connection "${error.detail.connectionId}"${error.detail.field ? `, field "${error.detail.field}"` : ""})`
      : "";
    return users.map((stage) =>
      findingStageError(
        cwd,
        pipelinePath,
        `connections.yaml could not be loaded: ${code}${field}`,
        "stage.channel_unavailable",
        stage.id,
      ),
    );
  }
  return users.flatMap((stage) =>
    validateStageChannels(registry, stage).map((issue) =>
      findingStageError(cwd, pipelinePath, issue.message, "stage.channel_unavailable", issue.stageId),
    ),
  );
}

const MEMORY_FINDING: Record<string, (id: string) => string> = {
  MEMORY_NOT_FOUND: (id) => `Memory "${id}" does not exist. Create it before attaching it.`,
  MEMORY_MISMATCH: (id) => `Memory "${id}" does not match the id in its file.`,
  MEMORY_UNREADABLE: (id) => `Memory "${id}" could not be read.`,
  MEMORY_INVALID_ID: (id) => `Memory "${id}" is not a valid id.`,
};

async function findingsForMemories(
  cwd: string,
  pipelinePath: string,
  loaded: LoadedPipeline,
  memories: MemoryStorePort | undefined,
  owner: OwnerScope = currentMemoryOwner(),
): Promise<ValidationFinding[]> {
  const ids = loaded.pipeline.memories;
  if (!ids?.length) return [];
  const store = memoryStoreOr(memories);
  const findings: ValidationFinding[] = [];
  for (const id of ids) {
    const inspected = await inspectMemory(store, owner, id);
    if (inspected.ok) continue;
    const message = (MEMORY_FINDING[inspected.code] ?? MEMORY_FINDING.MEMORY_UNREADABLE)(id);
    findings.push(findingPipelineError(cwd, pipelinePath, message, "pipeline.memory_unavailable", loaded.pipeline.id));
  }
  return findings;
}

async function findingsForStageSecrets(
  cwd: string,
  pipelinePath: string,
  loaded: LoadedPipeline,
): Promise<ValidationFinding[]> {
  const registry = await loadSecretRegistry(process.env);
  const findings: ValidationFinding[] = [];
  for (const stage of loaded.stages) {
    for (const decl of stage.secrets ?? []) {
      if (isForeverDeniedSecret(decl.name)) {
        findings.push(
          findingStageError(
            cwd,
            pipelinePath,
            `secret "${decl.name}" is permanently denied and cannot be granted`,
            "stage.denied_secret",
            stage.id,
          ),
        );
        continue;
      }
      if (!registry.has(decl.name)) {
        findings.push(
          findingStageError(
            cwd,
            pipelinePath,
            `unknown secret "${decl.name}" is not in the Host secret registry`,
            "stage.unknown_secret",
            stage.id,
          ),
        );
      }
    }
  }
  return findings;
}

const ABSOLUTE_PATH_IN_TEXT_RE =
  /(?:^|[\s"'`=:(])(\/(?:[^\s"'`;|&<>()]+))/g;

const TRAILING_PATH_PUNCT_RE = /[.,:;!?)\]]+$/;

export function collectAbsolutePathCandidates(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  ABSOLUTE_PATH_IN_TEXT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ABSOLUTE_PATH_IN_TEXT_RE.exec(text)) !== null) {
    const raw = match[1]?.replace(TRAILING_PATH_PUNCT_RE, "") ?? "";
    if (!raw || !path.isAbsolute(raw) || seen.has(raw)) continue;
    seen.add(raw);
    found.push(raw);
  }
  return found;
}

export function isPathUnderStageflowHome(candidate: string, home: string): boolean {
  if (!path.isAbsolute(candidate)) return false;
  const resolved = path.resolve(candidate);
  const homeResolved = path.resolve(home);
  return (
    resolved === homeResolved || resolved.startsWith(`${homeResolved}${path.sep}`)
  );
}

function stageSourcePath(loaded: LoadedPipeline, stageId: string): string {
  const source = loaded.stageSources?.[stageId];
  if (source?.kind === "file") return source.path;
  return loaded.pipelinePath;
}

function stageflowHomeAbsolutePathMessage(
  stageId: string,
  location: string,
  absolutePath: string,
): string {
  return (
    `Stage "${stageId}" ${location} contains absolute path under STAGEFLOW_HOME ` +
    `("${absolutePath}"). Use STAGEFLOW_CHECKOUT / STAGEFLOW_RUN_WORKSPACE ` +
    `(and related binding env vars) instead of durable-home paths`
  );
}

function findingsForStageflowHomeAbsolutePaths(
  cwd: string,
  loaded: LoadedPipeline,
): ValidationFinding[] {
  const home = globalStageflowHome();
  const findings: ValidationFinding[] = [];
  const seen = new Set<string>();

  const pushFinding = (
    stageId: string,
    absPath: string,
    location: string,
    absolutePath: string,
  ): void => {
    const key = `${stageId}\0${location}\0${absolutePath}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push(
      baseFinding(
        {
          cwd,
          absPath,
          message: stageflowHomeAbsolutePathMessage(stageId, location, absolutePath),
          code: "catalog.stageflow_home_absolute_path",
          category: "catalog",
          pipelineId: loaded.pipeline.id,
          stageId,
        },
        "error",
      ),
    );
  };

  const scanText = (
    stageId: string,
    absPath: string,
    location: string,
    text: string,
  ): void => {
    for (const candidate of collectAbsolutePathCandidates(text)) {
      if (isPathUnderStageflowHome(candidate, home)) {
        pushFinding(stageId, absPath, location, candidate);
      }
    }
  };

  for (const stage of loaded.stages) {
    const absPath = stageSourcePath(loaded, stage.id);
    scanText(stage.id, absPath, "system_prompt", stage.system_prompt);
  }

  for (const node of loaded.dag.nodes) {
    const checks = node.completion?.checks ?? [];
    for (const check of checks) {
      if (check.type !== "command") continue;
      const absPath = stageSourcePath(loaded, node.id);
      scanText(node.id, absPath, `verify command "${check.id}" run`, check.run);
      if (typeof check.cwd === "string") {
        scanText(node.id, absPath, `verify command "${check.id}" cwd`, check.cwd);
      }
    }
  }

  return findings;
}

async function findingsForStageMcpCatalog(
  cwd: string,
  loaded: LoadedPipeline,
): Promise<ValidationFinding[]> {
  const allowlist = collectMcpAllowlistNames(loaded);
  const ctx = await resolveCatalogContext(cwd);
  const projectRoot = ctx.projectRoot;
  const catalogAbsPath = projectRoot
    ? mcpCatalogPath(projectRoot)
    : path.resolve(cwd, MCP_CATALOG_FILENAME);

  if (!projectRoot) {
    if (allowlist.length === 0) return [];
    return [
      findingCatalog(
        cwd,
        catalogAbsPath,
        `MCP catalog "${MCP_CATALOG_FILENAME}" is missing`,
        "catalog.invalid_mcp",
        "error",
      ),
    ];
  }

  let catalog;
  try {
    catalog = await loadMcpCatalog(projectRoot, { scope: { kind: "validate" } });
  } catch (err) {
    if (!(err instanceof StageMcpError)) throw err;
    if (err.code === "missing_catalog" && allowlist.length === 0) return [];
    return [
      findingCatalog(cwd, catalogAbsPath, err.message, "catalog.invalid_mcp", "error"),
    ];
  }

  try {
    assertMcpAllowlistKnown(catalog.servers, allowlist);
  } catch (err) {
    if (err instanceof StageMcpError) {
      return [
        findingCatalog(cwd, catalogAbsPath, err.message, "catalog.invalid_mcp", "error"),
      ];
    }
    throw err;
  }

  const findings: ValidationFinding[] = [];
  if (!isCapabilityEnabled("local_tool_servers")) {
    for (const stage of loaded.stages) {
      const local = (stage.mcp ?? []).filter((name) => isLocalToolServerEntry(catalog.servers[name]));
      const uses = (stage.mcp ?? []).flatMap((name) => {
        const use = local.includes(name) ? undefined : localToolServerUse(catalog.servers[name]);
        return use === undefined ? [] : [`MCP server "${name}" ${use}`];
      });
      if (local.length > 0) uses.unshift(`stdio MCP server ${local.map((n) => `"${n}"`).join(", ")}`);
      if (uses.length === 0) continue;
      findings.push(
        findingStageError(
          cwd,
          loaded.pipelinePath,
          `${capabilityUnavailableMessage("local_tool_servers", stage.id)} (${uses.join("; ")})`,
          CAPABILITY_UNAVAILABLE_FINDING,
          stage.id,
        ),
      );
    }
  }
  const serversForPath: Record<string, { command?: string }> = {};
  for (const name of allowlist) {
    const entry = catalog.servers[name] as { command?: string } | undefined;
    if (entry) serversForPath[name] = entry;
  }
  for (const missing of findMissingMcpCommands(serversForPath, process.env)) {
    findings.push(
      findingCatalog(
        cwd,
        catalogAbsPath,
        `MCP server "${missing.serverName}" command "${missing.command}" was not found on PATH`,
        "catalog.mcp_command_missing",
        "error",
      ),
    );
  }
  return findings;
}

async function findingsForHostCapabilities(
  cwd: string,
  pipelinePath: string,
  loaded: LoadedPipeline,
  projectRoot: string,
): Promise<ValidationFinding[]> {
  if (isCapabilityEnabled("agent_backend:claude") && isCapabilityEnabled("model_provider:cursor") && !isCapabilityDisabledByHost("browser_sessions") && !isCapabilityDisabledByHost("channel_connections")) return [];
  const manifest = await loadStageflowManifestOutcome(projectRoot).catch(() => undefined);
  const global = manifest?.ok === true ? asAgentBackendId(manifest.value.manifest.agent) : undefined;
  const findings: ValidationFinding[] = [];
  for (const stage of loaded.stages) {
    const backend = resolveStageBackend({
      global,
      pipeline: asAgentBackendId(loaded.pipeline.agent),
      stage: asAgentBackendId(stage.agent),
    });
    const capability = unavailableStageCapability({ model: stage.model, backend, browser: stage.browser, channels: stage.channels });
    if (capability === undefined) continue;
    findings.push(
      findingStageError(
        cwd,
        pipelinePath,
        capabilityUnavailableMessage(capability, stage.id),
        CAPABILITY_UNAVAILABLE_FINDING,
        stage.id,
      ),
    );
  }
  return findings;
}

type PipelineValidationCoreResult =
  | { ok: true; loaded: LoadedPipeline; findings: ValidationFinding[] }
  | { ok: false; findings: ValidationFinding[] };

async function runPipelineValidation(
  nameOrPath: string | InlinePipelineDefinition,
  options: {
    cwd: string;
    projectRoot?: string;
    validateStages: boolean;
    channelProviders?: readonly AnyChannelProvider[];
    owner?: OwnerScope;
    memories?: MemoryStorePort;
  },
): Promise<PipelineValidationCoreResult> {
  const { cwd, validateStages } = options;
  const projectRoot = options.projectRoot ?? cwd;

  let pipelinePath: string;
  let outcome: Awaited<ReturnType<typeof loadPipelineOutcome>>;
  if (typeof nameOrPath === "string") {
    try {
      pipelinePath = await resolvePipelinePath(nameOrPath, cwd);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        findings: findingsFromLoadIssues(cwd, path.resolve(cwd, nameOrPath), [
          {
            code: "pipeline.load_error",
            message,
            category: "pipeline",
          },
        ]),
      };
    }
    outcome = await loadPipelineOutcome(pipelinePath, { cwd, projectRoot });
  } else {
    pipelinePath = path.resolve(cwd, INLINE_PIPELINE_PATH);
    outcome = await loadPipelineFromObjectOutcome(nameOrPath, { cwd, projectRoot });
  }
  const findings: ValidationFinding[] = [];

  if (!outcome.ok) {
    findings.push(...findingsFromLoadIssues(cwd, pipelinePath, outcome.issues));
    return { ok: false, findings };
  }

  if (outcome.issues) {
    findings.push(...findingsFromLoadIssues(cwd, pipelinePath, outcome.issues));
  }

  // MCP servers are listed per owner, so both reads answer for the owner being validated.
  const asOwner = <T>(read: () => Promise<T>): Promise<T> => (options.owner ? runWithOwner(options.owner, read) : read());
  findings.push(...(await asOwner(() => findingsForStageMcpCatalog(cwd, outcome.value))));
  findings.push(...(await asOwner(() => findingsForHostCapabilities(cwd, pipelinePath, outcome.value, projectRoot))));
  findings.push(...(await findingsForStageSecrets(cwd, pipelinePath, outcome.value)));
  findings.push(
    ...(await findingsForStageChannels(cwd, pipelinePath, outcome.value, projectRoot, options.channelProviders, options.owner)),
  );
  findings.push(...(await findingsForMemories(cwd, pipelinePath, outcome.value, options.memories, options.owner)));
  findings.push(...findingsForStageflowHomeAbsolutePaths(cwd, outcome.value));
  findings.push(...findingsForModelPlaceholders(cwd, pipelinePath, outcome.value));

  if (validateStages && outcome.value.stageSources) {
    for (const source of Object.values(outcome.value.stageSources)) {
      if (source.kind === "file") {
        const extra = await validateStageFile(cwd, source.path);
        findings.push(
          ...extra.filter((finding) => finding.code !== "stage.unresolved_schema_ref"),
        );
      }
    }
  }

  if (findings.some((finding) => finding.severity === "error")) {
    return { ok: false, findings };
  }

  return { ok: true, loaded: outcome.value, findings };
}

export type ValidatePipelineOptions = {
  cwd?: string;
  projectRoot?: string;
  validateStages?: boolean;
  strict?: boolean;
  channelProviders?: readonly AnyChannelProvider[];
  /** Whose connection secrets validation reads. Defaults to the request owner. */
  owner?: OwnerScope;
  /** Where the pipeline's memories are looked up. Default: the folders under `$STAGEFLOW_HOME`. */
  memories?: MemoryStorePort;
};

export async function validatePipeline(
  nameOrPath: string,
  options: ValidatePipelineOptions = {},
): Promise<ValidationResult> {
  const cwd = options.cwd ?? process.cwd();
  const projectRoot = options.projectRoot ?? cwd;
  const validateStages = options.validateStages ?? true;
  const strict = options.strict ?? false;
  const core = await runPipelineValidation(nameOrPath, {
    cwd,
    projectRoot,
    validateStages,
    channelProviders: options.channelProviders,
    owner: options.owner,
    memories: options.memories,
  });
  return buildValidationResult("pipeline", core.findings, strict);
}

export type LoadPipelineValidatedResult =
  | { ok: true; loaded: LoadedPipeline; findings: ValidationFinding[] }
  | { ok: false; findings: ValidationFinding[] };

export async function loadPipelineValidated(
  nameOrPath: string | InlinePipelineDefinition,
  options: {
    cwd?: string;
    projectRoot?: string;
    validateStages?: boolean;
    channelProviders?: readonly AnyChannelProvider[];
    owner?: OwnerScope;
    memories?: MemoryStorePort;
  } = {},
): Promise<LoadPipelineValidatedResult> {
  const cwd = options.cwd ?? process.cwd();
  const projectRoot = options.projectRoot ?? cwd;
  const validateStages = options.validateStages ?? true;
  const core = await runPipelineValidation(nameOrPath, {
    cwd,
    projectRoot,
    validateStages,
    channelProviders: options.channelProviders,
    owner: options.owner,
    memories: options.memories,
  });
  if (core.ok) {
    return { ok: true, loaded: core.loaded, findings: core.findings };
  }
  return { ok: false, findings: core.findings };
}

function findingCatalogDuplicatePipelineId(
  cwd: string,
  absPath: string,
  pipelineId: string,
  conflictingPaths: string[],
): ValidationFinding {
  const relConflicts = conflictingPaths.map((p) => relPath(cwd, p));
  return baseFinding(
    {
      cwd,
      absPath,
      message: `Duplicate pipeline id "${pipelineId}" declared in: ${relConflicts.join(", ")}`,
      code: "catalog.duplicate_pipeline_id",
      category: "catalog",
      pipelineId,
    },
    "error",
  );
}

function findingManifestMissing(cwd: string, projectRoot: string): ValidationFinding {
  return findingCatalog(
    cwd,
    manifestPathForProject(projectRoot),
    "No stageflow.yaml manifest found at project root",
    "catalog.manifest_missing",
    "warning",
  );
}

function findingEmptyCatalog(
  cwd: string,
  manifestPath: string,
  kind: "pipelines" | "tasks",
): ValidationFinding {
  return findingCatalog(
    cwd,
    manifestPath,
    `Manifest catalog.${kind} is empty`,
    "catalog.empty_catalog",
    "warning",
  );
}

export async function collectPipelineIdsFromPaths(
  pipelinePaths: string[],
): Promise<Map<string, string[]>> {
  const idToPaths = new Map<string, string[]>();

  for (const filePath of pipelinePaths) {
    try {
      const raw = await readYamlObject(filePath);
      if (typeof raw?.id !== "string") continue;
      const existing = idToPaths.get(raw.id) ?? [];
      existing.push(filePath);
      idToPaths.set(raw.id, existing);
    } catch {
      // unreadable files handled in pipeline validation loop
    }
  }

  return idToPaths;
}

export async function collectTaskIdsFromPaths(taskPaths: string[]): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const filePath of taskPaths) {
    try {
      const raw = await readYamlObject(filePath);
      if (typeof raw?.id === "string") ids.add(raw.id);
    } catch {
      // unreadable files handled by task validation loop
    }
  }
  return ids;
}

function findingsForDuplicatePipelineIds(
  cwd: string,
  idToPaths: Map<string, string[]>,
): ValidationFinding[] {
  const findings: ValidationFinding[] = [];
  for (const [pipelineId, paths] of idToPaths) {
    if (paths.length <= 1) continue;
    for (const filePath of paths) {
      findings.push(
        findingCatalogDuplicatePipelineId(cwd, filePath, pipelineId, paths),
      );
    }
  }
  return findings;
}

async function validateManifestAll(
  invocationCwd: string,
  memories?: MemoryStorePort,
): Promise<ValidationFinding[]> {
  const ctx = await resolveCatalogContext(invocationCwd);
  const findings: ValidationFinding[] = [];

  if (ctx.manifestStatus === "not_git" || ctx.manifestStatus === "missing") {
    if (ctx.projectRoot) {
      findings.push(findingManifestMissing(invocationCwd, ctx.projectRoot));
    } else {
      findings.push(
        findingCatalog(
          invocationCwd,
          path.resolve(invocationCwd),
          "Not inside a git repository; no catalog manifest",
          "catalog.manifest_missing",
          "warning",
        ),
      );
    }
    return findings;
  }

  if (ctx.manifestStatus === "invalid") {
    const manifestPath = ctx.projectRoot
      ? manifestPathForProject(ctx.projectRoot)
      : path.resolve(invocationCwd, "stageflow.yaml");
    findings.push(...findingsFromLoadIssues(invocationCwd, manifestPath, ctx.issues));
    return findings;
  }

  const { projectRoot, manifest } = ctx;
  if (!projectRoot || !manifest) {
    return findings;
  }

  if (manifest.manifest.catalog.pipelines.length === 0) {
    findings.push(findingEmptyCatalog(invocationCwd, manifest.path, "pipelines"));
  }
  if (manifest.manifest.catalog.tasks.length === 0) {
    findings.push(findingEmptyCatalog(invocationCwd, manifest.path, "tasks"));
  }

  const scanPaths = await getCatalogScanPaths(ctx);
  if (!scanPaths) {
    return findings;
  }
  const { pipelinePaths, taskPaths, triggerPaths } = scanPaths;

  for (const pipelinePath of pipelinePaths) {
    const core = await runPipelineValidation(pipelinePath, {
      cwd: projectRoot,
      validateStages: true,
      memories,
    });
    if (!core.ok) {
      findings.push(...core.findings);
    }
  }

  for (const taskPath of taskPaths) {
    const outcome = await loadTaskOutcome(taskPath);
    if (!outcome.ok) {
      findings.push(...findingsFromLoadIssues(projectRoot, taskPath, outcome.issues));
    }
  }

  const idToPaths = await collectPipelineIdsFromPaths(pipelinePaths);
  findings.push(...findingsForDuplicatePipelineIds(projectRoot, idToPaths));

  if (triggerPaths.length > 0) {
    const pipelineIds = new Set(idToPaths.keys());
    const taskIds = await collectTaskIdsFromPaths(taskPaths);
    for (const triggerPath of triggerPaths) {
      const outcome = await loadTriggerOutcome(triggerPath);
      if (!outcome.ok) {
        findings.push(...findingsFromLoadIssues(projectRoot, triggerPath, outcome.issues));
        continue;
      }
      findings.push(
        ...findingsForTriggerRefs(projectRoot, triggerPath, outcome.value, {
          pipelineIds,
          taskIds,
        }),
      );
    }
  }

  for (const entry of await loadEvalCatalog(manifest, {
    catalog: new ModelCatalog({ cwd: projectRoot, owner: getRequestOwner() }),
  })) {
    findings.push(...entry.findings);
  }

  return findings;
}

export type TriggerCatalogRefs = {
  pipelineIds: ReadonlySet<string>;
  taskIds: ReadonlySet<string>;
};

/** Confirms a trigger's `pipeline`/`task` refs resolve against known catalog ids. */
export function findingsForTriggerRefs(
  cwd: string,
  absPath: string,
  trigger: TriggerFile,
  refs: TriggerCatalogRefs,
): ValidationFinding[] {
  const findings: ValidationFinding[] = [];
  if (!refs.pipelineIds.has(trigger.pipeline)) {
    findings.push(
      findingTriggerError(
        cwd,
        absPath,
        `Trigger "${trigger.id}" references unknown pipeline "${trigger.pipeline}"`,
        "trigger.unknown_pipeline",
      ),
    );
  }
  if (trigger.task !== undefined && !refs.taskIds.has(trigger.task)) {
    findings.push(
      findingTriggerError(
        cwd,
        absPath,
        `Trigger "${trigger.id}" references unknown task "${trigger.task}"`,
        "trigger.unknown_task",
      ),
    );
  }
  const source = trigger.event?.source;
  if (typeof source === "string" && source.startsWith("github.")) {
    const action = trigger.event?.match?.action;
    if (action === undefined) {
      findings.push(
        findingTriggerError(
          cwd,
          absPath,
          `Trigger "${trigger.id}" requires event.match.action for github.* sources`,
          "trigger.github_action_required",
        ),
      );
    } else if (!isGithubTriggerAction(action)) {
      findings.push(
        findingTriggerError(
          cwd,
          absPath,
          githubMatchActionError(source, trigger.event?.match) ??
            `Trigger "${trigger.id}" has an invalid event.match.action`,
          "trigger.invalid_github_action",
        ),
      );
    }
  }
  if (typeof source === "string" && triggerSourceTakesSecret(source)) {
    const refError = secretRefError(trigger.event?.config?.secretRef);
    if (refError !== null) {
      findings.push(
        findingTriggerError(cwd, absPath, `Trigger "${trigger.id}": ${refError}`, "trigger.invalid_secret_ref"),
      );
    }
  }
  return findings;
}

async function validateSingleTask(
  invocationCwd: string,
  taskArg: string,
): Promise<ValidationFinding[]> {
  const ctx = await resolveCatalogContext(invocationCwd);
  const relCwd = ctx.projectRoot ?? invocationCwd;
  const taskPath = path.resolve(invocationCwd, taskArg);
  const outcome = await loadTaskOutcome(taskPath);
  if (!outcome.ok) {
    return findingsFromLoadIssues(relCwd, taskPath, outcome.issues);
  }
  return [];
}

async function validateSingleStage(
  invocationCwd: string,
  stageArg: string,
  stageContent?: string,
): Promise<ValidationFinding[]> {
  const ctx = await resolveCatalogContext(invocationCwd);
  const relCwd = ctx.projectRoot ?? invocationCwd;
  const stagePath = path.resolve(invocationCwd, stageArg);
  if (stageContent === undefined) {
    return validateStageFile(relCwd, stagePath);
  }
  const tmpDir = await mkdtemp(path.join(tmpdir(), "sf-stage-validate-"));
  const tmpPath = path.join(tmpDir, path.basename(stagePath));
  try {
    await writeFile(tmpPath, stageContent, "utf8");
    const findings = await validateStageFile(relCwd, tmpPath);
    const displayPath = relPath(relCwd, stagePath);
    const tmpRel = relPath(relCwd, tmpPath);
    return findings.map((finding) =>
      finding.path === tmpRel ||
      finding.path === tmpPath ||
      finding.path.includes(tmpDir)
        ? { ...finding, path: displayPath }
        : finding,
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

async function validateSingleTrigger(
  invocationCwd: string,
  triggerArg: string,
): Promise<ValidationFinding[]> {
  const ctx = await resolveCatalogContext(invocationCwd);
  const relCwd = ctx.projectRoot ?? invocationCwd;
  const triggerPath = path.resolve(invocationCwd, triggerArg);
  const outcome = await loadTriggerOutcome(triggerPath);
  if (!outcome.ok) {
    return findingsFromLoadIssues(relCwd, triggerPath, outcome.issues);
  }

  const scanPaths = await getCatalogScanPaths(ctx);
  const pipelineIds = scanPaths
    ? new Set((await collectPipelineIdsFromPaths(scanPaths.pipelinePaths)).keys())
    : new Set<string>();
  const taskIds = scanPaths
    ? await collectTaskIdsFromPaths(scanPaths.taskPaths)
    : new Set<string>();

  return findingsForTriggerRefs(relCwd, triggerPath, outcome.value, {
    pipelineIds,
    taskIds,
  });
}

export async function validateCatalog(
  options: ValidateCatalogOptions,
): Promise<ValidationResult> {
  const cwd = options.cwd ?? process.cwd();
  const strict = options.strict ?? false;

  if (options.scope === "pipeline" && !options.pipeline) {
    throw new Error("validateCatalog: pipeline is required when scope is \"pipeline\"");
  }
  if (options.scope === "task" && !options.task) {
    throw new Error("validateCatalog: task is required when scope is \"task\"");
  }
  if (options.scope === "trigger" && !options.trigger) {
    throw new Error("validateCatalog: trigger is required when scope is \"trigger\"");
  }
  if (options.scope === "stage" && !options.stage) {
    throw new Error("validateCatalog: stage is required when scope is \"stage\"");
  }

  const allFindings: ValidationFinding[] = [];

  if (options.scope === "pipeline") {
    return validatePipeline(options.pipeline!, {
      cwd,
      projectRoot: options.projectRoot ?? cwd,
      validateStages: true,
      strict,
      memories: options.memories,
    });
  } else if (options.scope === "task") {
    allFindings.push(...(await validateSingleTask(cwd, options.task!)));
  } else if (options.scope === "trigger") {
    allFindings.push(...(await validateSingleTrigger(cwd, options.trigger!)));
  } else if (options.scope === "stage") {
    allFindings.push(
      ...(await validateSingleStage(cwd, options.stage!, options.stageContent)),
    );
  } else {
    allFindings.push(...(await validateManifestAll(cwd, options.memories)));
  }

  return buildValidationResult(options.scope, allFindings, strict);
}

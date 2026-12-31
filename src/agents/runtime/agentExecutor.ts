import path from "node:path";
import { isConfinedOwner } from "../../owner/context.js";
import { ensureOwnerShellHome } from "../../runtime/stageCacheEnv.js";
import { MEMORY_STORE_BASH_DENIED, memoryStorePathInCommand } from "../../memory/bashDeny.js";
import { PACKAGE_VERSION } from "../../package-meta.js";
import type { OwnerScope } from "../../owner/ownerScope.js";
import { buildStageEnvironment, type ResolvedStageGrants } from "../../runtime/stageEnvironment.js";
import { SF_STAGE_WORKER } from "../../runtime/stageWorkerProtocol.js";
import { createLocalToolExecutor, type LocalToolExecutor } from "../../toolExecutor/local.js";
import type { ToolExecutor } from "../../toolExecutor/types.js";
import { isWritePathForbidden } from "../policy.js";

export const AGENT_STATE_WRITE_DENIED = "Agent definitions and Stageflow state cannot be written by an agent.";

/**
 * The environment an agent's `bash` gets: the stage environment rules (`buildStageEnvironment`: exact-name
 * allowlist, `STAGEFLOW_STAGE_ENV_ALLOW` for the Host owner, never a provider key or a control token) plus the agent's granted secrets,
 * never the Host's whole environment. HOME stays the Host's for the Host owner, because the agent works in the project, not in an
 * attempt folder. The stage-worker marker is left out.
 */
export function buildAgentToolEnv(hostEnv: NodeJS.ProcessEnv, grants?: ResolvedStageGrants, owner?: OwnerScope): Record<string, string> {
  const { env } = buildStageEnvironment({
    hostEnv,
    ...(owner !== undefined ? { owner } : {}),
    ...(grants !== undefined ? { grants } : {}),
    ...(hostEnv.HOME !== undefined && hostEnv.HOME !== "" ? { attemptHome: hostEnv.HOME } : {}),
    packageVersion: PACKAGE_VERSION,
  });
  delete env[SF_STAGE_WORKER];
  return env;
}

function denied(message: string): Promise<never> {
  return Promise.reject(Object.assign(new Error(message), { code: "denied" as const }));
}

/**
 * The rules an agent's built-in tools obey before anything runs, whatever approved the call: no write to agent
 * definitions or to Stageflow state outside the project, and (for an agent with memories) no shell command that
 * names the memory store. The agent tool gate checks the same before it asks; these hold even where it is not asked.
 */
export function withAgentToolRules<T extends ToolExecutor>(
  executor: T,
  rules: { projectRoot: string; stageflowHome: string; memoryHome?: string },
): T {
  const resolve = (target: string) => (path.isAbsolute(target) ? target : path.resolve(executor.workspace.root, target));
  const writeDenied = (target: string) => isWritePathForbidden(rules.projectRoot, rules.stageflowHome, resolve(target));
  return {
    ...executor,
    exec: (input) =>
      rules.memoryHome !== undefined && memoryStorePathInCommand(input.command, rules.memoryHome)
        ? denied(MEMORY_STORE_BASH_DENIED)
        : executor.exec(input),
    writeFile: (target, content) => (writeDenied(target) ? denied(AGENT_STATE_WRITE_DENIED) : executor.writeFile(target, content)),
    mkdir: (target) => (writeDenied(target) ? denied(AGENT_STATE_WRITE_DENIED) : executor.mkdir(target)),
  };
}

export type AgentToolExecutor = {
  executor: ToolExecutor;
  env: Record<string, string>;
  /** Kills every process group the agent's tools started. */
  kill(): void;
};

/** A local executor rooted at the project, with the agent's rules and curated environment. */
/** The Host's HOME holds its credential files (git, npm, gh), so another owner's agent gets a folder of its own. */
function agentHostEnv(options: { owner: OwnerScope; stageflowHome: string; hostEnv?: NodeJS.ProcessEnv }): NodeJS.ProcessEnv {
  const hostEnv = options.hostEnv ?? process.env;
  if (!isConfinedOwner(options.owner)) return hostEnv;
  return { ...hostEnv, HOME: ensureOwnerShellHome(options.stageflowHome, options.owner) };
}

export function createAgentToolExecutor(options: {
  owner: OwnerScope;
  sessionId: string;
  projectRoot: string;
  stageflowHome: string;
  memoryHome?: string;
  hostEnv?: NodeJS.ProcessEnv;
  grants?: ResolvedStageGrants;
}): AgentToolExecutor {
  const local: LocalToolExecutor = createLocalToolExecutor({
    workspace: { owner: options.owner, id: `agent:${options.sessionId}`, root: options.projectRoot },
  });
  return {
    executor: withAgentToolRules(local, {
      projectRoot: options.projectRoot,
      stageflowHome: options.stageflowHome,
      ...(options.memoryHome !== undefined ? { memoryHome: options.memoryHome } : {}),
    }),
    env: buildAgentToolEnv(agentHostEnv(options), options.grants, options.owner),
    kill: () => local.killProcessGroups(),
  };
}

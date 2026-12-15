import path from "node:path";
import { Effect } from "effect";
import { AgentService } from "../agents/service.js";
import { SqliteAgentStore } from "../runstore/sqlite/agentStore.js";
import { runEffect } from "../effect/runEffect.js";
import { LOCAL_OWNER, type OwnerScope } from "../owner/ownerScope.js";
import { globalStageflowHome } from "../project/globalHome.js";
import { createRunStore, sqliteConnectionFromStore } from "../runstore/createStore.js";
import type { RunStore } from "../runstore/port.js";
import { publishChannel, type PublishTargetInput } from "../runtime/publishChannel.js";

export const PUBLISH_USAGE = `Usage:
  sf publish <pipeline-file|agent-id> --channel <name> [--revision <hash|n>] [--json]

Points a channel at a stored revision. Triggers, email rules and agent entry points that name the
channel run that revision until it is published again.

  <pipeline-file>  a *.pipeline.yaml path inside the project
  <agent-id>       a project agent id
  --channel        channel name: lowercase letters, digits, ".", "_" or "-". "latest" is reserved.
  --revision       a pipeline revision hash, or an agent revision number. Without it, the pipeline's
                   current files are compiled and stored, or the agent's current revision is used.

Exit codes: 0 published, 1 refused (invalid input, unknown revision, invalid pipeline).`;

export type PublishCommandIo = {
  log: (line: string) => void;
  error: (line: string) => void;
};

const defaultIo: PublishCommandIo = {
  log: (line) => console.log(line),
  error: (line) => console.error(line),
};

type Parsed = { help: boolean; json: boolean; target?: string; channel?: string; revision?: string };

function parseArgs(args: string[]): Parsed {
  const parsed: Parsed = { help: false, json: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h") parsed.help = true;
    else if (arg === "--json") parsed.json = true;
    else if (arg === "--channel" || arg === "--revision") {
      const value = args[++index];
      if (value === undefined || value.length === 0) throw new Error(`Missing value for ${arg}`);
      if (arg === "--channel") parsed.channel = value;
      else parsed.revision = value;
    } else if (arg.startsWith("-")) throw new Error(`Unknown flag: ${arg}`);
    else if (parsed.target === undefined) parsed.target = arg;
    else throw new Error(`Unexpected argument: ${arg}`);
  }
  return parsed;
}

/** A pipeline file ends in .pipeline.yaml or .pipeline.yml, or is a path; anything else is an agent id. */
function isPipelineFile(target: string): boolean {
  return /\.pipeline\.ya?ml$/.test(target) || target.includes("/") || target.includes(path.sep);
}

export async function runPublishCommand(
  args: string[],
  options: {
    cwd: string;
    projectRoot: string;
    io?: Partial<PublishCommandIo>;
    store?: RunStore;
    owner?: OwnerScope;
  },
): Promise<number> {
  const out: PublishCommandIo = { ...defaultIo, ...options.io };
  let parsed: Parsed;
  try {
    parsed = parseArgs(args);
  } catch (error) {
    out.error(error instanceof Error ? error.message : String(error));
    out.error(PUBLISH_USAGE);
    return 1;
  }
  if (parsed.help) {
    out.error(PUBLISH_USAGE);
    return 0;
  }
  if (parsed.target === undefined || parsed.channel === undefined) {
    out.error("sf publish needs a pipeline file or agent id, and --channel");
    out.error(PUBLISH_USAGE);
    return 1;
  }

  // The agent store keys a project by this path as given, the way the Host does.
  const projectRoot = path.resolve(options.projectRoot);
  const target: PublishTargetInput = isPipelineFile(parsed.target)
    ? { kind: "pipeline", projectRoot, pipelineFile: path.resolve(options.cwd, parsed.target) }
    : { kind: "agent", projectRoot, agentId: parsed.target };

  const store = options.store ?? createRunStore({ rootDir: globalStageflowHome() });
  const connection = sqliteConnectionFromStore(store);
  const agentStore = connection ? new SqliteAgentStore(connection) : undefined;
  // Reads the agent's file into the store first, as the Host would, so its current revision is the file on disk.
  const agentService = agentStore ? new AgentService({ store: agentStore, owner: LOCAL_OWNER }) : undefined;
  const result = await runEffect(
    Effect.tryPromise({
      try: () =>
        publishChannel(
          {
            store,
            ...(agentStore ? { agents: agentStore } : {}),
            ...(agentService
              ? { syncAgent: async (root: string, agentId: string) => { await agentService.get(root, agentId); } }
              : {}),
          },
          {
            owner: options.owner ?? LOCAL_OWNER,
            target,
            channel: parsed.channel!,
            ...(parsed.revision !== undefined ? { revision: parsed.revision } : {}),
          },
        ),
      catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    }),
  );

  if (!result.ok) {
    if (parsed.json) out.log(JSON.stringify({ ok: false, code: result.code, error: result.message }, null, 2));
    else out.error(`${result.code}: ${result.message}`);
    return 1;
  }
  if (parsed.json) {
    out.log(
      JSON.stringify(
        {
          ok: true,
          target: result.target,
          channel: result.channel,
          revision: result.revision,
          compiled: result.compiled,
          updated_at: result.updated_at,
        },
        null,
        2,
      ),
    );
  } else {
    const what = result.target.kind === "pipeline" ? result.target.entry : `agent ${result.target.agentId}`;
    out.log(`Published ${what} revision ${String(result.revision)} to channel ${result.channel}`);
  }
  return 0;
}

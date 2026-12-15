import { statfs } from "node:fs";
import { promisify } from "node:util";
import { Effect } from "effect";
import { runEffect } from "../effect/runEffect.js";
import type { AgentAuthorChat } from "../agents/authorChat.js";
import type { AgentHostContext } from "../agents/hostContext.js";
import type { GuideChat } from "../guide/chat.js";
import { projectWaitingGatesAllOwners } from "../runread/waitingGates.js";
import type { RunStore } from "../runstore/port.js";
import type { RunManager } from "../runtime/runManager.js";
import type { EvalRunManager } from "../evals/manager.js";
import { migratedDatabaseBytes } from "./migratedDatabaseBytes.js";
import { countScheduledTriggersDueWithin } from "./preflightTriggers.js";
import type { UpdatePreflightReaders, UpdatePreflightSignals } from "./preflight.js";
import { installPathsFor, readPosixProcessList } from "./processList.js";
import type { InstallDescriptor } from "./types.js";
import { UPDATE_PREFLIGHT_TRIGGER_WINDOW_MS } from "./constants.js";
import type { OwnerScope } from "../owner/ownerScope.js";

const statfsAsync = promisify(statfs);

async function readFreeBytes(homeDir: string): Promise<number> {
  try {
    const stats = await runEffect(
      Effect.tryPromise({
        try: () => statfsAsync(homeDir),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      }),
    );
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return 0;
  }
}

export type LivePreflightHost = {
  homeDir: string;
  /** The Host's owner: the trigger sources record their triggers under it. */
  owner: OwnerScope;
  cwd: string;
  store: RunStore;
  manager: RunManager;
  evalRunManager?: EvalRunManager;
  agentHost?: () => AgentHostContext | undefined;
  agentAuthorChat?: AgentAuthorChat;
  guideChat?: GuideChat;
  probe: () => InstallDescriptor;
  updateInProgress?: () => boolean;
  now?: () => Date;
};

export function createLivePreflightReaders(host: LivePreflightHost): UpdatePreflightReaders {
  const descriptor = host.probe();
  return {
    readFreeBytes: (homeDir) => readFreeBytes(homeDir),
    readDatabaseBytes: (homeDir) => migratedDatabaseBytes(homeDir),
    readProcessList: () => readPosixProcessList(),
    hostPid: process.pid,
    installPaths: installPathsFor(descriptor),
  };
}

export function createLivePreflightSignals(host: LivePreflightHost): UpdatePreflightSignals {
  const now = host.now ?? (() => new Date());
  return {
    activeStageCount: () => host.manager.getHealth().activeStageProcesses,
    activeStages: () => host.manager.getActiveStageProcessList(),
    evalRunsBusy: () => host.evalRunManager?.isBusy() ?? false,
    agentTurnsInFlight: () => host.agentHost?.()?.chat.activeTurnCount() ?? 0,
    authorTurnsInFlight: () =>
      (host.agentAuthorChat?.turnsInFlight() ?? 0) + (host.guideChat?.turnsInFlight() ?? 0),
    updateInProgress: () => host.updateInProgress?.() ?? false,
    hitlGatesWaitingCount: async () => {
      const gates = await projectWaitingGatesAllOwners(host.store);
      return gates.length;
    },
    triggersDueSoonCount: async () =>
      countScheduledTriggersDueWithin(
        host.store,
        host.owner,
        host.cwd,
        now(),
        UPDATE_PREFLIGHT_TRIGGER_WINDOW_MS,
      ),
    inboundChannelsOrPublicChat: async () => {
      const service = host.agentHost?.()?.service;
      if (!service) return false;
      try {
        const agents = await service.list(host.cwd);
        return agents.some(
          (agent) =>
            agent.enabled && (agent.webChatUrl !== null || agent.channelConnection !== null),
        );
      } catch {
        return false;
      }
    },
  };
}
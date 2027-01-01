import type { ResolvedMcpServers } from "./resolveStageMcpServers.js";

export type FrozenHostLoginServer = {
  readonly name: string;
  readonly url: string;
  /** The entry's own headers, filled. Sent to the server's origin only; memory only. */
  readonly headers?: Readonly<Record<string, string>>;
  /** The entry's own `oauth` block, filled: a refresh needs a pre-registered client's id and secret. Memory only. */
  readonly oauth?: Readonly<Record<string, unknown>>;
};

const EMPTY: readonly FrozenHostLoginServer[] = Object.freeze([]);

type FrozenAttempt = {
  readonly hostLogin: readonly FrozenHostLoginServer[];
  /** Names the Claude backend refuses. See `HostLoginPartition.claudeRefused`. */
  readonly claudeRefused: readonly string[];
};

const byAttempt = new Map<string, FrozenAttempt>();

export function hostLoginAttemptKey(input: {
  runId?: string;
  stageId: string;
  attempt?: number;
}): string {
  return `${input.runId ?? ""}\u0000${input.stageId}\u0000${input.attempt ?? 1}`;
}

export function freezeHostLoginServers(
  attemptKey: string,
  servers: readonly FrozenHostLoginServer[],
  claudeRefused: readonly string[] = [],
): readonly FrozenHostLoginServer[] {
  const frozen = Object.freeze(
    servers.map(({ name, url, headers, oauth }) =>
      Object.freeze({
        name,
        url,
        ...(headers ? { headers: Object.freeze({ ...headers }) } : {}),
        ...(oauth ? { oauth: Object.freeze({ ...oauth }) } : {}),
      })),
  );
  byAttempt.set(attemptKey, { hostLogin: frozen, claudeRefused: Object.freeze([...claudeRefused]) });
  return frozen;
}

export function readFrozenHostLoginServers(
  attemptKey: string,
): readonly FrozenHostLoginServer[] {
  return byAttempt.get(attemptKey)?.hostLogin ?? EMPTY;
}

export function readFrozenClaudeRefused(attemptKey: string): readonly string[] {
  return byAttempt.get(attemptKey)?.claudeRefused ?? [];
}

export function resetFrozenHostLoginServersForTests(): void {
  byAttempt.clear();
}

export function omitFrozenHostLogin(
  servers: ResolvedMcpServers | undefined,
  hostLogin: readonly { readonly name: string }[],
): ResolvedMcpServers {
  if (servers === undefined) return {};
  if (hostLogin.length === 0) return servers;
  const names = new Set(hostLogin.map((server) => server.name));
  const worker: ResolvedMcpServers = {};
  for (const [name, entry] of Object.entries(servers)) {
    if (!names.has(name)) worker[name] = entry;
  }
  return worker;
}

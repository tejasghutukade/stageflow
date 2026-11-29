import { execFileSync } from "node:child_process";

export type ProcessListEntry = {
  pid: number;
  ppid: number;
  command: string;
};

export type ProcessListReadResult =
  | { ok: true; processes: ProcessListEntry[] }
  | { ok: false };

export function readPosixProcessList(platform: NodeJS.Platform = process.platform): ProcessListReadResult {
  if (platform !== "darwin" && platform !== "linux") return { ok: false };
  try {
    const raw = execFileSync("ps", ["-eo", "pid=,ppid=,command="], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
    });
  const processes: ProcessListEntry[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+(\d+)\s+(.*)$/.exec(trimmed);
    if (!match) continue;
    processes.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      command: match[3]!,
    });
  }
  return { ok: true, processes };
  } catch {
    return { ok: false };
  }
}

export function descendantPids(rootPid: number, processes: readonly ProcessListEntry[]): Set<number> {
  const children = new Map<number, number[]>();
  for (const entry of processes) {
    const list = children.get(entry.ppid) ?? [];
    list.push(entry.pid);
    children.set(entry.ppid, list);
  }
  const out = new Set<number>();
  const stack = [rootPid];
  while (stack.length > 0) {
    const pid = stack.pop()!;
    for (const child of children.get(pid) ?? []) {
      if (!out.has(child)) {
        out.add(child);
        stack.push(child);
      }
    }
  }
  return out;
}

export function installPathsFor(descriptor: { packageDir: string | null; globalPrefix: string | null }): string[] {
  const paths: string[] = [];
  if (descriptor.packageDir) paths.push(descriptor.packageDir);
  if (descriptor.globalPrefix) {
    const prefix = descriptor.globalPrefix.replace(/\\/g, "/").replace(/\/+$/, "");
    paths.push(`${prefix}/bin/sf`, `${prefix}/bin/stageflow`);
  }
  return paths;
}

function commandUsesPath(command: string, installPath: string): boolean {
  return command
    .replace(/\\/g, "/")
    .split(/\s+/)
    .some((token) => token === installPath || token.startsWith(`${installPath}/`));
}

export function otherInstallProcesses(options: {
  installPaths: readonly string[];
  hostPid: number;
  processes: readonly ProcessListEntry[];
}): Array<{ pid: number; command: string }> {
  const paths = options.installPaths.map((p) => p.replace(/\\/g, "/").replace(/\/+$/, "")).filter((p) => p !== "");
  if (paths.length === 0) return [];
  const excluded = descendantPids(options.hostPid, options.processes);
  excluded.add(options.hostPid);
  const matches: Array<{ pid: number; command: string }> = [];
  for (const entry of options.processes) {
    if (excluded.has(entry.pid)) continue;
    if (!paths.some((p) => commandUsesPath(entry.command, p))) continue;
    matches.push({ pid: entry.pid, command: entry.command });
  }
  return matches;
}

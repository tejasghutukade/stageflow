import path from "node:path";
import { isHostedConsole } from "../server/hostedConsole.js";
import type { TelemetryInstallType } from "../telemetry/registry.js";
import type { TelemetryEnvSnapshot } from "../telemetry/envSnapshot.js";
import {
  INSTALL_METHOD_OVERRIDE_ENV,
  INSTALL_METHODS,
  type InstallDescriptor,
  type InstallMethod,
  type InstallProbeInput,
  type UpdateBlockReason,
  type UpdateCapability,
  type UpdateCommand,
} from "./types.js";

export function resolvePackageDirFromEntry(
  entryRealpath: string,
  packageName: string,
  exists: (filePath: string) => boolean,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const p = platform === "win32" ? path.win32 : path.posix;
  let dir = p.dirname(entryRealpath);
  if (p.basename(dir) === "dist") {
    dir = p.dirname(dir);
  }
  const pkgJson = p.join(dir, "package.json");
  if (exists(pkgJson)) {
    return dir;
  }
  const globalRoot = p.dirname(p.dirname(entryRealpath));
  const fallback = p.join(globalRoot, packageName);
  if (exists(p.join(fallback, "package.json"))) {
    return fallback;
  }
  return null;
}

export function npmGlobalPrefixOf(packageDir: string, packageName: string, platform: NodeJS.Platform): string | null {
  const p = platform === "win32" ? path.win32 : path.posix;
  const dir = platform === "win32" ? packageDir : slash(packageDir);
  if (p.basename(dir) !== packageName) return null;
  const modules = p.dirname(dir);
  if (p.basename(modules) !== "node_modules") return null;
  if (platform === "win32") return p.dirname(modules);
  const lib = p.dirname(modules);
  if (p.basename(lib) !== "lib") return null;
  return p.dirname(lib);
}

function globalBinLinks(prefix: string, platform: NodeJS.Platform): string[] {
  if (platform === "win32") {
    return [path.win32.join(prefix, "sf.cmd"), path.win32.join(prefix, "stageflow.cmd")];
  }
  return [path.posix.join(prefix, "bin", "sf"), path.posix.join(prefix, "bin", "stageflow")];
}

function npmGlobalPrefixForInstall(input: InstallProbeInput, packageDir: string): string | null {
  const prefix = npmGlobalPrefixOf(packageDir, input.packageName, input.platform);
  if (prefix === null) return null;
  return globalBinLinks(prefix, input.platform).some((link) => input.exists(link)) ? prefix : null;
}

function slash(pathValue: string): string {
  return pathValue.replace(/\\/g, "/");
}

function parseInstallMethodOverride(raw: string): InstallMethod | null {
  const trimmed = raw.trim().toLowerCase();
  if ((INSTALL_METHODS as readonly string[]).includes(trimmed)) {
    return trimmed as InstallMethod;
  }
  return null;
}

function isDockerInstall(input: InstallProbeInput): boolean {
  return input.dockerenvExists || input.env.STAGEFLOW_IN_DOCKER === "1";
}

function isManagedConsole(input: InstallProbeInput): boolean {
  if ((input.env.STAGEFLOW_PLATFORM_URL ?? "").trim() !== "") return true;
  return isHostedConsole(input.env);
}

function classifyPackageDir(input: InstallProbeInput, packageDir: string): InstallMethod {
  const normalized = slash(path.normalize(packageDir));
  const entry = slash(path.normalize(input.entryRealpath));
  const exec = slash(path.normalize(input.execPath));

  if (entry.includes("/_npx/") || entry.includes("/npm/_npx/")) {
    return "npx";
  }

  if (exec.includes("/.volta/") || entry.includes("/.volta/")) {
    return "version-manager-shim";
  }
  if (exec.includes("/shims/") && !exec.includes("/.nvm/") && !exec.includes("/fnm/")) {
    return "version-manager-shim";
  }

  if (normalized.includes("/pnpm/global/") || normalized.includes("/.local/share/pnpm/global/")) {
    return "pnpm-global";
  }

  if (normalized.includes("/.config/yarn/global/") || normalized.includes("/yarn/global/")) {
    return "yarn-global";
  }

  if (normalized.includes("/.bun/install/global/") || normalized.includes("/bun/install/global/")) {
    return "bun-global";
  }

  const globalPrefix = npmGlobalPrefixForInstall(input, packageDir);
  if (normalized.includes("/node_modules/") && globalPrefix === null) {
    const globalLib = `/${input.packageName}`;
    if (normalized.endsWith(`/node_modules${globalLib}`)) {
      return "project-local";
    }
  }

  if (input.exists(path.join(packageDir, ".git"))) {
    return "source";
  }

  if (globalPrefix !== null) {
    return "npm-global";
  }

  return "unknown";
}

function npmGlobalInstallCommand(): UpdateCommand[] {
  return [{ id: "npm_global", text: "npm install -g stageflow@<version>" }];
}

function dockerCommands(): UpdateCommand[] {
  return [
    { id: "docker_pull", text: "docker pull ghcr.io/tejasghutukade/stageflow:<version>" },
    {
      id: "docker_compose",
      text:
        "docker compose pull && docker compose up -d",
    },
    {
      id: "docker_run",
      text:
        "docker run --rm --name stageflow -p 127.0.0.1:3847:3847 -v stageflow-data:/data ghcr.io/tejasghutukade/stageflow:<version> sf ui",
    },
    { id: "docker_rollback_pull", text: "docker pull ghcr.io/tejasghutukade/stageflow:<previous>" },
    { id: "docker_rollback_restore", text: "sf restore <backup>" },
  ];
}

function sourceCommands(): UpdateCommand[] {
  return [
    { id: "source_pull", text: "git pull" },
    { id: "source_install", text: "npm install" },
    { id: "source_build", text: "npm run build && npm run ui:build" },
  ];
}

function commandsForMethod(method: InstallMethod): UpdateCommand[] {
  switch (method) {
    case "pnpm-global":
      return [{ id: "pnpm_global", text: "pnpm add -g stageflow@<version>" }];
    case "yarn-global":
      return [{ id: "yarn_global", text: "yarn global add stageflow@<version>" }];
    case "bun-global":
      return [{ id: "bun_global", text: "bun add -g stageflow@<version>" }];
    case "npx":
      return [{ id: "npx", text: "npx stageflow@<version> <command>" }];
    case "project-local":
      return [{ id: "project_local", text: "npm install stageflow@<version>" }];
    default:
      return npmGlobalInstallCommand();
  }
}

function prefixPaths(prefix: string, platform: NodeJS.Platform): { modulesDir: string; binDir: string } {
  if (platform === "win32") {
    return { modulesDir: path.win32.join(prefix, "node_modules"), binDir: prefix };
  }
  return { modulesDir: path.posix.join(prefix, "lib", "node_modules"), binDir: path.posix.join(prefix, "bin") };
}

function capabilityForMethod(
  method: InstallMethod,
  input: InstallProbeInput,
  globalPrefix: string | null,
): UpdateCapability {
  switch (method) {
    case "managed":
      return { kind: "notify", reason: "managed_console" };
    case "docker":
      return { kind: "command", reason: "docker", commands: dockerCommands() };
    case "source":
      return { kind: "command", reason: "source_checkout", commands: sourceCommands() };
    case "npm-global": {
      if (input.platform === "win32") {
        return { kind: "command", reason: "windows", commands: npmGlobalInstallCommand() };
      }
      if (input.platform !== "darwin" && input.platform !== "linux") {
        return {
          kind: "command",
          reason: "not_global_install",
          commands: npmGlobalInstallCommand(),
        };
      }
      if (globalPrefix === null) {
        return { kind: "command", reason: "not_global_install", commands: npmGlobalInstallCommand() };
      }
      const { modulesDir, binDir } = prefixPaths(globalPrefix, input.platform);
      if (input.isWritable(modulesDir) && input.isWritable(binDir)) {
        return { kind: "auto" };
      }
      return {
        kind: "command",
        reason: "prefix_not_writable",
        commands: npmGlobalInstallCommand(),
      };
    }
    case "version-manager-shim":
      return {
        kind: "command",
        reason: "version_manager_shim",
        commands: npmGlobalInstallCommand(),
      };
    case "npx":
    case "project-local":
    case "pnpm-global":
    case "yarn-global":
    case "bun-global":
      return {
        kind: "command",
        reason: "not_global_install",
        commands: commandsForMethod(method),
      };
    case "unknown":
      return { kind: "notify", reason: "not_global_install" };
  }
}

function descriptorForMethod(
  method: InstallMethod,
  input: InstallProbeInput,
  packageDir: string | null,
  invalidInstallMethodOverride?: string,
): InstallDescriptor {
  const globalPrefix =
    method === "npm-global" && packageDir !== null ? npmGlobalPrefixOf(packageDir, input.packageName, input.platform) : null;
  return {
    method,
    capability: capabilityForMethod(method, input, globalPrefix),
    packageDir,
    globalPrefix,
    ...(invalidInstallMethodOverride ? { invalidInstallMethodOverride } : {}),
  };
}

function detectMethodHeuristic(input: InstallProbeInput): InstallDescriptor {
  if (isDockerInstall(input)) {
    return descriptorForMethod("docker", input, null);
  }
  if (isManagedConsole(input)) {
    return descriptorForMethod("managed", input, null);
  }

  const packageDir = resolvePackageDirFromEntry(input.entryRealpath, input.packageName, input.exists, input.platform);
  if (!packageDir) {
    return descriptorForMethod("unknown", input, null);
  }
  const method = classifyPackageDir(input, packageDir);
  return descriptorForMethod(method, input, packageDir);
}

export function probeInstallEnvironment(input: InstallProbeInput): InstallDescriptor {
  const overrideRaw = input.env[INSTALL_METHOD_OVERRIDE_ENV];
  if (overrideRaw !== undefined && overrideRaw.trim() !== "") {
    const parsed = parseInstallMethodOverride(overrideRaw);
    if (parsed) {
      const packageDir =
        parsed === "docker" || parsed === "managed" || parsed === "unknown"
          ? null
          : resolvePackageDirFromEntry(input.entryRealpath, input.packageName, input.exists, input.platform);
      return descriptorForMethod(parsed, input, packageDir);
    }
    const heuristic = detectMethodHeuristic(input);
    return {
      ...heuristic,
      invalidInstallMethodOverride: overrideRaw.trim(),
    };
  }
  return detectMethodHeuristic(input);
}

export function detectInstallTypeFromDescriptor(input: {
  snapshot?: TelemetryEnvSnapshot;
  descriptor: Pick<InstallDescriptor, "method">;
}): TelemetryInstallType {
  if (input.snapshot?.ci?.trim().toLowerCase() === "true") return "ci";
  if (input.descriptor.method === "docker") return "docker";
  return "npm";
}

export function detectInstallType(input: {
  snapshot: TelemetryEnvSnapshot;
  descriptor: Pick<InstallDescriptor, "method">;
}): TelemetryInstallType {
  return detectInstallTypeFromDescriptor(input);
}

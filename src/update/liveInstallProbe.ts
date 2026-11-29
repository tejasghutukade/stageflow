import { accessSync, constants, existsSync, realpathSync } from "node:fs";
import { PACKAGE_NAME } from "../package-meta.js";
import { probeInstallEnvironment } from "./installProbe.js";
import type { InstallDescriptor, InstallProbeInput } from "./types.js";

function isWritableSync(targetPath: string): boolean {
  try {
    accessSync(targetPath, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultEntryRealpath(): string {
  const candidate = process.argv[1];
  if (candidate === undefined || candidate.trim() === "") {
    return "";
  }
  try {
    return realpathSync(candidate);
  } catch {
    return candidate;
  }
}

export function createInstallProbeInputFromProcess(options?: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  entryRealpath?: string;
  execPath?: string;
  dockerenvExists?: boolean;
}): InstallProbeInput {
  const env = options?.env ?? process.env;
  return {
    env,
    platform: options?.platform ?? process.platform,
    entryRealpath: options?.entryRealpath ?? defaultEntryRealpath(),
    execPath: options?.execPath ?? process.execPath,
    packageName: PACKAGE_NAME,
    dockerenvExists: options?.dockerenvExists ?? existsSync("/.dockerenv"),
    exists: existsSync,
    isWritable: isWritableSync,
  };
}

export function probeInstallEnvironmentFromProcess(
  options?: Parameters<typeof createInstallProbeInputFromProcess>[0],
): InstallDescriptor {
  return probeInstallEnvironment(createInstallProbeInputFromProcess(options));
}
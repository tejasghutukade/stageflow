export const INSTALL_METHOD_OVERRIDE_ENV = "STAGEFLOW_INSTALL_METHOD";

export const INSTALL_METHODS = [
  "npm-global",
  "docker",
  "source",
  "npx",
  "project-local",
  "pnpm-global",
  "yarn-global",
  "bun-global",
  "version-manager-shim",
  "managed",
  "unknown",
] as const;

export type InstallMethod = (typeof INSTALL_METHODS)[number];

export const UPDATE_BLOCK_REASONS = [
  "docker",
  "windows",
  "prefix_not_writable",
  "version_manager_shim",
  "not_global_install",
  "source_checkout",
  "managed_console",
  "node_engine_unsupported",
  "checks_disabled",
] as const;

export type UpdateBlockReason = (typeof UPDATE_BLOCK_REASONS)[number];

export type UpdateCommand = {
  id: string;
  text: string;
  copyable?: boolean;
};

export type UpdateCapability =
  | { kind: "auto" }
  | { kind: "command"; reason: UpdateBlockReason; commands: UpdateCommand[] }
  | { kind: "notify"; reason: UpdateBlockReason };

export type InstallDescriptor = {
  method: InstallMethod;
  capability: UpdateCapability;
  packageDir: string | null;
  /** npm global prefix the running package lives under; the updater installs with `--prefix` set to it. */
  globalPrefix: string | null;
  invalidInstallMethodOverride?: string;
};

export type InstallProbeFs = {
  exists: (path: string) => boolean;
  isWritable: (path: string) => boolean;
};

export type InstallProbeInput = InstallProbeFs & {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  entryRealpath: string;
  execPath: string;
  packageName: string;
  dockerenvExists: boolean;
};
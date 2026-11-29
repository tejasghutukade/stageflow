import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  detectInstallTypeFromDescriptor,
  npmGlobalPrefixOf,
  probeInstallEnvironment,
  resolvePackageDirFromEntry,
} from "../src/update/installProbe.js";
import type { InstallProbeInput } from "../src/update/types.js";
import { PACKAGE_NAME } from "../src/package-meta.js";

function probe(overrides: Partial<InstallProbeInput> & { existsPaths?: Set<string>; writablePaths?: Set<string> }): ReturnType<typeof probeInstallEnvironment> {
  const existsPaths = overrides.existsPaths ?? new Set<string>();
  const writablePaths = overrides.writablePaths ?? new Set<string>();
  const exists = (p: string) =>
    overrides.exists?.(p) ?? (existsPaths.has(p) || existsPaths.has(path.normalize(p)));
  const isWritable = (p: string) =>
    overrides.isWritable?.(p) ?? (writablePaths.has(p) || writablePaths.has(path.normalize(p)));
  const { existsPaths: _e, writablePaths: _w, exists: _ex, isWritable: _iw, ...rest } = overrides;
  const base: InstallProbeInput = {
    env: {},
    platform: "linux",
    entryRealpath: "/usr/local/lib/node_modules/stageflow/dist/cli.js",
    execPath: "/usr/local/bin/node",
    packageName: PACKAGE_NAME,
    dockerenvExists: false,
    exists,
    isWritable,
    ...rest,
  };
  return probeInstallEnvironment(base);
}

function globalNpmPaths(prefix: string, platform: NodeJS.Platform = "linux") {
  const p = platform === "win32" ? path.win32 : path.posix;
  const modulesDir = platform === "win32" ? p.join(prefix, "node_modules") : p.join(prefix, "lib", "node_modules");
  const pkg = p.join(modulesDir, PACKAGE_NAME);
  const entry = p.join(pkg, "dist", "cli.js");
  const binDir = platform === "win32" ? prefix : p.join(prefix, "bin");
  const binLink = platform === "win32" ? p.join(prefix, "sf.cmd") : p.join(prefix, "bin", "sf");
  const paths = new Set([p.join(pkg, "package.json"), modulesDir, binDir, entry, binLink]);
  return { pkg, entry, paths };
}

describe("resolvePackageDirFromEntry", () => {
  it("resolves from dist/cli.js when package.json is in the parent", () => {
    const entry = "/opt/node/lib/node_modules/stageflow/dist/cli.js";
    const exists = (p: string) => p === path.join("/opt/node/lib/node_modules/stageflow", "package.json");
    expect(resolvePackageDirFromEntry(entry, PACKAGE_NAME, exists)).toBe(
      path.join("/opt/node/lib/node_modules", "stageflow"),
    );
  });
});

describe("probeInstallEnvironment", () => {
  it("honors STAGEFLOW_INSTALL_METHOD override over docker and managed", () => {
    const result = probe({
      env: { STAGEFLOW_INSTALL_METHOD: "source", STAGEFLOW_IN_DOCKER: "1", STAGEFLOW_PLATFORM_URL: "https://platform" },
      dockerenvExists: true,
    });
    expect(result.method).toBe("source");
    expect(result.invalidInstallMethodOverride).toBeUndefined();
  });

  it("ignores invalid override and reports it", () => {
    const { pkg, entry, paths } = globalNpmPaths("/usr/local");
    const result = probe({
      env: { STAGEFLOW_INSTALL_METHOD: "not-a-method" },
      entryRealpath: entry,
      existsPaths: paths,
      writablePaths: paths,
    });
    expect(result.method).toBe("npm-global");
    expect(result.invalidInstallMethodOverride).toBe("not-a-method");
  });

  it("detects docker from env override", () => {
    const result = probe({ env: { STAGEFLOW_INSTALL_METHOD: "docker" } });
    expect(result.method).toBe("docker");
    expect(result.capability).toEqual({
      kind: "command",
      reason: "docker",
      commands: expect.arrayContaining([expect.objectContaining({ id: "docker_pull" })]),
    });
  });

  it("detects docker from STAGEFLOW_IN_DOCKER", () => {
    const result = probe({ env: { STAGEFLOW_IN_DOCKER: "1" } });
    expect(result.method).toBe("docker");
  });

  it("detects docker from /.dockerenv", () => {
    const result = probe({ dockerenvExists: true });
    expect(result.method).toBe("docker");
  });

  it("detects managed from STAGEFLOW_PLATFORM_URL", () => {
    const result = probe({ env: { STAGEFLOW_PLATFORM_URL: "https://platform.example" } });
    expect(result.method).toBe("managed");
    expect(result.capability).toEqual({ kind: "notify", reason: "managed_console" });
  });

  it("detects managed from hosted console bind", () => {
    const result = probe({
      env: { STAGEFLOW_BIND: "0.0.0.0", STAGEFLOW_ALLOWED_HOSTS: "console.example.com" },
    });
    expect(result.method).toBe("managed");
  });

  it("detects npm-global with auto on linux when prefix is writable", () => {
    const { pkg, entry, paths } = globalNpmPaths("/usr/local");
    const result = probe({ entryRealpath: entry, existsPaths: paths, writablePaths: paths });
    expect(result.method).toBe("npm-global");
    expect(result.packageDir).toBe(pkg);
    expect(result.capability).toEqual({ kind: "auto" });
  });

  it("detects npm-global under nvm with auto when writable", () => {
    const prefix = "/home/user/.nvm/versions/node/v22.11.0";
    const { pkg, entry, paths } = globalNpmPaths(prefix);
    const result = probe({
      entryRealpath: entry,
      execPath: path.join(prefix, "bin", "node"),
      existsPaths: paths,
      writablePaths: paths,
    });
    expect(result.method).toBe("npm-global");
    expect(result.capability).toEqual({ kind: "auto" });
  });

  it("detects npm-global under fnm with auto when writable", () => {
    const prefix = "/home/user/.local/share/fnm/node-versions/v22.11.0/installation";
    const { pkg, entry, paths } = globalNpmPaths(prefix);
    const result = probe({
      entryRealpath: entry,
      execPath: path.join(prefix, "bin", "node"),
      existsPaths: paths,
      writablePaths: paths,
    });
    expect(result.method).toBe("npm-global");
    expect(result.capability).toEqual({ kind: "auto" });
  });

  it("detects npx cache layout", () => {
    const entry =
      "/home/user/.npm/_npx/abcdef123/node_modules/stageflow/dist/cli.js";
    const pkg = path.join(path.dirname(path.dirname(entry)), PACKAGE_NAME);
    const existsPaths = new Set([path.join(pkg, "package.json")]);
    const result = probe({ entryRealpath: entry, existsPaths });
    expect(result.method).toBe("npx");
    expect(result.capability.kind).toBe("command");
    if (result.capability.kind === "command") {
      expect(result.capability.reason).toBe("not_global_install");
    }
  });

  it("detects project-local node_modules", () => {
    const pkg = "/workspace/my-app/node_modules/stageflow";
    const entry = path.join(pkg, "dist", "cli.js");
    const existsPaths = new Set([path.join(pkg, "package.json"), path.join("/workspace/my-app", "package.json")]);
    const result = probe({ entryRealpath: entry, existsPaths });
    expect(result.method).toBe("project-local");
  });

  it("detects pnpm global", () => {
    const pkg = "/home/user/.local/share/pnpm/global/5/node_modules/stageflow";
    const entry = path.join(pkg, "dist", "cli.js");
    const existsPaths = new Set([path.join(pkg, "package.json")]);
    const result = probe({ entryRealpath: entry, existsPaths });
    expect(result.method).toBe("pnpm-global");
  });

  it("detects yarn global", () => {
    const pkg = "/home/user/.config/yarn/global/node_modules/stageflow";
    const entry = path.join(pkg, "dist", "cli.js");
    const existsPaths = new Set([path.join(pkg, "package.json")]);
    const result = probe({ entryRealpath: entry, existsPaths });
    expect(result.method).toBe("yarn-global");
  });

  it("detects bun global", () => {
    const pkg = "/home/user/.bun/install/global/node_modules/stageflow";
    const entry = path.join(pkg, "dist", "cli.js");
    const existsPaths = new Set([path.join(pkg, "package.json")]);
    const result = probe({ entryRealpath: entry, existsPaths });
    expect(result.method).toBe("bun-global");
  });

  it("detects Volta shim", () => {
    const pkg = "/home/user/.volta/tools/image/node/22.11.0/lib/node_modules/stageflow";
    const entry = path.join(pkg, "dist", "cli.js");
    const existsPaths = new Set([path.join(pkg, "package.json")]);
    const result = probe({
      entryRealpath: entry,
      execPath: "/home/user/.volta/bin/node",
      existsPaths,
    });
    expect(result.method).toBe("version-manager-shim");
    expect(result.capability).toMatchObject({
      kind: "command",
      reason: "version_manager_shim",
    });
  });

  it("detects source checkout via .git", () => {
    const pkg = "/home/user/stageflow";
    const entry = path.join(pkg, "dist", "cli.js");
    const existsPaths = new Set([path.join(pkg, "package.json"), path.join(pkg, ".git")]);
    const result = probe({ entryRealpath: entry, existsPaths });
    expect(result.method).toBe("source");
    expect(result.capability).toMatchObject({
      kind: "command",
      reason: "source_checkout",
    });
  });

  it("returns unknown when package dir cannot be resolved", () => {
    const result = probe({ entryRealpath: "/tmp/orphan/cli.js" });
    expect(result.method).toBe("unknown");
    expect(result.capability).toEqual({ kind: "notify", reason: "not_global_install" });
  });

  it("detects Homebrew npm-global when node runs from the Cellar", () => {
    const { entry, paths } = globalNpmPaths("/opt/homebrew");
    const result = probe({
      platform: "darwin",
      entryRealpath: entry,
      execPath: "/opt/homebrew/Cellar/node/22.11.0/bin/node",
      existsPaths: paths,
      writablePaths: paths,
    });
    expect(result.method).toBe("npm-global");
    expect(result.globalPrefix).toBe("/opt/homebrew");
    expect(result.capability).toEqual({ kind: "auto" });
  });

  it("uses the package prefix, not the running node, when nvm versions differ", () => {
    const prefix = "/home/user/.nvm/versions/node/v20.18.0";
    const { entry, paths } = globalNpmPaths(prefix);
    const result = probe({
      entryRealpath: entry,
      execPath: "/home/user/.nvm/versions/node/v22.11.0/bin/node",
      existsPaths: paths,
      writablePaths: paths,
    });
    expect(result.method).toBe("npm-global");
    expect(result.globalPrefix).toBe(prefix);
  });

  it("does not treat lib/node_modules without a global bin link as npm-global", () => {
    const { entry, paths } = globalNpmPaths("/srv/app");
    paths.delete(path.join("/srv/app", "bin", "sf"));
    const result = probe({ entryRealpath: entry, existsPaths: paths, writablePaths: paths });
    expect(result.method).toBe("project-local");
    expect(result.globalPrefix).toBeNull();
  });

  it("uses prefix_not_writable for unwritable npm global prefix", () => {
    const { entry, paths } = globalNpmPaths("/usr/local");
    const writable = new Set<string>();
    const result = probe({ entryRealpath: entry, existsPaths: paths, writablePaths: writable });
    expect(result.method).toBe("npm-global");
    expect(result.capability).toMatchObject({
      kind: "command",
      reason: "prefix_not_writable",
    });
  });

  it("uses windows block reason on win32 npm global", () => {
    const { entry, paths } = globalNpmPaths("C:\\Program Files\\nodejs", "win32");
    const result = probe({
      platform: "win32",
      entryRealpath: entry,
      execPath: "C:\\Program Files\\nodejs\\node.exe",
      existsPaths: paths,
      writablePaths: paths,
    });
    expect(result.method).toBe("npm-global");
    expect(result.capability).toMatchObject({ kind: "command", reason: "windows" });
    expect(result.packageDir?.replace(/\\/g, "/")).toContain("node_modules/stageflow");
  });
});

describe("npmGlobalPrefixOf", () => {
  it("returns the prefix above lib/node_modules on posix", () => {
    expect(npmGlobalPrefixOf("/usr/local/lib/node_modules/stageflow", PACKAGE_NAME, "linux")).toBe("/usr/local");
    expect(npmGlobalPrefixOf("/usr/local/node_modules/stageflow", PACKAGE_NAME, "linux")).toBeNull();
    expect(npmGlobalPrefixOf("/usr/local/lib/node_modules/other", PACKAGE_NAME, "linux")).toBeNull();
  });
});

describe("detectInstallTypeFromDescriptor", () => {
  it("maps ci, docker and everything else like telemetry", () => {
    expect(
      detectInstallTypeFromDescriptor({
        snapshot: { doNotTrack: undefined, stageflowTelemetry: undefined, ci: "true" },
        descriptor: { method: "docker", capability: { kind: "command", reason: "docker", commands: [] }, packageDir: null },
      }),
    ).toBe("ci");
    expect(
      detectInstallTypeFromDescriptor({
        descriptor: { method: "docker", capability: { kind: "command", reason: "docker", commands: [] }, packageDir: null },
      }),
    ).toBe("docker");
    expect(
      detectInstallTypeFromDescriptor({
        descriptor: { method: "npm-global", capability: { kind: "auto" }, packageDir: null },
      }),
    ).toBe("npm");
    expect(
      detectInstallTypeFromDescriptor({
        descriptor: { method: "managed", capability: { kind: "notify", reason: "managed_console" }, packageDir: null },
      }),
    ).toBe("npm");
  });
});
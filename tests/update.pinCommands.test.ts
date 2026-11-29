import { describe, expect, it } from "vitest";
import { probeInstallEnvironment } from "../src/update/installProbe.js";
import { pinUpdateCapability } from "../src/update/pinCommands.js";
import type { InstallProbeInput } from "../src/update/types.js";
import { PACKAGE_NAME } from "../src/package-meta.js";

function dockerProbe() {
  const input: InstallProbeInput = {
    env: { STAGEFLOW_INSTALL_METHOD: "docker" },
    platform: "linux",
    entryRealpath: "/app/dist/cli.js",
    execPath: "/usr/bin/node",
    packageName: PACKAGE_NAME,
    dockerenvExists: true,
    exists: () => false,
    isWritable: () => false,
  };
  return probeInstallEnvironment(input);
}

describe("pinUpdateCapability", () => {
  it("pins every install method command to the target version", () => {
    const cases: Array<{ env: Partial<InstallProbeInput>; target: string; current: string }> = [
      {
        env: {
          env: { STAGEFLOW_INSTALL_METHOD: "pnpm-global" },
          entryRealpath: "/home/user/.local/share/pnpm/global/5/node_modules/stageflow/dist/cli.js",
          exists: (p) => p.endsWith("package.json"),
        },
        target: "1.2.3",
        current: "1.2.2",
      },
    ];
    for (const { env, target, current } of cases) {
      const input: InstallProbeInput = {
        env: {},
        platform: "linux",
        entryRealpath: "/x",
        execPath: "/usr/bin/node",
        packageName: PACKAGE_NAME,
        dockerenvExists: false,
        exists: () => false,
        isWritable: () => true,
        ...env,
      };
      const descriptor = probeInstallEnvironment(input);
      expect(descriptor.capability.kind).toBe("command");
      if (descriptor.capability.kind !== "command") continue;
      const pinned = pinUpdateCapability(descriptor.capability, {
        targetVersion: target,
        currentVersion: current,
        kind: "patch",
        installMethod: descriptor.method,
      });
      for (const command of pinned.commands) {
        if (command.copyable === false) continue;
        expect(command.text).not.toContain("<version>");
        if (command.id === "docker_rollback_pull") {
          expect(command.text).toContain(current);
        } else if (command.text.includes("stageflow@")) {
          expect(command.text).toContain(target);
        }
      }
    }
  });

  it("leaves source checkout commands unchanged", () => {
    const source = probeInstallEnvironment({
      env: { STAGEFLOW_INSTALL_METHOD: "source" },
      platform: "linux",
      entryRealpath: "/src/stageflow/dist/cli.js",
      execPath: "/usr/bin/node",
      packageName: PACKAGE_NAME,
      dockerenvExists: false,
      exists: (p) => p.endsWith("package.json") || p.endsWith(".git"),
      isWritable: () => true,
    });
    expect(source.capability.kind).toBe("command");
    if (source.capability.kind !== "command") return;
    const pinned = pinUpdateCapability(source.capability, {
      targetVersion: "0.71.0",
      currentVersion: "0.70.0",
      kind: "minor",
      installMethod: "source",
    });
    expect(pinned.commands.map((c) => c.text)).toEqual([
      "git pull",
      "npm install",
      "npm run build && npm run ui:build",
    ]);
  });

  it("adds docker minor-tag and prefix notes", () => {
    const docker = dockerProbe();
    expect(docker.capability.kind).toBe("command");
    if (docker.capability.kind !== "command") return;
    const minor = pinUpdateCapability(docker.capability, {
      targetVersion: "0.71.0",
      currentVersion: "0.70.5",
      kind: "minor",
      installMethod: "docker",
    });
    const note = minor.commands.find((c) => c.id === "docker_minor_tag_note");
    expect(note?.text).toContain(":0.70");
    expect(note?.text).toContain(":0.71");

    const prefix = pinUpdateCapability(
      {
        kind: "command",
        reason: "prefix_not_writable",
        commands: [{ id: "npm_global", text: "npm install -g stageflow@<version>" }],
      },
      {
      targetVersion: "0.71.0",
      currentVersion: "0.70.0",
      kind: "minor",
      installMethod: "npm-global",
      },
    );
    expect(prefix.commands.some((c) => c.id === "prefix_privilege_note")).toBe(true);
    expect(prefix.commands.find((c) => c.id === "npm_global")?.text).toBe("npm install -g stageflow@0.71.0");
  });
});
describe("check and status return the same pinned commands", () => {
  it("POST check output matches GET status for a command-only install", async () => {
    const { UpdateService } = await import("../src/update/updateService.js");
    const { withIsolatedHome } = await import("./helpers/projectContext.js");
    const { globalStageflowHome } = await import("../src/project/globalHome.js");
    await withIsolatedHome(async () => {
      const packument = JSON.stringify({
        "dist-tags": { latest: "0.10.0" },
        versions: { "0.9.0": {}, "0.10.0": {} },
      });
      const service = new UpdateService({
        homeDir: globalStageflowHome(),
        currentVersion: "0.9.0",
        runningNode: "20.18.0",
        env: {},
        telemetryCi: "false",
        skipSchedule: true,
        probe: () => ({
          method: "pnpm-global",
          capability: {
            kind: "command",
            reason: "not_global_install",
            commands: [{ id: "pnpm_global", text: "pnpm add -g stageflow@<version>" }],
          },
          packageDir: "/p",
          globalPrefix: null,
        }),
        fetch: (async (input: string | URL | Request) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const body = url.startsWith("https://api.github.com/") ? "[]" : packument;
          return new Response(body, { status: 200 });
        }) as typeof fetch,
      });
      try {
        const { status } = await service.checkNow();
        const text = JSON.stringify(status.capability);
        expect(text).toContain("stageflow@0.10.0");
        expect(text).not.toContain("<version>");
        expect(status.capability).toEqual(service.getStatus().capability);
      } finally {
        service.dispose();
      }
    });
  });
});

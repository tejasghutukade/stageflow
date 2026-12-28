import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runDoctorChecks } from "../src/cli/doctorCommand.js";
import { writeUpdateCache, updateCachePath } from "../src/update/cache.js";
import { UPDATE_CACHE_FILE } from "../src/update/constants.js";
import { writeUpdateJournal, type UpdateJournal } from "../src/update/journal.js";
import type { InstallDescriptor } from "../src/update/types.js";
import { createRunStore } from "../src/runstore/createStore.js";
import type { RunStore } from "../src/runstore/port.js";
import { TOOLCHAIN_MANIFEST_ENV } from "../src/preflight/toolchain.js";

const fixtures = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "fixtures",
);

const temps: string[] = [];

afterEach(() => {
  delete process.env[TOOLCHAIN_MANIFEST_ENV];
  for (const dir of temps.splice(0)) {
    try {
      chmodSync(dir, 0o755);
    } catch {
      /* ignore */
    }
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe("runDoctorChecks", () => {
  it("--json shape includes ok and checks with status", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "sf-doctor-ok-"));
    temps.push(home);
    const store = createRunStore({ rootDir: home, openerMode: "migrate" });
    try {
      const result = await runDoctorChecks({
        cwd: home,
        homeDir: home,
        store,
        env: {},
      });
      expect(result).toEqual(
        expect.objectContaining({
          ok: expect.any(Boolean),
          checks: expect.any(Array),
        }),
      );
      expect(result.checks.length).toBeGreaterThan(0);
      for (const check of result.checks) {
        expect(check).toEqual(
          expect.objectContaining({
            id: expect.any(String),
            status: expect.stringMatching(/^(pass|warn|fail|skipped)$/),
            message: expect.any(String),
          }),
        );
      }
      expect(result.checks.some((c) => c.id === "store_openable")).toBe(true);
      expect(result.checks.some((c) => c.id === "store_integrity")).toBe(true);
      expect(result.checks.some((c) => c.id === "git")).toBe(true);
      expect(result.checks.some((c) => c.id === "bash")).toBe(true);
      expect(result.checks.some((c) => c.id === "free_disk")).toBe(true);
    } finally {
      await store.close();
    }
  });

  it("passes store_integrity on a healthy store", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "sf-doctor-integrity-ok-"));
    temps.push(home);
    const store = createRunStore({ rootDir: home, openerMode: "migrate" });
    try {
      const result = await runDoctorChecks({
        cwd: home,
        homeDir: home,
        store,
        env: {},
      });
      const integrity = result.checks.find((c) => c.id === "store_integrity");
      expect(integrity?.status).toBe("pass");
      expect(integrity?.message).toMatch(/integrity_check/);
    } finally {
      await store.close();
    }
  });

  it("fails store_integrity when integrity_check does not return ok", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "sf-doctor-integrity-fail-"));
    temps.push(home);
    const badStore = {
      listRuns: async () => [],
      connection: {
        pragma: (q: string, _opts?: { simple?: boolean }) => {
          if (q === "user_version") return 7;
          if (q === "integrity_check") return "database disk image is malformed";
          return "ok";
        },
      },
    } as unknown as RunStore;

    const result = await runDoctorChecks({
      cwd: home,
      homeDir: home,
      store: badStore,
      env: {},
    });

    expect(result.ok).toBe(false);
    const integrity = result.checks.find((c) => c.id === "store_integrity");
    expect(integrity?.status).toBe("fail");
    expect(integrity?.code).toBe("store_integrity_failed");
    expect(integrity?.message).toMatch(/store_integrity_failed/);
    expect(integrity?.message).toMatch(/sf restore/);
  });

  it("fails when store is not openable", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "sf-doctor-fail-"));
    temps.push(home);
    const badStore = {
      listRuns: async () => {
        throw new Error("store closed");
      },
    } as unknown as RunStore;

    const result = await runDoctorChecks({
      cwd: home,
      homeDir: home,
      store: badStore,
      env: {},
    });

    expect(result.ok).toBe(false);
    const storeCheck = result.checks.find((c) => c.id === "store_openable");
    expect(storeCheck?.status).toBe("fail");
    expect(storeCheck?.code).toBe("store_not_openable");
  });

  it("does not count a blank STAGEFLOW_PROVIDER_*_API_KEY as a credential", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "sf-doctor-creds-"));
    temps.push(home);
    const store = createRunStore({ rootDir: home, openerMode: "migrate" });
    try {
      const result = await runDoctorChecks({
        cwd: home,
        homeDir: home,
        store,
        env: {
          STAGEFLOW_PROVIDER_ANTHROPIC_API_KEY: "",
          STAGEFLOW_PROVIDER_OPENROUTER_API_KEY: "sk-x",
        },
      });
      const credentials = result.checks.find((c) => c.id === "credentials");
      expect(credentials?.status).toBe("pass");
      expect(credentials?.message).toMatch(/openrouter/);
      expect(credentials?.message).not.toMatch(/anthropic/);
    } finally {
      await store.close();
    }
  });

  it("fails credentials when both API_KEY and API_KEY_FILE are set for a provider", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "sf-doctor-creds-conflict-"));
    temps.push(home);
    const keyFile = path.join(home, "anthropic.key");
    writeFileSync(keyFile, "file-secret\n", "utf8");
    const store = createRunStore({ rootDir: home, openerMode: "migrate" });
    try {
      const result = await runDoctorChecks({
        cwd: home,
        homeDir: home,
        store,
        env: {
          STAGEFLOW_PROVIDER_ANTHROPIC_API_KEY: "sk-plain",
          STAGEFLOW_PROVIDER_ANTHROPIC_API_KEY_FILE: keyFile,
        },
      });
      const credentials = result.checks.find((c) => c.id === "credentials");
      expect(credentials?.status).toBe("fail");
      expect(credentials?.code).toBe("provider_env_conflict");
      expect(credentials?.message).toMatch(/conflict: anthropic/);
      expect(credentials?.message).not.toMatch(/sk-plain|file-secret/);
      expect(result.ok).toBe(false);
    } finally {
      await store.close();
    }
  });

  it("warns when a provider API_KEY_FILE path is unreadable", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "sf-doctor-creds-file-"));
    temps.push(home);
    const store = createRunStore({ rootDir: home, openerMode: "migrate" });
    try {
      const result = await runDoctorChecks({
        cwd: home,
        homeDir: home,
        store,
        env: {
          STAGEFLOW_PROVIDER_OPENROUTER_API_KEY: "sk-x",
          STAGEFLOW_PROVIDER_ANTHROPIC_API_KEY_FILE: path.join(home, "missing.key"),
        },
      });
      const credentials = result.checks.find((c) => c.id === "credentials");
      expect(credentials?.status).toBe("warn");
      expect(credentials?.code).toBe("provider_env_unreadable");
      expect(credentials?.message).toMatch(/openrouter/);
      expect(credentials?.message).toMatch(/Unreadable STAGEFLOW_PROVIDER_\*_API_KEY_FILE for: anthropic/);
      expect(credentials?.message).not.toMatch(/sk-x/);
    } finally {
      await store.close();
    }
  });

  it("treats whitespace-only provider API keys as unset", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "sf-doctor-creds-ws-"));
    temps.push(home);
    const store = createRunStore({ rootDir: home, openerMode: "migrate" });
    try {
      const result = await runDoctorChecks({
        cwd: home,
        homeDir: home,
        store,
        env: { STAGEFLOW_PROVIDER_ANTHROPIC_API_KEY: "   " },
      });
      const credentials = result.checks.find((c) => c.id === "credentials");
      expect(credentials?.status).toBe("warn");
      expect(credentials?.message).toMatch(/No STAGEFLOW_PROVIDER_\*_API_KEY set/);
    } finally {
      await store.close();
    }
  });

  it("warns when CA env paths are missing", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "sf-doctor-tls-"));
    temps.push(home);
    const store = createRunStore({ rootDir: home, openerMode: "migrate" });
    try {
      const missing = path.join(home, "no-such-ca.pem");
      const result = await runDoctorChecks({
        cwd: home,
        homeDir: home,
        store,
        env: { NODE_EXTRA_CA_CERTS: missing },
      });
      const tls = result.checks.find((c) => c.id === "tls_ca_paths");
      expect(tls?.status).toBe("warn");
      expect(tls?.code).toBe("ca_path_missing");
    } finally {
      await store.close();
    }
  });

  it("--pipeline fails on tool_version_mismatch against injected manifest", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "sf-doctor-pipe-"));
    temps.push(home);
    const manifestPath = path.join(home, "toolchain.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({
        tools: {
          node: { path: "/usr/bin/node", version: "22.0.0" },
          pnpm: { path: "/usr/bin/pnpm", version: "9.0.0" },
          git: { path: "/usr/bin/git", version: "2.43.0" },
        },
      }),
    );
    const store = createRunStore({ rootDir: home, openerMode: "migrate" });
    try {
      const result = await runDoctorChecks({
        cwd: fixtures,
        homeDir: home,
        store,
        env: { [TOOLCHAIN_MANIFEST_ENV]: manifestPath },
        pipeline: "pipelines/requires-demo.pipeline.yaml",
      });
      expect(result.ok).toBe(false);
      expect(
        result.checks.some((c) => c.code === "tool_version_mismatch"),
      ).toBe(true);
    } finally {
      await store.close();
    }
  });

  it("reports cached update availability and interrupted journal without network", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "sf-doctor-update-"));
    temps.push(home);
    const npmGlobal: InstallDescriptor = {
      method: "npm-global",
      capability: { kind: "auto" },
      packageDir: "/pkg",
      globalPrefix: "/usr/local",
    };
    const journal: UpdateJournal = {
      updateId: "upd_doc",
      fromVersion: "1.0.0",
      toVersion: "2.0.0",
      installMethod: "npm-global",
      step: "interrupted",
      launch: { argv: ["sf", "ui"], cwd: home, mode: "detached" },
      backupPath: path.join(home, "updates/upd_doc/backup.tar.gz"),
      updaterPid: null,
      startedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-02T00:00:00.000Z",
      outcome: { status: "interrupted", code: "update_interrupted", step: "installing" },
    };
    writeUpdateJournal(home, journal);
    writeUpdateCache(
      updateCachePath(home, UPDATE_CACHE_FILE),
      {
        current: "1.0.0",
        latest: "2.0.0",
        available: true,
        kind: "minor",
        skipped: false,
        installMethod: "npm-global",
        capability: { kind: "auto" },
        nodeOk: true,
        enginesNode: ">=20",
        nodeUnsupportedReason: null,
        releases: [],
        checkedAt: "2026-01-01T00:00:00.000Z",
        lastCheckError: null,
        checksEnabled: true,
        checksDisabledReason: null,
        apply: null,
        lastOutcome: null,
      },
      "2099-01-01T00:00:00.000Z",
    );
    const store = createRunStore({ rootDir: home, openerMode: "migrate" });
    try {
      const result = await runDoctorChecks({
        cwd: home,
        homeDir: home,
        store,
        env: {},
        installProbe: () => npmGlobal,
      });
      expect(result.update?.installMethod).toBe("npm-global");
      expect(result.update?.available).toBe(true);
      expect(result.update?.interrupted?.step).toBe("installing");
      expect(result.checks.some((c) => c.id === "update_install")).toBe(true);
      expect(result.checks.some((c) => c.id === "update_available" && c.status === "warn")).toBe(true);
      expect(result.checks.some((c) => c.id === "update_interrupted" && c.code === "update_interrupted")).toBe(true);
    } finally {
      await store.close();
    }
  });

  it("warns (does not fail) when .mcp.json references a command not on PATH", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "sf-doctor-mcp-"));
    temps.push(home);
    writeFileSync(
      path.join(home, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          dead: { command: "sf-doctor-definitely-not-on-path-xyz" },
        },
      }),
    );
    const store = createRunStore({ rootDir: home, openerMode: "migrate" });
    try {
      const result = await runDoctorChecks({
        cwd: home,
        homeDir: home,
        store,
        env: {},
      });
      const mcp = result.checks.find((c) => c.id === "mcp_command:dead");
      expect(mcp?.status).toBe("warn");
      expect(mcp?.code).toBe("command_not_on_path");
      expect(result.ok).toBe(true);
    } finally {
      await store.close();
    }
  });
});

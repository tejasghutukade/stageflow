import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { runUpdateCommand } from "../src/cli/updateCommand.js";
import { globalStageflowHome, resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { listUpdateJournals } from "../src/update/journal.js";
import type { InstallDescriptor } from "../src/update/types.js";
import type { UpdateStatus } from "../src/update/statusTypes.js";
import { withIsolatedHome } from "./helpers/projectContext.js";

const LATEST = "99.0.0";
const FROM = "1.4.2";
const TOKEN = "t".repeat(32);

const FAKE_NPM = `
const fs = require("node:fs");
const path = require("node:path");
function entryDir(prefix) {
  if (process.platform === "win32") return path.join(prefix, "node_modules", "stageflow", "dist");
  return path.join(prefix, "lib", "node_modules", "stageflow", "dist");
}
const args = process.argv.slice(2);
if (process.env.SF_UPDATE_NPM_CALLS) {
  fs.appendFileSync(process.env.SF_UPDATE_NPM_CALLS, JSON.stringify({ args }) + "\\n");
}
const spec = args.find((arg) => arg.indexOf("stageflow@") === 0) || "";
const requested = spec.slice("stageflow@".length);
const preferOffline = args.indexOf("--prefer-offline") >= 0;
const fromVersion = (process.env.SF_UPDATE_FROM_VERSION || "").trim();
if (preferOffline || (fromVersion !== "" && requested === fromVersion)) {
  const prefixFlag = args.indexOf("--prefix");
  const prefix = prefixFlag >= 0 ? args[prefixFlag + 1] : "";
  if (!prefix) process.exit(1);
  const dest = entryDir(prefix);
  fs.mkdirSync(dest, { recursive: true });
  fs.copyFileSync(process.env.SF_UPDATE_HOST_TEMPLATE, path.join(dest, "cli.js"));
  fs.writeFileSync(path.join(dest, "version.txt"), requested + "\\n");
  process.stdout.write("npm-ok\\n");
  process.exit(0);
}
const mode = process.env.SF_UPDATE_NPM_MODE || "ok";
if (mode === "fail") {
  process.stderr.write("install failed\\n");
  process.exit(1);
}
const prefixFlag = args.indexOf("--prefix");
const prefix = prefixFlag >= 0 ? args[prefixFlag + 1] : "";
if (!prefix) process.exit(1);
const dest = entryDir(prefix);
fs.mkdirSync(dest, { recursive: true });
fs.copyFileSync(process.env.SF_UPDATE_HOST_TEMPLATE, path.join(dest, "cli.js"));
fs.writeFileSync(path.join(dest, "version.txt"), (process.env.SF_UPDATE_INSTALLED_VERSION || "").trim() + "\\n");
process.stdout.write("npm-ok\\n");
process.exit(0);
`;

const FAKE_HOST = `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const versionFile = path.join(path.dirname(process.argv[1]), "version.txt");
if (args[0] === "--version") {
  process.stdout.write(fs.readFileSync(versionFile, "utf8").trim() + "\\n");
  process.exit(0);
}
if (args[0] === "internal" && args[1] === "native-check") {
  if (process.env.SF_UPDATE_NATIVE_MARK) fs.writeFileSync(process.env.SF_UPDATE_NATIVE_MARK, "1");
  process.stdout.write("ok\\n");
  process.exit(0);
}
if (args[0] === "restore") {
  const home = process.env.STAGEFLOW_HOME;
  if (!home || args.indexOf("--force") < 0 || args.indexOf("--json") < 0) process.exit(1);
  let file;
  for (const arg of args.slice(1)) {
    if (!arg.startsWith("-")) { file = arg; break; }
  }
  if (!file) process.exit(1);
  fs.copyFileSync(file, path.join(home, "state.db"));
  fs.writeFileSync(path.join(home, "restore-at"), "1");
  process.stdout.write(JSON.stringify({ ok: true }) + "\\n");
  process.exit(0);
}
fs.writeFileSync(path.join(process.env.STAGEFLOW_HOME || ".", "host.pid"), String(process.pid));
process.exit(1);
`;

const restores: Array<() => void> = [];

afterEach(() => {
  while (restores.length > 0) restores.pop()?.();
});

function pushEnv(values: Record<string, string>): void {
  const prev = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    prev.set(key, process.env[key]);
    process.env[key] = value;
  }
  restores.push(() => {
    for (const [key, value] of prev) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function autoProbe(prefix: string): InstallDescriptor {
  return {
    method: "npm-global",
    capability: { kind: "auto" },
    packageDir: path.join(prefix, "lib", "node_modules", "stageflow"),
    globalPrefix: prefix,
  };
}

function registryFetch(): typeof fetch {
  const packument = {
    name: "stageflow",
    "dist-tags": { latest: LATEST },
    versions: {
      [LATEST]: { engines: { node: ">=20" } },
      [FROM]: { engines: { node: ">=20" } },
    },
  };
  return (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("127.0.0.1") || url.includes("/api/update") || url.includes("/livez")) {
      throw new Error(`unexpected host call ${url}`);
    }
    const body = url.includes("api.github.com") ? [] : packument;
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

function baseStatus(over: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    current: FROM,
    latest: LATEST,
    available: true,
    kind: "major",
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
    ...over,
  };
}

function installFakeNpm(home: string, mode: "ok" | "fail"): { prefix: string } {
  const prefix = path.join(home, "prefix");
  const fakeNode = path.join(home, "fake-node", "bin", "node");
  const npmCli = path.join(home, "fake-node", "lib", "node_modules", "npm", "bin", "npm-cli.js");
  const decoyDir = path.join(home, "decoy");
  mkdirSync(path.dirname(fakeNode), { recursive: true });
  mkdirSync(path.dirname(npmCli), { recursive: true });
  mkdirSync(decoyDir, { recursive: true });
  writeFileSync(fakeNode, "");
  writeFileSync(npmCli, FAKE_NPM);
  writeFileSync(path.join(decoyDir, "npm"), "#!/bin/sh\nprintf '%s\\n' used >> \"$SF_UPDATE_DECOY_FILE\"\n");
  chmodSync(path.join(decoyDir, "npm"), 0o755);
  const template = path.join(home, "fake-host.cjs");
  writeFileSync(template, FAKE_HOST);
  pushEnv({
    SF_UPDATE_NODE_PATH: fakeNode,
    SF_UPDATE_NPM_MODE: mode,
    SF_UPDATE_NPM_CALLS: path.join(home, "npm-calls.jsonl"),
    SF_UPDATE_HOST_TEMPLATE: template,
    SF_UPDATE_INSTALLED_VERSION: LATEST,
    SF_UPDATE_FROM_VERSION: FROM,
    SF_UPDATE_NATIVE_MARK: path.join(home, "native-check-ran"),
    SF_UPDATE_DECOY_FILE: path.join(home, "decoy-used"),
    SF_UPDATE_POLL_MS: "20",
    SF_UPDATE_INSTALL_TIMEOUT_MS: "20000",
    PATH: `${decoyDir}${path.delimiter}${process.env.PATH ?? ""}`,
  });
  return { prefix };
}

function directOptions(prefix: string, extra: Parameters<typeof runUpdateCommand>[2] = {}) {
  return {
    probeHost: async () => "unreachable" as const,
    probeInstall: () => autoProbe(prefix),
    registryFetch: registryFetch(),
    telemetryCi: "false",
    currentVersion: FROM,
    stdinIsTTY: false,
    ...extra,
  };
}

async function listen(handler: (req: IncomingMessage, res: ServerResponse) => Promise<void>): Promise<{ url: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void handler(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve()))),
  };
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  return Buffer.concat(chunks).toString("utf8");
}

describe("sf update apply and rollback", () => {
  it("delegates to the Host and does not install", async () => {
    const seen: string[] = [];
    let applyBody: unknown;
    let updates = 0;
    const server = await listen(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      seen.push(`${req.method} ${url.pathname}`);
      if (url.pathname.startsWith("/api/")) {
        expect(req.headers.authorization).toBe(`Bearer ${TOKEN}`);
      }
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (url.pathname === "/livez") {
        send(200, { ok: true, service: "stageflow", status: "live", version: LATEST });
        return;
      }
      if (url.pathname === "/api/update/check") {
        send(200, baseStatus());
        return;
      }
      if (url.pathname === "/api/update/preflight") {
        send(200, {
          version: LATEST,
          ok: true,
          blockers: [],
          warnings: [{ code: "update_hitl_gates_waiting" }],
          backup: { estimatedBytes: 10, freeBytes: 100, requiredBytes: 20 },
        });
        return;
      }
      if (url.pathname === "/api/update/apply") {
        applyBody = JSON.parse(await readBody(req));
        send(202, { updateId: "upd_host", step: "draining", fromVersion: FROM, toVersion: LATEST });
        return;
      }
      if (url.pathname === "/api/update") {
        updates += 1;
        if (updates === 1) {
          send(503, { code: "unavailable" });
          return;
        }
        send(200, baseStatus({
          lastOutcome: {
            updateId: "upd_host",
            status: "succeeded",
            code: null,
            step: "succeeded",
            at: "2026-01-01T00:00:01.000Z",
            fromVersion: FROM,
            toVersion: LATEST,
          },
        }));
        return;
      }
      send(404, {});
    });
    pushEnv({ STAGEFLOW_CONTROL_TOKEN: TOKEN });
    const stdout: string[] = [];
    const stderr: string[] = [];
    try {
      const code = await runUpdateCommand(["--yes", "--json"], (line) => stdout.push(line), {
        probeHost: async () => "up",
        hostBaseUrl: server.url,
        error: (line) => stderr.push(line),
        pollMs: 10,
        followMs: 5000,
      });
      expect(code).toBe(0);
      expect(applyBody).toEqual({ version: LATEST, confirm: LATEST });
      expect(seen).toContain("POST /api/update/apply");
      expect(seen.filter((line) => line.startsWith("GET /api/update")).length).toBeGreaterThan(0);
      expect(stderr.join("\n")).toContain("update_hitl_gates_waiting");
      expect(stderr.join("\n")).toContain("waiting for /livez");
      const body = JSON.parse(stdout.join("\n")) as { outcome?: string; exitCode?: number };
      expect(body.outcome).toBe("succeeded");
      expect(body.exitCode).toBe(0);
      expect(seen.some((line) => line.includes("npm"))).toBe(false);
    } finally {
      await server.close();
    }
  });

  it("prints blockers and does not apply", async () => {
    let applied = false;
    const server = await listen(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const send = (status: number, body: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      if (url.pathname === "/api/update/check") {
        send(200, baseStatus());
        return;
      }
      if (url.pathname === "/api/update/preflight") {
        send(200, {
          version: LATEST,
          ok: false,
          blockers: [{ code: "update_eval_running" }],
          warnings: [],
          backup: { estimatedBytes: 1, freeBytes: 2, requiredBytes: 3 },
        });
        return;
      }
      if (url.pathname === "/api/update/apply") applied = true;
      send(500, {});
    });
    pushEnv({ STAGEFLOW_CONTROL_TOKEN: TOKEN });
    const lines: string[] = [];
    try {
      const code = await runUpdateCommand(["--yes"], (line) => lines.push(line), {
        probeHost: async () => "up",
        hostBaseUrl: server.url,
        error: (line) => lines.push(line),
      });
      expect(code).toBe(1);
      expect(applied).toBe(false);
      expect(lines.join("\n")).toContain("update_eval_running");
    } finally {
      await server.close();
    }
  });

  it("refuses a non-TTY apply without --yes", async () => {
    let applied = false;
    const server = await listen(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/update/apply") applied = true;
      const body = url.pathname === "/api/update/preflight"
        ? { version: LATEST, ok: true, blockers: [], warnings: [], backup: { estimatedBytes: 1, freeBytes: 2, requiredBytes: 3 } }
        : baseStatus();
      res.writeHead(url.pathname === "/api/update/check" || url.pathname === "/api/update/preflight" ? 200 : 500, {
        "content-type": "application/json",
      });
      res.end(JSON.stringify(body));
    });
    pushEnv({ STAGEFLOW_CONTROL_TOKEN: TOKEN });
    const lines: string[] = [];
    try {
      const code = await runUpdateCommand([], (line) => lines.push(line), {
        probeHost: async () => "up",
        hostBaseUrl: server.url,
        stdinIsTTY: false,
        error: (line) => lines.push(line),
        confirm: () => {
          throw new Error("prompted");
        },
      });
      expect(code).toBe(1);
      expect(applied).toBe(false);
      expect(lines.join("\n")).toContain("stdin is not a terminal");
    } finally {
      await server.close();
    }
  });

  it("installs with the fake npm when the Host is down", async () => {
    await withIsolatedHome(async () => {
      resetGlobalStageflowHomeForTests();
      const home = globalStageflowHome();
      mkdirSync(home, { recursive: true });
      const identity = path.join(home, "identity", "consumer-identity.db");
      mkdirSync(path.dirname(identity), { recursive: true });
      const db = new Database(identity);
      db.exec("create table t (x)");
      db.close();
      const { prefix } = installFakeNpm(home, "ok");
      const lines: string[] = [];
      const code = await runUpdateCommand(["--yes"], (line) => lines.push(line), {
        ...directOptions(prefix),
        error: (line) => lines.push(line),
      });
      expect(code).toBe(0);
      const text = lines.join("\n");
      expect(text).toContain("step installing");
      expect(text).toContain("step verifying");
      expect(text).toContain("step succeeded");
      expect(text).not.toContain("step restarting");
      expect(text).toContain("sf ui");
      expect(existsSync(path.join(home, "native-check-ran"))).toBe(true);
      expect(existsSync(path.join(home, "decoy-used"))).toBe(false);
      expect(existsSync(path.join(home, "host.pid"))).toBe(false);
      const versionFile = path.join(prefix, "lib", "node_modules", "stageflow", "dist", "version.txt");
      expect(readFileSync(versionFile, "utf8").trim()).toBe(LATEST);
      const journals = listUpdateJournals(home);
      expect(journals).toHaveLength(1);
      expect(journals[0]?.restart).toBe(false);
      expect(journals[0]?.outcome?.status).toBe("succeeded");
      expect(journals[0]?.backupPath && existsSync(journals[0].backupPath)).toBe(true);
      const archive = gunzipSync(readFileSync(journals[0]?.backupPath ?? ""));
      expect(archive.includes(Buffer.from("identity/consumer-identity.db"))).toBe(true);
      expect(existsSync(path.join(home, "update.lock"))).toBe(false);
    });
  });

  it("refuses a Host-down update while another sf process runs from the install", async () => {
    await withIsolatedHome(async () => {
      resetGlobalStageflowHomeForTests();
      const home = globalStageflowHome();
      mkdirSync(home, { recursive: true });
      const { prefix } = installFakeNpm(home, "ok");
      const lines: string[] = [];
      const code = await runUpdateCommand(["--yes"], (line) => lines.push(line), {
        ...directOptions(prefix),
        error: (line) => lines.push(line),
        readProcessList: () => ({
          ok: true,
          processes: [{ pid: 4242, ppid: 1, command: `node ${prefix}/bin/sf mcp` }],
        }),
      });
      expect(code).toBe(1);
      expect(lines.join("\n")).toContain("pid 4242");
      expect(listUpdateJournals(home)).toHaveLength(0);
      expect(existsSync(path.join(home, "npm-calls.jsonl"))).toBe(false);
    });
  });

  it("restores and reinstalls the previous version when install fails", async () => {
    await withIsolatedHome(async () => {
      resetGlobalStageflowHomeForTests();
      const home = globalStageflowHome();
      mkdirSync(home, { recursive: true });
      const { prefix } = installFakeNpm(home, "fail");
      const code = await runUpdateCommand(["--yes", "--json"], () => {}, {
        ...directOptions(prefix),
        error: () => {},
      });
      expect(code).toBe(13);
      const versionFile = path.join(prefix, "lib", "node_modules", "stageflow", "dist", "version.txt");
      expect(readFileSync(versionFile, "utf8").trim()).toBe(FROM);
      expect(existsSync(path.join(home, "restore-at"))).toBe(true);
      expect(existsSync(path.join(home, "host.pid"))).toBe(false);
      const calls = readFileSync(path.join(home, "npm-calls.jsonl"), "utf8");
      expect(calls).toContain(`stageflow@${LATEST}`);
      expect(calls).toContain(`stageflow@${FROM}`);
      expect(listUpdateJournals(home)[0]?.outcome?.status).toBe("rolled_back");
    });
  });

  it("prints the pinned command and exits 12 without changing anything", async () => {
    await withIsolatedHome(async () => {
      resetGlobalStageflowHomeForTests();
      const home = globalStageflowHome();
      mkdirSync(home, { recursive: true });
      const marker = path.join(home, "npm-calls.jsonl");
      const lines: string[] = [];
      const code = await runUpdateCommand(["--yes"], (line) => lines.push(line), {
        probeHost: async () => "unreachable",
        probeInstall: () => ({
          method: "pnpm-global",
          capability: {
            kind: "command",
            reason: "not_global_install",
            commands: [{ id: "add", text: "pnpm add -g stageflow@<version>" }],
          },
          packageDir: null,
          globalPrefix: null,
        }),
        registryFetch: registryFetch(),
        telemetryCi: "false",
        currentVersion: FROM,
        stdinIsTTY: false,
        error: (line) => lines.push(line),
      });
      expect(code).toBe(12);
      const text = lines.join("\n");
      expect(text).toContain(`pnpm add -g stageflow@${LATEST}`);
      expect(text).not.toContain("<version>");
      expect(existsSync(path.join(home, "updates"))).toBe(false);
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(path.join(home, "update.lock"))).toBe(false);
    });
  });

  it("rolls back the newest update backup with the fake npm", async () => {
    await withIsolatedHome(async () => {
      resetGlobalStageflowHomeForTests();
      const home = globalStageflowHome();
      mkdirSync(home, { recursive: true });
      const { prefix } = installFakeNpm(home, "fail");
      const backup = path.join(home, "previous-backup.bin");
      writeFileSync(backup, "backup-bytes");
      const previousDir = path.join(home, "updates", "upd_previous");
      mkdirSync(previousDir, { recursive: true });
      const now = "2026-01-01T00:00:00.000Z";
      writeFileSync(path.join(previousDir, "journal.json"), `${JSON.stringify({
        updateId: "upd_previous",
        fromVersion: FROM,
        toVersion: LATEST,
        installMethod: "npm-global",
        step: "succeeded",
        launch: { argv: [], cwd: home, mode: "detached" },
        backupPath: backup,
        globalPrefix: prefix,
        updaterPid: null,
        startedAt: now,
        updatedAt: now,
        outcome: { status: "succeeded", code: null, step: "succeeded" },
      })}\n`);
      const lines: string[] = [];
      const code = await runUpdateCommand(["--rollback", "--yes"], (line) => lines.push(line), {
        ...directOptions(prefix),
        error: (line) => lines.push(line),
      });
      expect(code).toBe(0);
      expect(lines.join("\n")).toContain("Runs and changes since");
      expect(readFileSync(path.join(home, "state.db"), "utf8")).toBe("backup-bytes");
      expect(existsSync(path.join(home, "restore-at"))).toBe(true);
      const versionFile = path.join(prefix, "lib", "node_modules", "stageflow", "dist", "version.txt");
      expect(readFileSync(versionFile, "utf8").trim()).toBe(FROM);
      const rollback = listUpdateJournals(home).find((journal) => journal.action === "rollback");
      expect(rollback?.outcome?.status).toBe("rolled_back");
      expect(rollback?.restart).toBe(false);
      const calls = readFileSync(path.join(home, "npm-calls.jsonl"), "utf8");
      expect(calls).toContain(`stageflow@${FROM}`);
      expect(calls).not.toContain(`stageflow@${LATEST}`);

      const again = await runUpdateCommand(["--rollback", "--yes", "--json"], () => {}, {
        ...directOptions(prefix),
        error: () => {},
      });
      expect(again).toBe(1);
      expect(listUpdateJournals(home).filter((journal) => journal.action === "rollback")).toHaveLength(1);
    });
  });

  it("refuses rollback when there is no backup", async () => {
    await withIsolatedHome(async () => {
      resetGlobalStageflowHomeForTests();
      const home = globalStageflowHome();
      mkdirSync(home, { recursive: true });
      const { prefix } = installFakeNpm(home, "ok");
      const lines: string[] = [];
      const code = await runUpdateCommand(["--rollback", "--yes"], (line) => lines.push(line), {
        ...directOptions(prefix),
        error: (line) => lines.push(line),
      });
      expect(code).toBe(1);
      expect(lines.join("\n")).toContain("No update backup");
      expect(existsSync(path.join(home, "npm-calls.jsonl"))).toBe(false);
    });
  });

  it("refuses rollback while a Host is running", async () => {
    const lines: string[] = [];
    const code = await runUpdateCommand(["--rollback", "--yes"], (line) => lines.push(line), {
      probeHost: async () => "up",
      stdinIsTTY: false,
      error: (line) => lines.push(line),
      confirm: () => {
        throw new Error("prompted");
      },
    });
    expect(code).toBe(1);
    expect(lines.join("\n")).toContain("Stop it");
  });

  it("refuses a non-TTY rollback without --yes", async () => {
    await withIsolatedHome(async () => {
      resetGlobalStageflowHomeForTests();
      const home = globalStageflowHome();
      const backupDir = mkdtempSync(path.join(tmpdir(), "sf-rb-"));
      const backup = path.join(backupDir, "backup.bin");
      writeFileSync(backup, "backup-bytes");
      mkdirSync(path.join(home, "updates", "upd_previous"), { recursive: true });
      const now = "2026-01-01T00:00:00.000Z";
      writeFileSync(path.join(home, "updates", "upd_previous", "journal.json"), `${JSON.stringify({
        updateId: "upd_previous",
        fromVersion: FROM,
        toVersion: LATEST,
        installMethod: "npm-global",
        step: "succeeded",
        launch: { argv: [], cwd: home, mode: "detached" },
        backupPath: backup,
        globalPrefix: "/prefix",
        updaterPid: null,
        startedAt: now,
        updatedAt: now,
        outcome: { status: "succeeded", code: null, step: "succeeded" },
      })}\n`);
      const { prefix } = installFakeNpm(home, "ok");
      const lines: string[] = [];
      const code = await runUpdateCommand(["--rollback"], (line) => lines.push(line), {
        ...directOptions(prefix),
        stdinIsTTY: false,
        error: (line) => lines.push(line),
        confirm: () => {
          throw new Error("prompted");
        },
      });
      expect(code).toBe(1);
      expect(lines.join("\n")).toContain("stdin is not a terminal");
      expect(existsSync(path.join(home, "npm-calls.jsonl"))).toBe(false);
    });
  });
});

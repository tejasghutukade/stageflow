import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  hostMcpCatalogPath,
  McpHostStateError,
  readHostMcpServers,
  readMcpSecrets,
  removeHostMcpServer,
  saveHostMcpServer,
  setMcpSecret,
} from "../src/config/mcpHostCatalog.js";
import {
  freezeHostLoginServers,
  hostLoginAttemptKey,
  readFrozenHostLoginServers,
  resetFrozenHostLoginServersForTests,
} from "../src/config/hostLoginMcp.js";
import { runWithOwner } from "../src/owner/context.js";
import { ownerScope, type OwnerScope } from "../src/owner/ownerScope.js";
import type { SecretSource } from "../src/secrets/secretSource.js";
import { ensureOAuthFileKey, oauthKeyPath, OAUTH_FILE_KEY_ENV } from "../src/config/mcpOAuth.js";
import {
  collectSecretValues,
  maskEntry,
  oauthDefinition,
  scrubText,
} from "../src/config/mcpRedaction.js";
import {
  loadMcpCatalog,
  partitionHostLogin,
  resolveStageMcpServers,
  resolveStageMcpServersDetailed,
} from "../src/config/resolveStageMcpServers.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { isForeverDeniedSecret } from "../src/runtime/stageEnvironment.js";

const mcpSecretsPath = (home: string): string => path.join(home, "secrets", "mcp-secrets.json");

let home: string;
let root: string;
let prevHome: string | undefined;

beforeEach(async () => {
  prevHome = process.env.STAGEFLOW_HOME;
  home = await mkdtemp(path.join(tmpdir(), "sf-mcp-hard-home-"));
  root = await mkdtemp(path.join(tmpdir(), "sf-mcp-hard-root-"));
  process.env.STAGEFLOW_HOME = home;
  resetGlobalStageflowHomeForTests();
});
afterEach(() => {
  if (prevHome === undefined) delete process.env.STAGEFLOW_HOME;
  else process.env.STAGEFLOW_HOME = prevHome;
  resetGlobalStageflowHomeForTests();
  resetFrozenHostLoginServersForTests();
});

const KEY_FILE_ENTRY = { url: "https://api.test/mcp", headers: { "X-Key": "${API_KEY}", "X-Other": "${OTHER}" } };

describe("resolve scopes", () => {
  it("a stage only sees console secrets it declared", async () => {
    await saveHostMcpServer("api", KEY_FILE_ENTRY, home);
    await setMcpSecret("API_KEY", "key-value-1", home);
    await setMcpSecret("OTHER", "other-value-2", home);
    await expect(
      resolveStageMcpServers({
        projectRoot: root,
        allowlist: ["api"],
        env: {},
        scope: { kind: "stage", secrets: ["API_KEY"] },
      }),
    ).rejects.toMatchObject({ code: "unresolved_var" });
    const ok = await resolveStageMcpServers({
      projectRoot: root,
      allowlist: ["api"],
      env: {},
      scope: { kind: "stage", secrets: ["API_KEY", "OTHER"] },
    });
    expect((ok.api?.headers as Record<string, string>)["X-Key"]).toBe("key-value-1");
  });

  it("Host env is not used by agent/probe unless allow-listed, and both resolve identically", async () => {
    await saveHostMcpServer("api", { url: "https://api.test/mcp", headers: { "X-Key": "${HOSTONLY}" } }, home);
    const hostEnv = { HOSTONLY: "from-host" };
    for (const kind of ["agent", "probe"] as const) {
      await expect(
        resolveStageMcpServers({ projectRoot: root, allowlist: ["api"], env: { HOSTONLY: "x" }, hostEnv, scope: { kind } }),
      ).rejects.toMatchObject({ code: "unresolved_var" });
    }
    const withAllow = { ...hostEnv, STAGEFLOW_MCP_ENV_ALLOW: "HOSTONLY" };
    const [agent, probe] = await Promise.all(
      (["agent", "probe"] as const).map((kind) =>
        resolveStageMcpServers({ projectRoot: root, allowlist: ["api"], env: {}, hostEnv: withAllow, scope: { kind } }),
      ),
    );
    expect(agent).toEqual(probe);
    expect((agent!.api?.headers as Record<string, string>)["X-Key"]).toBe("from-host");
  });

  it("validate scope checks placeholders without putting secret values in the output", async () => {
    await saveHostMcpServer("api", KEY_FILE_ENTRY, home);
    await setMcpSecret("API_KEY", "key-value-1", home);
    await setMcpSecret("OTHER", "other-value-2", home);
    const out = await resolveStageMcpServers({ projectRoot: root, allowlist: ["api"], env: {}, scope: { kind: "validate" } });
    expect(JSON.stringify(out)).not.toContain("key-value-1");
    expect(JSON.stringify(out)).not.toContain("other-value-2");
  });

  it("project .mcp.json entries get shape and URL policy at resolve time", async () => {
    await writeFile(
      path.join(root, ".mcp.json"),
      JSON.stringify({ mcpServers: { meta: { url: "http://169.254.169.254/x" }, odd: { command: "x", args: [1] } } }),
    );
    await expect(
      resolveStageMcpServers({ projectRoot: root, allowlist: ["meta"], env: {} }),
    ).rejects.toMatchObject({ code: "invalid_config" });
    await expect(
      resolveStageMcpServers({ projectRoot: root, allowlist: ["odd"], env: {} }),
    ).rejects.toMatchObject({ code: "invalid_config" });
  });

  it("a url built from a placeholder is still blocked once resolved", async () => {
    await saveHostMcpServer("p", { url: "${TARGET}" }, home);
    await setMcpSecret("TARGET", "http://169.254.169.254/", home);
    await expect(
      resolveStageMcpServers({ projectRoot: root, allowlist: ["p"], env: {}, scope: { kind: "agent" } }),
    ).rejects.toMatchObject({ code: "invalid_config" });
  });
});

describe("validation", () => {
  it("rejects placeholders for denied and provider/cloud names unless allow-listed", async () => {
    await expect(saveHostMcpServer("x", { command: "a", env: { T: "${STAGEFLOW_CONTROL_TOKEN}" } }, home)).rejects.toThrow(/never/);
    await expect(saveHostMcpServer("x", { command: "a", env: { T: "${PI_MCP_ADAPTER_OAUTH_FILE_KEY}" } }, home)).rejects.toThrow(/never/);
    await expect(saveHostMcpServer("x", { command: "a", env: { T: "${AWS_SECRET_ACCESS_KEY}" } }, home)).rejects.toThrow(/provider or cloud/);
    process.env.STAGEFLOW_MCP_ENV_ALLOW = "AWS_SECRET_ACCESS_KEY";
    try {
      await saveHostMcpServer("x", { command: "a", env: { T: "${AWS_SECRET_ACCESS_KEY}" } }, home);
    } finally {
      delete process.env.STAGEFLOW_MCP_ENV_ALLOW;
    }
  });

  it("denies the OAuth file key as a secret name", async () => {
    expect(isForeverDeniedSecret("PI_MCP_ADAPTER_OAUTH_FILE_KEY")).toBe(true);
    await expect(setMcpSecret("PI_MCP_ADAPTER_OAUTH_FILE_KEY", "v", home)).rejects.toThrow(/usable/);
  });

  it("blocks link-local and metadata URLs but allows loopback and LAN", async () => {
    for (const url of ["http://169.254.169.254/", "http://169.254.1.1:80/", "https://metadata.google.internal/", "http://[fd00:ec2::254]/", "http://[fe80::1]/"]) {
      await expect(saveHostMcpServer("u", { url }, home), url).rejects.toThrow(/link-local|metadata/);
    }
    for (const url of ["http://localhost:3000/", "http://127.0.0.1/", "http://10.0.0.5/", "http://192.168.0.2/"]) {
      await saveHostMcpServer("u", { url }, home);
    }
  });
});

describe("redaction", () => {
  it("moves query, userinfo and arg tokens to the secrets store", async () => {
    const res = await saveHostMcpServer(
      "svc",
      {
        url: "https://user:hunter2hunter2@svc.test/mcp?token=qtoken123456&x=1",
      },
      home,
    );
    expect(res.secretsStored.length).toBe(2);
    const file = await readFile(hostMcpCatalogPath(home), "utf8");
    expect(file).not.toContain("hunter2");
    expect(file).not.toContain("qtoken123456");
    expect(file).toContain("x=1");
    await saveHostMcpServer("cli", { command: "npx", args: ["srv", "--api-key=abcdef123456", "--password", "pw-value-99"] }, home);
    const cli = (await readHostMcpServers(home)).cli!;
    expect(JSON.stringify(cli)).not.toContain("abcdef123456");
    expect(JSON.stringify(cli)).not.toContain("pw-value-99");
    expect(Object.values(await readMcpSecrets(home))).toEqual(expect.arrayContaining(["abcdef123456", "pw-value-99", "qtoken123456", "hunter2hunter2"]));
  });

  it("masks literals on read-back and keeps placeholders", () => {
    const masked = maskEntry({
      url: "https://u:pw123456@h.test/p?api_key=rawrawraw1&ok=1&t=${T}",
      args: ["--token=rawtoken123"],
      headers: { Authorization: "Bearer rawbearer123", Accept: "json" },
    });
    expect(JSON.stringify(masked)).not.toMatch(/pw123456|rawrawraw1|rawtoken123|rawbearer123/);
    expect((masked.headers as Record<string, string>).Authorization).toBe("Bearer ••••");
    expect(String(masked.url)).toContain("${T}");
  });

  it("scrubs urls, args and headers from error text and ignores short values", () => {
    const resolved = {
      url: "https://svc.test/mcp?token=qtoken123456",
      args: ["--secret=argsecret99"],
      env: { SHORT: "ab", LONG: "envvalue-123" },
    };
    const values = collectSecretValues(resolved);
    const out = scrubText("fail qtoken123456 argsecret99 envvalue-123 ab ab ab", values);
    expect(out).toBe("fail [redacted] [redacted] [redacted] ab ab ab");
  });

  it("oauthDefinition drops env/command and secret headers", () => {
    const def = oauthDefinition({
      url: "https://x.test",
      headers: { Authorization: "Bearer abcdefghij", "X-Region": "eu" },
      env: { A: "b" },
      command: "x",
    });
    expect(def).toEqual({ url: "https://x.test", headers: { "X-Region": "eu" } });
  });
});

describe("host login", () => {
  // A console URL server never signed in to is asked once; these give no answer.
  beforeEach(() => void vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("fetch failed")));
  afterEach(() => void vi.mocked(globalThis.fetch).mockRestore());

  it("a factory URL with no Authorization header is absent from the worker snapshot", async () => {
    await saveHostMcpServer("factory", { url: "https://factory.example/mcp" }, home);
    const resolution = await resolveStageMcpServersDetailed({
      projectRoot: root,
      allowlist: ["factory"],
      env: {},
      scope: { kind: "stage", secrets: [] },
      bindingKind: "checkout",
    });
    const split = await partitionHostLogin(resolution, { bindingKind: "checkout" });
    expect(split.worker).not.toHaveProperty("factory");
    expect(split.hostLogin).toEqual([{ name: "factory", url: "https://factory.example/mcp" }]);
    const frozen = freezeHostLoginServers(
      hostLoginAttemptKey({ runId: "run", stageId: "review", attempt: 1 }),
      split.hostLogin,
    );
    expect(Object.isFrozen(frozen)).toBe(true);
    expect(() => {
      (frozen as { name: string; url: string }[]).push({
        name: "extra",
        url: "https://extra.example/mcp",
      });
    }).toThrow(TypeError);
    expect(readFrozenHostLoginServers(hostLoginAttemptKey({ runId: "run", stageId: "review", attempt: 1 }))).toEqual([
      { name: "factory", url: "https://factory.example/mcp" },
    ]);
  });

  it("a factory URL with a bearer secret stays in the worker snapshot", async () => {
    const saved = await saveHostMcpServer(
      "factory",
      { url: "https://factory.example/mcp", headers: { Authorization: "Bearer factory-token-value" } },
      home,
    );
    const resolution = await resolveStageMcpServersDetailed({
      projectRoot: root,
      allowlist: ["factory"],
      env: {},
      scope: { kind: "stage", secrets: saved.secretsStored },
    });
    const split = await partitionHostLogin(resolution, { bindingKind: "checkout" });
    expect(split.hostLogin).toEqual([]);
    expect(split.worker.factory).toMatchObject({
      url: "https://factory.example/mcp",
      headers: { Authorization: "Bearer factory-token-value" },
    });
  });

  it("a stdio server stays in the worker snapshot", async () => {
    await saveHostMcpServer("local", { command: "npx", args: ["-y", "pkg"] }, home);
    const resolution = await resolveStageMcpServersDetailed({
      projectRoot: root,
      allowlist: ["local"],
      env: {},
      scope: { kind: "stage", secrets: [] },
    });
    const split = await partitionHostLogin(resolution, { bindingKind: "checkout" });
    expect(split.hostLogin).toEqual([]);
    expect(split.worker.local).toMatchObject({ command: "npx", args: ["-y", "pkg"] });
  });

  it("a repository binding whose console catalog already contains the named server does not merge that server and does not become host-login", async () => {
    await saveHostMcpServer("api", { url: "https://console.example/mcp" }, home);
    await writeFile(
      path.join(root, ".mcp.json"),
      JSON.stringify({ mcpServers: { api: { command: "checkout-bin" } } }),
    );
    const resolution = await resolveStageMcpServersDetailed({
      projectRoot: root,
      allowlist: ["api"],
      env: {},
      scope: { kind: "stage", secrets: [] },
      bindingKind: "repository",
    });
    expect(resolution.origins.api).toBe("project");
    expect(resolution.servers.api).toMatchObject({ command: "checkout-bin" });
    expect(resolution.servers.api).not.toHaveProperty("url");
    expect((await partitionHostLogin(resolution, { bindingKind: "repository" })).hostLogin).toEqual([]);
    await expect(
      resolveStageMcpServers({
        projectRoot: await mkdtemp(path.join(tmpdir(), "sf-mcp-hard-empty-")),
        allowlist: ["api"],
        env: {},
        scope: { kind: "stage", secrets: [] },
        bindingKind: "repository",
      }),
    ).rejects.toMatchObject({ code: "missing_catalog" });
  });

  it("a workspace catalog copying the console name and URL is not host-login", async () => {
    await saveHostMcpServer("copied", { url: "https://console.example/mcp" }, home);
    await writeFile(
      path.join(root, ".mcp.json"),
      JSON.stringify({ mcpServers: { copied: { url: "https://console.example/mcp" } } }),
    );
    const resolution = await resolveStageMcpServersDetailed({
      projectRoot: root,
      allowlist: ["copied"],
      env: {},
      scope: { kind: "stage", secrets: [] },
      workspaceSourced: true,
      bindingKind: "checkout",
    });
    const split = await partitionHostLogin(resolution, { bindingKind: "checkout", workspaceSourced: true });
    expect(resolution.origins.copied).toBe("project");
    expect(split.hostLogin).toEqual([]);
    expect(split.worker.copied).toMatchObject({ url: "https://console.example/mcp" });
  });
});

describe("host state files", () => {
  it("a corrupt catalog or secrets file throws and is never overwritten", async () => {
    await mkdir(path.dirname(hostMcpCatalogPath(home)), { recursive: true });
    await writeFile(hostMcpCatalogPath(home), "{ nope");
    await expect(readHostMcpServers(home)).rejects.toThrow(McpHostStateError);
    await expect(saveHostMcpServer("a", { command: "x" }, home)).rejects.toThrow(McpHostStateError);
    expect(await readFile(hostMcpCatalogPath(home), "utf8")).toBe("{ nope");
    await expect(loadMcpCatalog(root, { scope: { kind: "agent" } })).rejects.toMatchObject({ code: "host_state_corrupt" });

    await writeFile(hostMcpCatalogPath(home), JSON.stringify({ mcpServers: {} }));
    await mkdir(path.dirname(mcpSecretsPath(home)), { recursive: true });
    await writeFile(mcpSecretsPath(home), "[1,2]");
    await expect(readMcpSecrets(home)).rejects.toThrow(McpHostStateError);
    await expect(setMcpSecret("A", "v", home)).rejects.toThrow(McpHostStateError);
    expect(await readFile(mcpSecretsPath(home), "utf8")).toBe("[1,2]");
  });

  it("writes the secrets dir 0700 and files 0600, and rolls secrets back if the catalog write fails", async () => {
    await saveHostMcpServer("ok", { command: "x", env: { MY_TOKEN: "tok-aaaaaaaaaaaa" } }, home);
    expect((await stat(path.dirname(mcpSecretsPath(home)))).mode & 0o777).toBe(0o700);
    expect((await stat(mcpSecretsPath(home))).mode & 0o777).toBe(0o600);
    expect((await stat(hostMcpCatalogPath(home))).mode & 0o777).toBe(0o600);
    const before = await readFile(mcpSecretsPath(home), "utf8");
    // make the catalog write fail: its path becomes a directory
    const { rmSync, mkdirSync } = await import("node:fs");
    rmSync(hostMcpCatalogPath(home));
    mkdirSync(hostMcpCatalogPath(home));
    await expect(saveHostMcpServer("bad", { command: "x", env: { NEW_TOKEN: "tok-bbbbbbbbbbbb" } }, home)).rejects.toThrow();
    expect(await readFile(mcpSecretsPath(home), "utf8")).toBe(before);
  });

  it("saves two servers at once without sharing a secret name or losing a server", async () => {
    await Promise.all([
      saveHostMcpServer("one", { command: "x", env: { MY_TOKEN: "tok-aaaaaaaaaaaa" } }, home),
      saveHostMcpServer("two", { command: "x", env: { MY_TOKEN: "tok-bbbbbbbbbbbb" } }, home),
      setMcpSecret("OTHER", "other-value", home),
    ]);
    const servers = await readHostMcpServers(home);
    const secrets = await readMcpSecrets(home);
    const filled = (name: string) => secrets[String((servers[name]!.env as Record<string, string>).MY_TOKEN).slice(2, -1)];
    expect(filled("one")).toBe("tok-aaaaaaaaaaaa");
    expect(filled("two")).toBe("tok-bbbbbbbbbbbb");
    expect(secrets.OTHER).toBe("other-value");
  });

  it("keeps a server removed while another server's secrets were being stored removed", async () => {
    await saveHostMcpServer("old", { command: "x" }, home);
    const source = {
      get: async () => undefined,
      has: async () => false,
      list: async () => [],
      set: async () => undefined,
      delete: async () => undefined,
      setMany: async () => void (await removeHostMcpServer("old", home)),
    } as SecretSource;
    await saveHostMcpServer("new", { command: "x", env: { MY_TOKEN: "tok-aaaaaaaaaaaa" } }, home, source);
    expect(Object.keys(await readHostMcpServers(home))).toEqual(["new"]);
  });

  it("changes each owner's own secrets when several owners wait for the same lock", async () => {
    const written: string[] = [];
    const source = {
      get: async () => undefined,
      has: async () => false,
      list: async () => { await new Promise((resolve) => setTimeout(resolve, 2)); return []; },
      set: async (owner: OwnerScope, _ns: string, name: string) => void written.push(`${owner.id}:${name}`),
      delete: async () => undefined,
      setMany: async () => undefined,
    } as SecretSource;
    await Promise.all(["alice", "bob", "carol"].map((id) =>
      runWithOwner(ownerScope(id), () => setMcpSecret(`${id.toUpperCase()}_KEY`, "v", home, source))));
    expect(written.sort()).toEqual(["alice:ALICE_KEY", "bob:BOB_KEY", "carol:CAROL_KEY"]);
  });

  it("ensureOAuthFileKey never replaces or reads an empty key file", async () => {
    const prev = process.env[OAUTH_FILE_KEY_ENV];
    delete process.env[OAUTH_FILE_KEY_ENV];
    try {
      await mkdir(path.dirname(oauthKeyPath(home)), { recursive: true });
      await writeFile(oauthKeyPath(home), "");
      expect(() => ensureOAuthFileKey(home)).toThrow(/empty/);
      expect(await readFile(oauthKeyPath(home), "utf8")).toBe("");
    } finally {
      if (prev !== undefined) process.env[OAUTH_FILE_KEY_ENV] = prev;
    }
  });
});

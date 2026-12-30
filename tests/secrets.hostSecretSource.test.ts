import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  hostMcpCatalogPath,
  readMcpSecrets,
  saveHostMcpServer,
  setMcpSecret,
} from "../src/config/mcpHostCatalog.js";
import { readCursorApiKey } from "../src/agent/cursorProvider.js";
import { resolveStageMcpServers } from "../src/config/resolveStageMcpServers.js";
import { defineSecretSourceConformance } from "../src/conformance/secretSourceConformance.js";
import { REDACTION_SECRETS_FILENAME } from "../src/logging/namedSecrets.js";
import { runWithOwner } from "../src/owner/context.js";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";
import { prepareResumeAttemptHome } from "../src/runtime/resumeAttemptPrep.js";
import { claimSecretSource, hostSecretSource, SECRET_SOURCE_CONFLICT, secretSourceInjected } from "../src/secrets/hostSecretSource.js";
import { MemorySecretSource } from "../src/secrets/memorySecretSource.js";
import { SecretSourceError } from "../src/secrets/secretSource.js";

defineSecretSourceConformance("memory", () => ({ source: new MemorySecretSource(), owner: LOCAL_OWNER }));

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

function claim(source: MemorySecretSource): MemorySecretSource {
  cleanups.push(claimSecretSource(source));
  return source;
}

async function scratch(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "sf-host-secrets-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const asLocal = <T>(run: () => Promise<T>) => runWithOwner(LOCAL_OWNER, run);

describe("the Host's secret source", () => {
  it("keeps a shared source until its last holder releases, and refuses a different one meanwhile", () => {
    const source = new MemorySecretSource();
    const first = claimSecretSource(source);
    const second = claimSecretSource(source);
    try {
      expect(() => claimSecretSource(new MemorySecretSource())).toThrow(SECRET_SOURCE_CONFLICT);
      expect(() => claimSecretSource(undefined)).toThrow(SECRET_SOURCE_CONFLICT);
      first();
      first();
      expect(secretSourceInjected()).toBe(true);
    } finally {
      second();
    }
    expect(secretSourceInjected()).toBe(false);
    const files = claimSecretSource(undefined);
    try {
      expect(() => claimSecretSource(source)).toThrow(SECRET_SOURCE_CONFLICT);
    } finally {
      files();
    }
  });

  it("reduces a failing source to a code, so no value or address escapes", async () => {
    class Failing extends MemorySecretSource {
      override async set(): Promise<void> { throw new Error("PUT https://vault.example/x body=sk-leaked"); }
      override async list(): Promise<string[]> { throw new Error("GET https://vault.example/x"); }
    }
    claim(new Failing());
    const error = await hostSecretSource().set(LOCAL_OWNER, "mcp", "A", "sk-leaked").catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(SecretSourceError);
    expect(String((error as Error).stack)).not.toMatch(/leaked|vault/);
    // The console is told the source failed, not to repair a local file that is not in use.
    const read = await asLocal(() => readMcpSecrets()).catch((cause: unknown) => cause);
    expect(read).toMatchObject({ code: "secret_store_unavailable" });
  });

  it("gives the Cursor key and each owner's own MCP secret from the injected source", async () => {
    const source = claim(new MemorySecretSource());
    const root = await scratch();
    await writeFile(path.join(root, ".mcp.json"), JSON.stringify({
      mcpServers: { crm: { url: "https://crm.example/mcp", headers: { Authorization: "Bearer ${CRM_TOKEN}" } } },
    }));
    await source.set(LOCAL_OWNER, "cursor", "api-key", "cursor-key");
    expect(await readCursorApiKey({}, undefined, LOCAL_OWNER)).toBe("cursor-key");
    for (const id of ["alice", "bob"]) {
      const owner = ownerScope(id);
      await source.set(owner, "mcp", "CRM_TOKEN", `${id}-token`);
      const servers = await runWithOwner(owner, () =>
        resolveStageMcpServers({ projectRoot: root, allowlist: ["crm"], env: {}, scope: { kind: "agent" } }));
      expect(servers.crm).toMatchObject({ headers: { Authorization: `Bearer ${id}-token` } });
    }
  });

  it("undoes the secrets of an MCP server that could not be saved, and writes no secret file", async () => {
    const home = await scratch();
    const source = claim(new MemorySecretSource());
    await asLocal(() => setMcpSecret("KEPT", "kept-value", home));
    mkdirSync(`${hostMcpCatalogPath(home)}`, { recursive: true });
    await expect(asLocal(() => saveHostMcpServer("bad", { command: "x", env: { NEW_TOKEN: "tok-bbbbbbbbbbbb" } }, home))).rejects.toThrow();
    await rm(hostMcpCatalogPath(home), { recursive: true });
    expect(await source.list(LOCAL_OWNER, "mcp")).toEqual(["KEPT"]);

    // A catalog that fails only when it is written: the secrets are stored by then.
    const failing = Object.assign(Object.create(source) as MemorySecretSource, {
      setMany: async (...args: Parameters<MemorySecretSource["setMany"]>) => {
        await source.setMany(...args);
        mkdirSync(hostMcpCatalogPath(home), { recursive: true });
      },
    });
    await expect(asLocal(() => saveHostMcpServer("bad", { command: "x", env: { NEW_TOKEN: "tok-bbbbbbbbbbbb" } }, home, failing))).rejects.toThrow();
    expect(await source.list(LOCAL_OWNER, "mcp")).toEqual(["KEPT"]);
    expect(await readdir(home)).not.toContain("secrets");
  });

  it("leaves no stage worker handoff with secret values in an attempt folder", async () => {
    const workspaceDir = await scratch();
    const prepare = (attempt: number) => asLocal(() => prepareResumeAttemptHome({
      workspaceDir, stageId: "s", attempt, secrets: [{ name: "CONSOLE_KEY" }], hostEnv: {}, home: workspaceDir,
    }));
    await asLocal(() => setMcpSecret("CONSOLE_KEY", "console-secret-value", workspaceDir));
    const local = await prepare(1);
    expect(await readFile(path.join(local.attemptDir, REDACTION_SECRETS_FILENAME), "utf8")).toContain("console-secret-value");
    const source = claim(new MemorySecretSource());
    await source.set(LOCAL_OWNER, "mcp", "CONSOLE_KEY", "console-secret-value");
    expect(await readdir((await prepare(2)).attemptDir)).not.toContain(REDACTION_SECRETS_FILENAME);
  });
});

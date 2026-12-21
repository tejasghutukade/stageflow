import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { LOCAL_OWNER, ownerScope } from "../src/owner/ownerScope.js";
import { createFileSecretSource, ownerSecretsDirName } from "../src/secrets/fileSecretSource.js";
import { defineSecretSourceConformance } from "../src/conformance/secretSourceConformance.js";

defineSecretSourceConformance("file", async () => {
  const credentialRoot = await mkdtemp(path.join(tmpdir(), "sf-secret-source-"));
  return {
    source: createFileSecretSource({ credentialRoot, home: credentialRoot }),
    owner: LOCAL_OWNER,
    credentialRoot,
    dispose: async () => {
      await rm(credentialRoot, { recursive: true, force: true });
    },
  };
});

describe("file secret source files", () => {
  let dir: string;
  beforeEach(async () => { dir = await mkdtemp(path.join(tmpdir(), "sf-secret-files-")); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

  it("writes channels as one compact JSON object, owner-only, in the credential root", async () => {
    const credentialRoot = path.join(dir, "cred");
    const source = createFileSecretSource({ credentialRoot, home: path.join(dir, "home") });
    await source.set(LOCAL_OWNER, "channels", "connection.a.token", "one");
    await source.set(LOCAL_OWNER, "channels", "a2a-caller.x", "digest");
    const file = path.join(credentialRoot, "channel-secrets.json");
    expect(await readFile(file, "utf8")).toBe(JSON.stringify({ "connection.a.token": "one", "a2a-caller.x": "digest" }));
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(credentialRoot)).mode & 0o777).toBe(0o700);
  });

  it("writes identity to identity-secrets.json beside it", async () => {
    const source = createFileSecretSource({ credentialRoot: dir, home: dir });
    await source.set(LOCAL_OWNER, "identity", "credential", "c");
    const file = path.join(dir, "identity-secrets.json");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ credential: "c" });
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await source.list(LOCAL_OWNER, "channels")).toEqual([]);
  });

  it("keeps another owner's channel and identity secrets in a directory named by a digest of its id", async () => {
    const source = createFileSecretSource({ credentialRoot: dir, home: dir });
    const alice = ownerScope("alice");
    await source.set(alice, "channels", "trigger.t.secret", "a-value");
    await source.set(alice, "identity", "credential", "a-cred");
    const ownerDir = path.join(dir, "owners", ownerSecretsDirName(alice));
    expect(ownerSecretsDirName(alice)).toMatch(/^[0-9a-f]{32}$/);
    expect(JSON.parse(await readFile(path.join(ownerDir, "channel-secrets.json"), "utf8"))).toEqual({ "trigger.t.secret": "a-value" });
    expect(JSON.parse(await readFile(path.join(ownerDir, "identity-secrets.json"), "utf8"))).toEqual({ credential: "a-cred" });
    expect(await source.list(LOCAL_OWNER, "channels")).toEqual([]);
    expect(await source.list(ownerScope("bob"), "channels")).toEqual([]);
    await expect(source.set(alice, "mcp", "TOKEN", "v")).rejects.toMatchObject({ code: "SECRET_OWNER_UNSUPPORTED" });
    await expect(source.get(alice, "cursor", "api-key")).rejects.toMatchObject({ code: "SECRET_OWNER_UNSUPPORTED" });
  });

  it("reads a file in the format an earlier release wrote, keeping string values only", async () => {
    await writeFile(path.join(dir, "channel-secrets.json"), JSON.stringify({ "connection.a.token": "old", "a2a-caller.p": "digest", skipped: 3 }), { mode: 0o600 });
    const source = createFileSecretSource({ credentialRoot: dir, home: dir });
    expect(await source.get(LOCAL_OWNER, "channels", "connection.a.token")).toBe("old");
    expect([...await source.list(LOCAL_OWNER, "channels")].sort()).toEqual(["a2a-caller.p", "connection.a.token"]);
    await source.set(LOCAL_OWNER, "channels", "connection.b.token", "new");
    expect(JSON.parse(await readFile(path.join(dir, "channel-secrets.json"), "utf8"))).toEqual({
      "connection.a.token": "old", "a2a-caller.p": "digest", "connection.b.token": "new",
    });
  });

  it("fails closed on a corrupt or oversized file", async () => {
    const file = path.join(dir, "channel-secrets.json");
    const source = createFileSecretSource({ credentialRoot: dir, home: dir });
    await writeFile(file, "{not json");
    await expect(source.get(LOCAL_OWNER, "channels", "x")).rejects.toMatchObject({ code: "SECRET_STORAGE_FAILED" });
    await writeFile(file, "[]");
    await expect(source.list(LOCAL_OWNER, "channels")).rejects.toMatchObject({ code: "SECRET_STORAGE_FAILED" });
    await writeFile(file, JSON.stringify({ big: "x".repeat(1048576) }));
    await expect(source.get(LOCAL_OWNER, "channels", "big")).rejects.toMatchObject({ code: "SECRET_RESOURCE_LIMIT" });
  });

  it("writes mcp as pretty JSON with a trailing newline under <home>/secrets, owner-only", async () => {
    const home = path.join(dir, "home");
    const source = createFileSecretSource({ credentialRoot: path.join(dir, "cred"), home });
    await source.set(LOCAL_OWNER, "mcp", "GITHUB_TOKEN", "ghp_one");
    await source.set(LOCAL_OWNER, "mcp", "OTHER", "two");
    const file = path.join(home, "secrets", "mcp-secrets.json");
    expect(await readFile(file, "utf8")).toBe(`${JSON.stringify({ GITHUB_TOKEN: "ghp_one", OTHER: "two" }, null, 2)}\n`);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    expect((await readdir(path.dirname(file))).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    await expect(stat(path.join(dir, "cred"))).rejects.toThrow();
  });

  it("reads an mcp file an earlier release wrote, keeping valid names with string values only", async () => {
    const file = path.join(dir, "secrets", "mcp-secrets.json");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify({ TOKEN: "old", "bad name": "x", NUM: 3, "1START": "y" }, null, 2)}\n`, { mode: 0o600 });
    const source = createFileSecretSource({ credentialRoot: path.join(dir, "cred"), home: dir });
    expect(await source.list(LOCAL_OWNER, "mcp")).toEqual(["TOKEN"]);
    expect(await source.get(LOCAL_OWNER, "mcp", "TOKEN")).toBe("old");
    await source.set(LOCAL_OWNER, "mcp", "NEXT", "new");
    expect(JSON.parse(await readFile(file, "utf8"))).toEqual({ TOKEN: "old", NEXT: "new" });
  });

  it("applies the mcp name and size rules", async () => {
    const source = createFileSecretSource({ credentialRoot: dir, home: dir });
    for (const [name, value] of [["bad-name", "v"], ["1BAD", "v"], ["A".repeat(129), "v"], ["OK", ""], ["OK", "x".repeat(16 * 1024 + 1)]] as const) {
      await expect(source.set(LOCAL_OWNER, "mcp", name, value)).rejects.toMatchObject({ code: "SECRET_INVALID_INPUT" });
    }
    await source.set(LOCAL_OWNER, "mcp", "A".repeat(128), "x".repeat(16 * 1024));
    await source.set(LOCAL_OWNER, "mcp", "MULTI", "line1\nline2");
    expect(await source.get(LOCAL_OWNER, "mcp", "MULTI")).toBe("line1\nline2");
  });

  it("fails closed on a corrupt mcp file and leaves it alone", async () => {
    const file = path.join(dir, "secrets", "mcp-secrets.json");
    await mkdir(path.dirname(file), { recursive: true });
    const source = createFileSecretSource({ credentialRoot: dir, home: dir });
    for (const body of ["{ not json", "[1,2]", "null"]) {
      await writeFile(file, body);
      await expect(source.list(LOCAL_OWNER, "mcp")).rejects.toMatchObject({ code: "SECRET_STORAGE_FAILED" });
      await expect(source.set(LOCAL_OWNER, "mcp", "TOKEN", "v")).rejects.toMatchObject({ code: "SECRET_STORAGE_FAILED" });
      expect(await readFile(file, "utf8")).toBe(body);
    }
  });

  it("writes the cursor key as the file's text with a trailing newline, owner-only", async () => {
    const source = createFileSecretSource({ credentialRoot: dir, home: path.join(dir, "home") });
    await source.set(LOCAL_OWNER, "cursor", "api-key", "cur_secret");
    const file = path.join(dir, "agent", "cursor-api-key");
    expect(await readFile(file, "utf8")).toBe("cur_secret\n");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
    expect(await source.list(LOCAL_OWNER, "cursor")).toEqual(["api-key"]);
    await source.delete(LOCAL_OWNER, "cursor", "api-key");
    await expect(stat(file)).rejects.toThrow();
    expect(await source.list(LOCAL_OWNER, "cursor")).toEqual([]);
  });

  it("reads a cursor key file however an earlier release or an operator wrote it", async () => {
    const file = path.join(dir, "agent", "cursor-api-key");
    await mkdir(path.dirname(file), { recursive: true });
    const source = createFileSecretSource({ credentialRoot: dir, home: dir });
    for (const [text, expected] of [["key\n", "key"], ["key\r\n", "key"], ["  key  \n", "key"], ["key", "key"], ["\n", undefined], ["", undefined]] as const) {
      await writeFile(file, text);
      expect(await source.get(LOCAL_OWNER, "cursor", "api-key")).toBe(expected);
    }
    expect(await source.get(LOCAL_OWNER, "cursor", "other")).toBeUndefined();
  });

  it("accepts only the api-key name and a single-line value for cursor", async () => {
    const source = createFileSecretSource({ credentialRoot: dir, home: dir });
    for (const [name, value] of [["other", "v"], ["api-key", ""], ["api-key", "a\nb"], ["api-key", "x".repeat(8193)]] as const) {
      await expect(source.set(LOCAL_OWNER, "cursor", name, value)).rejects.toMatchObject({ code: "SECRET_INVALID_INPUT" });
    }
    await expect(stat(path.join(dir, "agent"))).rejects.toThrow();
  });

  it("keeps the four namespaces in separate files", async () => {
    const source = createFileSecretSource({ credentialRoot: path.join(dir, "cred"), home: path.join(dir, "home") });
    await source.set(LOCAL_OWNER, "channels", "k", "c");
    await source.set(LOCAL_OWNER, "identity", "k", "i");
    await source.set(LOCAL_OWNER, "mcp", "K", "m");
    await source.set(LOCAL_OWNER, "cursor", "api-key", "u");
    expect(await source.list(LOCAL_OWNER, "channels")).toEqual(["k"]);
    expect(await source.list(LOCAL_OWNER, "identity")).toEqual(["k"]);
    expect(await source.list(LOCAL_OWNER, "mcp")).toEqual(["K"]);
    expect(await source.list(LOCAL_OWNER, "cursor")).toEqual(["api-key"]);
  });
});

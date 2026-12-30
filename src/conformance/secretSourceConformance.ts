import { chmod } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ownerScope, type OwnerScope } from "../owner/ownerScope.js";
import { SecretSourceError, type SecretSource, type SecretSourceErrorCode } from "../secrets/secretSource.js";

export type SecretSourceFixture = {
  source: SecretSource;
  owner: OwnerScope;
  /** Directory the implementation writes into. Needed to simulate a failing write. */
  credentialRoot?: string;
  dispose?: () => Promise<void>;
};

const NS = "channels" as const;
const VALUE = "sk-conformance-9f3a1c7e";

async function failure(run: Promise<unknown>): Promise<SecretSourceError> {
  try {
    await run;
  } catch (error) {
    expect(error).toBeInstanceOf(SecretSourceError);
    return error as SecretSourceError;
  }
  throw new Error("expected the call to fail");
}

async function expectCode(run: Promise<unknown>, code: SecretSourceErrorCode): Promise<void> {
  const error = await failure(run);
  expect(error.code).toBe(code);
  expect(error.message).toBe(code);
}

export function defineSecretSourceConformance(name: string, makeSource: () => SecretSourceFixture | Promise<SecretSourceFixture>): void {
  describe(`SecretSource conformance: ${name}`, () => {
    let fixture: SecretSourceFixture;
    let source: SecretSource;
    let owner: OwnerScope;

    beforeEach(async () => {
      fixture = await makeSource();
      source = fixture.source;
      owner = fixture.owner;
    });
    afterEach(async () => {
      await fixture.dispose?.();
    });

    it("returns undefined and false for a missing name and an empty list for a new namespace", async () => {
      expect(await source.get(owner, NS, "missing")).toBeUndefined();
      expect(await source.has(owner, NS, "missing")).toBe(false);
      expect(await source.list(owner, NS)).toEqual([]);
    });

    it("round-trips set, get, has and delete", async () => {
      await source.set(owner, NS, "connection.a.token", VALUE);
      expect(await source.get(owner, NS, "connection.a.token")).toBe(VALUE);
      expect(await source.has(owner, NS, "connection.a.token")).toBe(true);
      await source.set(owner, NS, "connection.a.token", "replaced");
      expect(await source.get(owner, NS, "connection.a.token")).toBe("replaced");
      await source.delete(owner, NS, "connection.a.token");
      expect(await source.has(owner, NS, "connection.a.token")).toBe(false);
      await expect(source.delete(owner, NS, "connection.a.token")).resolves.toBeUndefined();
    });

    it("lists names only, never values", async () => {
      await source.set(owner, NS, "one", VALUE);
      await source.set(owner, NS, "two", `${VALUE}-2`);
      const names = await source.list(owner, NS);
      expect([...names].sort()).toEqual(["one", "two"]);
      expect(JSON.stringify(names)).not.toContain(VALUE);
    });

    it("setMany applies sets and deletes together", async () => {
      await source.set(owner, NS, "keep", "k");
      await source.set(owner, NS, "drop", "d");
      await source.setMany(owner, NS, [{ name: "added", value: "a" }, { name: "keep", value: "k2" }, { name: "drop", value: null }]);
      expect(await source.get(owner, NS, "added")).toBe("a");
      expect(await source.get(owner, NS, "keep")).toBe("k2");
      expect(await source.has(owner, NS, "drop")).toBe(false);
    });

    it("setMany with no changes is a no-op", async () => {
      await source.set(owner, NS, "keep", "k");
      await source.setMany(owner, NS, []);
      expect(await source.list(owner, NS)).toEqual(["keep"]);
    });

    it("setMany changes nothing when one entry is invalid", async () => {
      await source.set(owner, NS, "keep", "k");
      await expectCode(
        source.setMany(owner, NS, [{ name: "added", value: "a" }, { name: "keep", value: null }, { name: "bad name", value: VALUE }]),
        "SECRET_INVALID_INPUT",
      );
      expect(await source.get(owner, NS, "keep")).toBe("k");
      expect(await source.has(owner, NS, "added")).toBe(false);
    });

    it("setMany changes nothing when the write fails", async (context) => {
      if (!fixture.credentialRoot || (typeof process.getuid === "function" && process.getuid() === 0)) {
        context.skip();
        return;
      }
      await source.set(owner, NS, "keep", "k");
      await chmod(fixture.credentialRoot, 0o500);
      try {
        await expectCode(
          source.setMany(owner, NS, [{ name: "added", value: VALUE }, { name: "keep", value: "changed" }]),
          "SECRET_STORAGE_FAILED",
        );
      } finally {
        await chmod(fixture.credentialRoot, 0o700);
      }
      expect(await source.get(owner, NS, "keep")).toBe("k");
      expect(await source.has(owner, NS, "added")).toBe(false);
    });

    it.each(["", "bad name", "../x", ".leading", "a".repeat(201)])("rejects the name %j", async (badName) => {
      await expectCode(source.set(owner, NS, badName, "v"), "SECRET_INVALID_INPUT");
      await expectCode(source.setMany(owner, NS, [{ name: badName, value: "v" }]), "SECRET_INVALID_INPUT");
    });

    it.each([
      ["empty", ""],
      ["too long", "x".repeat(8193)],
      ["a line feed", "line\nbreak"],
      ["a carriage return", "line\rbreak"],
      ["a null byte", "nul\0byte"],
    ])("rejects a value that is %s", async (_label, badValue) => {
      await expectCode(source.set(owner, NS, "ok.name", badValue), "SECRET_INVALID_INPUT");
      await expectCode(source.setMany(owner, NS, [{ name: "ok.name", value: badValue }]), "SECRET_INVALID_INPUT");
      expect(await source.has(owner, NS, "ok.name")).toBe(false);
    });

    it("accepts the longest allowed name and value", async () => {
      const name = `a${"b".repeat(199)}`;
      await source.set(owner, NS, name, "x".repeat(8192));
      expect((await source.get(owner, NS, name))?.length).toBe(8192);
    });

    it("keeps an mcp value of several lines and 16 KB whole", async () => {
      const value = "line of a key\n".repeat(1200).slice(0, 16 * 1024);
      await source.set(owner, "mcp", "MCP_KEY", value);
      expect(await source.get(owner, "mcp", "MCP_KEY")).toBe(value);
    });

    it("keeps another owner's secrets apart, or refuses that owner on every method", async () => {
      const other = ownerScope("other");
      const refused = await source.set(other, NS, "x", VALUE).then(
        () => false,
        (error: unknown) => {
          expect(error).toBeInstanceOf(SecretSourceError);
          expect((error as SecretSourceError).code).toBe("SECRET_OWNER_UNSUPPORTED");
          return true;
        },
      );
      if (refused) {
        await expectCode(source.get(other, NS, "x"), "SECRET_OWNER_UNSUPPORTED");
        await expectCode(source.has(other, NS, "x"), "SECRET_OWNER_UNSUPPORTED");
        await expectCode(source.list(other, NS), "SECRET_OWNER_UNSUPPORTED");
        await expectCode(source.delete(other, NS, "x"), "SECRET_OWNER_UNSUPPORTED");
        await expectCode(source.setMany(other, NS, [{ name: "x", value: VALUE }]), "SECRET_OWNER_UNSUPPORTED");
        expect(await source.list(owner, NS)).toEqual([]);
        return;
      }
      await source.set(owner, NS, "mine", "m");
      expect(await source.get(other, NS, "x")).toBe(VALUE);
      expect(await source.list(other, NS)).toEqual(["x"]);
      expect(await source.has(owner, NS, "x")).toBe(false);
      expect(await source.list(owner, NS)).toEqual(["mine"]);
      expect(await source.get(other, NS, "mine")).toBeUndefined();
      await source.setMany(other, NS, [{ name: "x", value: null }]);
      expect(await source.list(other, NS)).toEqual([]);
      expect(await source.get(owner, NS, "mine")).toBe("m");
    });

    it("never puts a value in an error", async () => {
      const failures = [
        await failure(source.set(owner, NS, "bad name", VALUE)),
        await failure(source.set(owner, NS, "ok.name", `${VALUE}\n${VALUE}`)),
        await failure(source.setMany(owner, NS, [{ name: "bad name", value: VALUE }])),
      ];
      for (const error of failures) {
        expect(error.message).toBe(error.code);
        expect(`${error.message} ${error.stack ?? ""} ${JSON.stringify(error)}`).not.toContain(VALUE);
      }
    });
  });
}

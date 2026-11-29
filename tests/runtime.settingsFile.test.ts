import { describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  INVALID_CREDENTIAL_SOURCE_MESSAGE,
  PI_HOME_CREDENTIAL_SOURCE_NOTICE,
  parseCredentialSource,
  readCredentialSourceFromFile,
  readFactorySettings,
  readMaxConcurrentFromContext,
  readMaxConcurrentFromFile,
  writeCredentialSourceToContext,
  writeCredentialSourceToFile,
  writeFactorySettings,
  writeFactorySettingsForContext,
  writeMaxConcurrentToFile,
} from "../src/runtime/settingsFile.js";
import { storeRootFor } from "../src/runstore/paths.js";
import { resolveProjectContext } from "../src/project/resolveProjectContext.js";
import { withIsolatedHome } from "./helpers/projectContext.js";

describe("settingsFile credentialSource", () => {
  it("writes sf_owned and reads it back", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-settings-cs-"));
    writeCredentialSourceToFile(root, "sf_owned");
    expect(readCredentialSourceFromFile(root)).toBe("sf_owned");
  });

  it("preserves maxConcurrent when writing credentialSource", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-settings-preserve-mc-"));
    writeMaxConcurrentToFile(root, 4);
    writeCredentialSourceToFile(root, "sf_owned");
    expect(readMaxConcurrentFromFile(root)).toBe(4);
    expect(readCredentialSourceFromFile(root)).toBe("sf_owned");
  });

  it("migrates pi_home on disk to sf_owned with one notice", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-settings-legacy-pi-"));
    const settingsPath = path.join(storeRootFor(root), "settings.json");
    await mkdir(storeRootFor(root), { recursive: true });
    await writeFile(
      settingsPath,
      `${JSON.stringify({ credentialSource: "pi_home", maxConcurrent: 2 }, null, 2)}\n`,
    );
    const notices: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((msg: unknown) => {
      notices.push(String(msg));
    });
    try {
      expect(readCredentialSourceFromFile(root)).toBe("sf_owned");
      expect(readCredentialSourceFromFile(root)).toBe("sf_owned");
      expect(readMaxConcurrentFromFile(root)).toBe(2);
      expect(parseCredentialSource("pi_home")).toBeUndefined();
      expect(JSON.parse(await readFile(settingsPath, "utf8"))).toEqual({
        maxConcurrent: 2,
        credentialSource: "sf_owned",
      });
      expect(notices).toEqual([PI_HOME_CREDENTIAL_SOURCE_NOTICE]);
    } finally {
      spy.mockRestore();
    }
  });

  it("preserves credentialSource when writing maxConcurrent", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-settings-preserve-cs-"));
    writeCredentialSourceToFile(root, "sf_owned");
    writeMaxConcurrentToFile(root, 2);
    expect(readCredentialSourceFromFile(root)).toBe("sf_owned");
    expect(readMaxConcurrentFromFile(root)).toBe(2);
  });

  it("treats invalid credentialSource on disk as unset", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-settings-invalid-"));
    await mkdir(storeRootFor(root), { recursive: true });
    await writeFile(
      path.join(storeRootFor(root), "settings.json"),
      `${JSON.stringify({ credentialSource: "ambient_env", maxConcurrent: 3 }, null, 2)}\n`,
    );
    const settings = readFactorySettings(root);
    expect(settings.credentialSource).toBeUndefined();
    expect(settings.maxConcurrent).toBe(3);
    expect(parseCredentialSource("nope")).toBeUndefined();
  });

  it("rejects invalid credentialSource on write", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-settings-reject-"));
    expect(() =>
      writeFactorySettings(root, {
        credentialSource: "ambient_env" as "sf_owned",
      }),
    ).toThrow(INVALID_CREDENTIAL_SOURCE_MESSAGE);
  });

  it("does not store secrets in settings.json", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-settings-no-secrets-"));
    writeFactorySettings(root, {
      maxConcurrent: 1,
      credentialSource: "sf_owned",
    });
    const raw = await readFile(
      path.join(storeRootFor(root), "settings.json"),
      "utf8",
    );
    expect(JSON.parse(raw)).toEqual({
      maxConcurrent: 1,
      credentialSource: "sf_owned",
    });
    expect(raw).not.toMatch(/api[_-]?key|sk-|token/i);
  });

  it("non-git context reads settings from global home only", async () => {
    await withIsolatedHome(async (home) => {
      const outside = path.join(home, "workspace");
      await mkdir(outside, { recursive: true });
      const ctx = resolveProjectContext(outside);
      writeFactorySettingsForContext(ctx, { maxConcurrent: 5 });
      expect(readMaxConcurrentFromContext(ctx)).toBe(5);
    });
  });
});

describe("settingsFile keeps the update check setting", () => {
  it("does not turn update checks back on when another setting is saved", async () => {
    await withIsolatedHome(async (home) => {
      const outside = path.join(home, "workspace");
      await mkdir(outside, { recursive: true });
      const ctx = resolveProjectContext(outside);
      const { globalSettingsFilePath } = await import("../src/runtime/settingsFile.js");
      const { writeUpdateCheckEnabled, readUpdateCheckEnabledFromFile } = await import("../src/update/updateSettings.js");
      writeUpdateCheckEnabled(globalSettingsFilePath(), false);
      writeFactorySettingsForContext(ctx, { maxConcurrent: 3 });
      expect(readUpdateCheckEnabledFromFile(globalSettingsFilePath())).toBe(false);
      const raw = JSON.parse(await readFile(globalSettingsFilePath(), "utf8")) as Record<string, unknown>;
      expect(raw.maxConcurrent).toBe(3);
    });
  });
});

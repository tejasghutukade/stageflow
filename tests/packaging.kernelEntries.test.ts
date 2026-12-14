import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "..");
const tsxCli = path.join(repoRoot, "node_modules", "tsx", "dist", "cli.mjs");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(abs);
    return entry.name.endsWith(".ts") ? [abs] : [];
  });
}

describe("kernel and conformance entries", () => {
  it("exports both subpaths from the package", () => {
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as {
      exports: Record<string, { types: string; import: string }>;
      peerDependencies?: Record<string, string>;
      peerDependenciesMeta?: Record<string, { optional?: boolean }>;
    };
    expect(pkg.exports["./kernel"]).toEqual({
      types: "./dist/kernel/index.d.ts",
      import: "./dist/kernel/index.js",
    });
    expect(pkg.exports["./conformance"]).toEqual({
      types: "./dist/conformance/index.d.ts",
      import: "./dist/conformance/index.js",
    });
    expect(pkg.exports["./host"]).toEqual({
      types: "./dist/host/index.d.ts",
      import: "./dist/host/index.js",
    });
    expect(pkg.peerDependencies?.vitest).toBeDefined();
    expect(pkg.peerDependenciesMeta?.vitest?.optional).toBe(true);
  });

  it("imports vitest only from src/conformance", () => {
    const src = path.join(repoRoot, "src");
    const conformance = path.join(src, "conformance") + path.sep;
    const offenders = sourceFiles(src)
      .filter((file) => !file.startsWith(conformance))
      .filter((file) => /from\s+["']vitest(\/[^"']*)?["']|import\(\s*["']vitest/.test(readFileSync(file, "utf8")))
      .map((file) => path.relative(repoRoot, file));
    expect(offenders).toEqual([]);
  });

  // A library consumer has no CLI or Host startup to set OpenUI's opt-out.
  function importInCleanEnv(entries: string[]): { openui: string | null; dnt: string | null } {
    const dir = mkdtempSync(path.join(tmpdir(), "sf-entries-"));
    try {
      const script = path.join(dir, "import-entries.mts");
      const imports = entries
        .map((entry) => `await import(${JSON.stringify(pathToFileURL(path.join(repoRoot, "src", entry)).href)});`)
        .join("\n");
      writeFileSync(
        script,
        `${imports}\nconsole.log(JSON.stringify({ openui: process.env.OPENUI_TELEMETRY_DISABLED ?? null, dnt: process.env.DO_NOT_TRACK ?? null }));\n`,
      );
      const env = { ...process.env };
      delete env.OPENUI_TELEMETRY_DISABLED;
      delete env.OPENUI_RUNTIME_TELEMETRY_ENABLED;
      delete env.DO_NOT_TRACK;
      const result = spawnSync(process.execPath, [tsxCli, script], { cwd: repoRoot, env, encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      return JSON.parse(result.stdout.trim().split("\n").at(-1)!) as { openui: string | null; dnt: string | null };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("imports the kernel and conformance entries without the OpenUI opt-out set, and leaves DO_NOT_TRACK alone", () => {
    expect(importInCleanEnv(["kernel/index.ts", "conformance/index.ts"])).toEqual({ openui: "1", dnt: null });
  }, 120_000);

  it("imports the package root without the OpenUI opt-out set", () => {
    expect(importInCleanEnv(["index.ts"]).openui).toBe("1");
  }, 120_000);

  it("imports the host entry without the OpenUI opt-out set", () => {
    expect(importInCleanEnv(["host/index.ts"]).openui).toBe("1");
  }, 120_000);
});

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(import.meta.dirname, "..");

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
});

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { callsModelRuntimeCreate, findModelRuntimeCreateFiles } from "./helpers/modelRuntimeScan.js";
import {
  findRestrictedImports,
  type BoundaryRule,
  type RestrictedImport,
} from "./helpers/importScan.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const allowlistPath = path.join(repoRoot, "tests/architecture/boundaries.allowlist.json");
const allowlistFile = "tests/architecture/boundaries.allowlist.json";

const RULES = ["sqlite", "child_process", "fs", "model_runtime"] as const satisfies readonly BoundaryRule[];

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".mjs", ".js"]);

type Allowlist = Record<BoundaryRule, string[]>;

function repoRelative(abs: string): string {
  return path.posix.join(...path.relative(repoRoot, abs).split(path.sep));
}

function permanentlyAllowed(rule: BoundaryRule, file: string): boolean {
  if (rule === "model_runtime") return file === "src/models/localModelAccess.ts";
  return rule === "sqlite" && file.startsWith("src/runstore/sqlite/");
}

function walkSrc(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...walkSrc(abs));
      continue;
    }
    if (!entry.isFile()) continue;
    if (entry.name.endsWith(".d.ts")) continue;
    if (!SOURCE_EXTENSIONS.has(path.extname(entry.name))) continue;
    found.push(abs);
  }
  return found;
}

function scanSrc(): Map<string, RestrictedImport[]> {
  const importsByFile = new Map<string, RestrictedImport[]>();
  for (const abs of walkSrc(path.join(repoRoot, "src"))) {
    const rel = repoRelative(abs);
    const hits = findRestrictedImports(readFileSync(abs, "utf8"), rel);
    if (hits.length > 0) importsByFile.set(rel, hits);
  }
  for (const abs of findModelRuntimeCreateFiles(walkSrc(path.join(repoRoot, "src")))) {
    const rel = repoRelative(abs);
    importsByFile.set(rel, [
      ...(importsByFile.get(rel) ?? []),
      { rule: "model_runtime", specifier: "ModelRuntime.create" },
    ]);
  }
  return importsByFile;
}

function readAllowlist(): Allowlist {
  return JSON.parse(readFileSync(allowlistPath, "utf8")) as Allowlist;
}

function violationLines(
  importsByFile: Map<string, RestrictedImport[]>,
  allowlist: Allowlist,
  fileExists: (file: string) => boolean,
): string[] {
  const lines: string[] = [];
  for (const rule of RULES) {
    const listed = allowlist[rule];
    if (!Array.isArray(listed)) {
      lines.push(`${allowlistFile} is missing "${rule}".`);
      continue;
    }
    const sorted = [...listed].sort();
    if (listed.some((item, index) => item !== sorted[index])) {
      lines.push(`${allowlistFile} "${rule}" is not sorted.`);
    }
    const seen = new Set<string>();
    for (const item of listed) {
      if (seen.has(item)) {
        lines.push(
          `${allowlistFile} "${rule}" contains a duplicate "${item}". Remove the duplicate.`,
        );
        continue;
      }
      seen.add(item);
      if (!fileExists(item)) {
        lines.push(
          `${item} is allowlisted under "${rule}" but does not exist. Remove it from the allowlist.`,
        );
        continue;
      }
      const hits = importsByFile.get(item) ?? [];
      if (!hits.some((hit) => hit.rule === rule)) {
        lines.push(
          `${item} is allowlisted under "${rule}" but no longer imports it. Remove it from the allowlist.`,
        );
      }
    }
  }
  const unexpected: string[] = [];
  for (const [file, hits] of importsByFile) {
    for (const hit of hits) {
      if (permanentlyAllowed(hit.rule, file)) continue;
      const listed = allowlist[hit.rule];
      if (Array.isArray(listed) && listed.includes(file)) continue;
      unexpected.push(
        `${file} imports "${hit.specifier}" (rule ${hit.rule}). ${
          hit.rule === "model_runtime"
            ? "Open Pi's model runtime through ModelAccess.openModelRuntime."
            : `Use an interface, or if this file is an adapter, add "${file}" to ${allowlistFile} under "${hit.rule}" and explain why in the PR.`
        }`,
      );
    }
  }
  unexpected.sort();
  lines.push(...unexpected);
  return lines;
}

describe("findRestrictedImports", () => {
  it.each([
    [`import Database from "better-sqlite3";\n`, "better-sqlite3", "sqlite"],
    [`import type Database from "better-sqlite3";\n`, "better-sqlite3", "sqlite"],
    [`import { readFileSync } from "node:fs";\n`, "node:fs", "fs"],
    [`import * as fs from "fs";\n`, "fs", "fs"],
    [`export { x } from "node:fs/promises";\n`, "node:fs/promises", "fs"],
    [`const { readFile } = await import("node:fs/promises");\n`, "node:fs/promises", "fs"],
    [`const mod = await import("better-sqlite3");\n`, "better-sqlite3", "sqlite"],
    [
      `private readonly connection: import("better-sqlite3").Database | undefined;\n`,
      "better-sqlite3",
      "sqlite",
    ],
    [`const cp = require("node:child_process");\n`, "node:child_process", "child_process"],
    [`import { spawn } from "child_process";\n`, "child_process", "child_process"],
    [`import { DatabaseSync } from "node:sqlite";\n`, "node:sqlite", "sqlite"],
    [`import { readFile } from "fs/promises";\n`, "fs/promises", "fs"],
    [`import "node:fs";\n`, "node:fs", "fs"],
  ] as const)("detects %s", (source, specifier, rule) => {
    expect(findRestrictedImports(source, "sample.ts")).toEqual([{ rule, specifier }]);
  });

  it("ignores comments, ordinary strings, and lookalike module names", () => {
    const source = [
      `// import { x } from "node:fs"`,
      `const skipped = "better-sqlite3";`,
      `import fse from "fsevents";`,
      `import extra from "node:fs-extra";`,
      `import fsx from "node:fsx";`,
      `obj.require("node:fs");`,
      `const re = /import\\("node:fs"\\)/;`,
      "const text = `import(\"node:child_process\")`;",
      "",
    ].join("\n");
    expect(findRestrictedImports(source, "sample.ts")).toEqual([]);
  });

  it("still sees an import that follows a regex or a template", () => {
    const source = [
      `const re = /\\//;`,
      "const text = `kept ${1} import(\"fs\")`;",
      `import { readFile } from "node:fs/promises";`,
      "",
    ].join("\n");
    expect(findRestrictedImports(source, "sample.ts")).toEqual([
      { rule: "fs", specifier: "node:fs/promises" },
    ]);
  });

  it("detects the known import sites on this tree", () => {
    const cases = [
      ["src/cli.ts", "better-sqlite3"],
      ["src/runtime/runManager.ts", "better-sqlite3"],
      ["src/runstore/sqlite/a2aStore.ts", "better-sqlite3"],
      ["src/config/validateCatalog.ts", "node:fs/promises"],
      ["src/a2a/legacyArtifactFile.ts", "node:fs/promises"],
    ] as const;
    for (const [file, specifier] of cases) {
      const source = readFileSync(path.join(repoRoot, file), "utf8");
      expect(findRestrictedImports(source, file).some((hit) => hit.specifier === specifier)).toBe(true);
    }
  });
});

describe("callsModelRuntimeCreate", () => {
  it("detects the call expression", () => {
    expect(callsModelRuntimeCreate(`const r = await ModelRuntime.create({ authPath });\n`, "a.ts")).toBe(true);
  });

  it("ignores comments, strings, types and other receivers", () => {
    const source = [
      `// ModelRuntime.create({})`,
      `const text = "ModelRuntime.create(x)";`,
      `type Made = Awaited<ReturnType<typeof ModelRuntime.create>>;`,
      `Other.create({});`,
      "",
    ].join("\n");
    expect(callsModelRuntimeCreate(source, "b.ts")).toBe(false);
  });
});

describe("architecture boundaries", () => {
  it("matches the committed allowlist", () => {
    const problems = violationLines(scanSrc(), readAllowlist(), (file) => {
      const abs = path.join(repoRoot, ...file.split("/"));
      try {
        return statSync(abs).isFile();
      } catch {
        return false;
      }
    });
    expect(problems, problems.join("\n")).toEqual([]);
  }, 120_000);

  it("reports a new import, a stale entry, a missing file, and a bad list", () => {
    const importsByFile = new Map<string, RestrictedImport[]>([
      ["src/keep.ts", [{ rule: "fs", specifier: "node:fs" }]],
      ["src/listed-sqlite.ts", [{ rule: "sqlite", specifier: "better-sqlite3" }]],
      ["src/dup.ts", [{ rule: "child_process", specifier: "child_process" }]],
      ["src/new.ts", [{ rule: "child_process", specifier: "node:child_process" }]],
    ]);
    const allowlist: Allowlist = {
      sqlite: ["src/missing.ts", "src/listed-sqlite.ts"],
      child_process: ["src/dup.ts", "src/dup.ts"],
      fs: ["src/keep.ts", "src/old.ts"],
      model_runtime: [],
    };
    const exists = (file: string) => file !== "src/missing.ts";
    expect(violationLines(importsByFile, allowlist, exists)).toEqual([
      `tests/architecture/boundaries.allowlist.json "sqlite" is not sorted.`,
      `src/missing.ts is allowlisted under "sqlite" but does not exist. Remove it from the allowlist.`,
      `tests/architecture/boundaries.allowlist.json "child_process" contains a duplicate "src/dup.ts". Remove the duplicate.`,
      `src/old.ts is allowlisted under "fs" but no longer imports it. Remove it from the allowlist.`,
      `src/new.ts imports "node:child_process" (rule child_process). Use an interface, or if this file is an adapter, add "src/new.ts" to tests/architecture/boundaries.allowlist.json under "child_process" and explain why in the PR.`,
    ]);
  });
});

import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  findModuleState,
  findModuleStateInFiles,
  type ModuleStateHit,
} from "./helpers/moduleStateScan.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const allowlistPath = path.join(repoRoot, "tests/architecture/moduleState.allowlist.json");
const allowlistFile = "tests/architecture/moduleState.allowlist.json";

const REASON_CODES = [
  "static-registry",
  "host-constant",
  "path-lock",
  "module-import",
  "run-keyed",
  "test-only",
] as const;
type ReasonCode = (typeof REASON_CODES)[number];

type Allowlist = Record<string, Record<string, ReasonCode>>;

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".mts", ".cts", ".mjs", ".js"]);

function repoRelative(abs: string): string {
  return path.posix.join(...path.relative(repoRoot, abs).split(path.sep));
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

function readAllowlist(): Allowlist {
  return JSON.parse(readFileSync(allowlistPath, "utf8")) as Allowlist;
}

function scanSrc(): Map<string, Set<string>> {
  const absPaths = walkSrc(path.join(repoRoot, "src"));
  const byAbs = findModuleStateInFiles(absPaths);
  const namesByFile = new Map<string, Set<string>>();
  for (const [abs, hits] of byAbs) {
    const rel = repoRelative(abs);
    const set = namesByFile.get(rel) ?? new Set<string>();
    for (const hit of hits) set.add(hit.name);
    namesByFile.set(rel, set);
  }
  return namesByFile;
}

function sortedObjectKeys(obj: Record<string, unknown>): string[] {
  return Object.keys(obj).sort();
}

function reasonList(): string {
  return REASON_CODES.join(", ");
}

function violationLines(
  namesByFile: Map<string, Set<string>>,
  allowlist: Allowlist,
  fileExists: (file: string) => boolean,
): string[] {
  const lines: string[] = [];
  const pathKeys = Object.keys(allowlist);
  const sortedPaths = [...pathKeys].sort();
  if (pathKeys.some((key, index) => key !== sortedPaths[index])) {
    lines.push(`${allowlistFile} paths are not sorted.`);
  }

  for (const file of sortedPaths) {
    const vars = allowlist[file];
    if (vars === undefined || typeof vars !== "object" || Array.isArray(vars)) {
      lines.push(`${allowlistFile} entry for "${file}" must be an object of name → reason.`);
      continue;
    }
    if (!fileExists(file)) {
      lines.push(
        `${file} is allowlisted for module state but does not exist. Remove it from the allowlist.`,
      );
      continue;
    }
    const varKeys = Object.keys(vars);
    const sortedVars = [...varKeys].sort();
    if (varKeys.some((key, index) => key !== sortedVars[index])) {
      lines.push(`${allowlistFile} "${file}" names are not sorted.`);
    }
    const seen = namesByFile.get(file) ?? new Set<string>();
    for (const name of sortedVars) {
      const reason = vars[name];
      if (!REASON_CODES.includes(reason as ReasonCode)) {
        lines.push(
          `${allowlistFile} "${file}"."${name}" has unknown reason "${String(reason)}". Use ${reasonList()}.`,
        );
      }
      if (!seen.has(name)) {
        lines.push(
          `${file} is allowlisted for module state "${name}" but that name no longer exists. Remove it from the allowlist.`,
        );
      }
    }
  }

  const unexpected: string[] = [];
  for (const [file, names] of namesByFile) {
    const listed = allowlist[file] ?? {};
    for (const name of [...names].sort()) {
      if (listed[name] !== undefined) continue;
      unexpected.push(
        `${file} has module-level state "${name}". Move owner data into a Host-owned object, or if this state is allowed, add "${name}" under "${file}" in ${allowlistFile} with one of: ${reasonList()}.`,
      );
    }
  }
  lines.push(...unexpected);
  return lines;
}

describe("findModuleState", () => {
  it.each([
    [`let cache = 0;\n`, "cache"],
    [`let viewerInFlight;\n`, "viewerInFlight"],
    [`var cache = 0;\n`, "cache"],
    [`const cache = new Map();\n`, "cache"],
    [`const cache = new Set();\n`, "cache"],
    [`const cache = new WeakMap();\n`, "cache"],
    [`const cache = new WeakSet();\n`, "cache"],
    [`const cache = [];\n`, "cache"],
    [`const cache = {};\n`, "cache"],
    [`export let cache = 0;\n`, "cache"],
    [`export const cache = new Map();\n`, "cache"],
    [`const cache = new Map() as Map<string, number>;\n`, "cache"],
    [`const cache = (new Map());\n`, "cache"],
  ] as const)("detects %s", (source, name) => {
    expect(findModuleState(source, "sample.ts").map((h) => h.name)).toEqual([name]);
  });

  it.each([
    [`let { cache } = make();\n`, ["cache"]],
    [`let { a, b: renamed } = make();\n`, ["a", "renamed"]],
    [`var [first, second] = make();\n`, ["first", "second"]],
    [`let { outer: { inner }, ...rest } = make();\n`, ["inner", "rest"]],
  ] as const)("detects destructured names in %s", (source, names) => {
    expect(findModuleState(source, "sample.ts").map((h) => h.name)).toEqual(names);
  });

  it("does not flag a destructured const or a destructuring inside a function", () => {
    const source = [`const { a } = make();`, `function f() { let { b } = make(); }`, ""].join("\n");
    expect(findModuleState(source, "sample.ts")).toEqual([]);
  });

  it("does not flag UPPER_SNAKE_CASE const collections", () => {
    const source = [
      `const READ_ONLY_BUILTINS = new Set(["a"]);`,
      `const EMPTY = [];`,
      `const EMPTY_OBJ = {};`,
      "",
    ].join("\n");
    expect(findModuleState(source, "sample.ts")).toEqual([]);
  });

  it("does not flag a Map inside a function", () => {
    const source = [`function f() { const cache = new Map(); }`, `const ok = 1;`, ""].join("\n");
    expect(findModuleState(source, "sample.ts")).toEqual([]);
  });

  it("does not flag ordinary const values", () => {
    const source = [`const x = 1;`, `const y = "hi";`, `const z = { a: 1 };`, ""].join("\n");
    expect(findModuleState(source, "sample.ts")).toEqual([]);
  });

  it("records line numbers", () => {
    const source = [`const a = 1;`, `let cache = 0;`, `const bags = new Map();`, ""].join("\n");
    expect(findModuleState(source, "sample.ts")).toEqual([
      { name: "cache", line: 2 },
      { name: "bags", line: 3 },
    ] satisfies ModuleStateHit[]);
  });
});

describe("architecture module state", () => {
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

  it("reports a new entry, a stale entry, a missing file, unsorted keys, and a bad reason", () => {
    const namesByFile = new Map<string, Set<string>>([
      ["src/keep.ts", new Set(["packageDirChains"])],
      ["src/new.ts", new Set(["cache"])],
      ["src/reason.ts", new Set(["foo"])],
    ]);
    const unsorted: Allowlist = {
      "src/reason.ts": { foo: "not-a-reason" as ReasonCode },
      "src/missing.ts": { held: "host-constant" },
      "src/keep.ts": { zOld: "path-lock", packageDirChains: "path-lock" },
    };
    const exists = (file: string) => file !== "src/missing.ts";
    expect(violationLines(namesByFile, unsorted, exists)).toEqual([
      `${allowlistFile} paths are not sorted.`,
      `${allowlistFile} "src/keep.ts" names are not sorted.`,
      `src/keep.ts is allowlisted for module state "zOld" but that name no longer exists. Remove it from the allowlist.`,
      `src/missing.ts is allowlisted for module state but does not exist. Remove it from the allowlist.`,
      `${allowlistFile} "src/reason.ts"."foo" has unknown reason "not-a-reason". Use ${reasonList()}.`,
      `src/new.ts has module-level state "cache". Move owner data into a Host-owned object, or if this state is allowed, add "cache" under "src/new.ts" in ${allowlistFile} with one of: ${reasonList()}.`,
    ]);
  });

  it("keep allowlist path keys sorted in the committed file", () => {
    const allowlist = readAllowlist();
    expect(Object.keys(allowlist)).toEqual(sortedObjectKeys(allowlist));
    for (const file of Object.keys(allowlist)) {
      expect(Object.keys(allowlist[file]!)).toEqual(sortedObjectKeys(allowlist[file]!));
    }
  });
});

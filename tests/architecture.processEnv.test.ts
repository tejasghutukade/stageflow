import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  findProcessEnvWrites,
  findProcessEnvWritesInFiles,
  type ProcessEnvWrite,
} from "./helpers/envWriteScan.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const allowlistPath = path.join(repoRoot, "tests/architecture/processEnv.allowlist.json");
const allowlistFile = "tests/architecture/processEnv.allowlist.json";

const REASON_CODES = ["host-constant", "worker-only", "library-env", "test-only"] as const;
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
  const byAbs = findProcessEnvWritesInFiles(absPaths);
  const variablesByFile = new Map<string, Set<string>>();
  for (const [abs, writes] of byAbs) {
    const rel = repoRelative(abs);
    const set = variablesByFile.get(rel) ?? new Set<string>();
    for (const write of writes) set.add(write.variable);
    variablesByFile.set(rel, set);
  }
  return variablesByFile;
}

function sortedObjectKeys(obj: Record<string, unknown>): string[] {
  return Object.keys(obj).sort();
}

function violationLines(
  variablesByFile: Map<string, Set<string>>,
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
      lines.push(`${allowlistFile} entry for "${file}" must be an object of variable → reason.`);
      continue;
    }
    if (!fileExists(file)) {
      lines.push(
        `${file} is allowlisted for process.env writes but does not exist. Remove it from the allowlist.`,
      );
      continue;
    }
    const varKeys = Object.keys(vars);
    const sortedVars = [...varKeys].sort();
    if (varKeys.some((key, index) => key !== sortedVars[index])) {
      lines.push(`${allowlistFile} "${file}" variables are not sorted.`);
    }
    const seen = variablesByFile.get(file) ?? new Set<string>();
    for (const variable of sortedVars) {
      const reason = vars[variable];
      if (!REASON_CODES.includes(reason as ReasonCode)) {
        lines.push(
          `${allowlistFile} "${file}"."${variable}" has unknown reason "${String(reason)}". Use host-constant, worker-only, library-env, or test-only.`,
        );
      }
      if (!seen.has(variable)) {
        lines.push(
          `${file} is allowlisted for process.env["${variable}"] but no longer writes it. Remove it from the allowlist.`,
        );
      }
    }
  }

  const unexpected: string[] = [];
  for (const [file, variables] of variablesByFile) {
    const listed = allowlist[file] ?? {};
    for (const variable of [...variables].sort()) {
      if (listed[variable] !== undefined) continue;
      unexpected.push(
        `${file} writes process.env["${variable}"]. Pass the value as an argument or in a child process's env, or if this write is a Host-wide constant, worker-only flag, library-env, or test-only helper, add "${variable}" under "${file}" in ${allowlistFile}.`,
      );
    }
  }
  lines.push(...unexpected);
  return lines;
}

describe("findProcessEnvWrites", () => {
  it.each([
    [`process.env.FOO = "x";\n`, "FOO"],
    [`process.env["FOO"] = "x";\n`, "FOO"],
    [`process.env[FOO_ENV] = "x";\n`, "FOO_ENV"],
    [`process.env.FOO ??= "x";\n`, "FOO"],
    [`process.env.FOO ||= "x";\n`, "FOO"],
    [`delete process.env.FOO;\n`, "FOO"],
    [`delete process.env[FOO_ENV];\n`, "FOO_ENV"],
    [`Object.assign(process.env, { FOO: "x" });\n`, "*"],
  ] as const)("detects %s", (source, variable) => {
    expect(findProcessEnvWrites(source, "sample.ts").map((w) => w.variable)).toEqual([variable]);
  });

  it("ignores reads, other env objects, comments, and strings", () => {
    const source = [
      `const x = process.env.FOO;`,
      `if (process.env.FOO === "x") {}`,
      `const env = {}; env.FOO = "x";`,
      `childEnv.FOO = "x";`,
      `// process.env.FOO = "x"`,
      `const s = "process.env.FOO = x";`,
      "",
    ].join("\n");
    expect(findProcessEnvWrites(source, "sample.ts")).toEqual([]);
  });

  it("records line numbers", () => {
    const source = [`const a = 1;`, `process.env.FOO = "x";`, `delete process.env.BAR;`, ""].join(
      "\n",
    );
    expect(findProcessEnvWrites(source, "sample.ts")).toEqual([
      { variable: "FOO", line: 2 },
      { variable: "BAR", line: 3 },
    ] satisfies ProcessEnvWrite[]);
  });
});

describe("architecture process.env writes", () => {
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

  it("reports a new write, a stale entry, a missing file, unsorted keys, and a bad reason", () => {
    const variablesByFile = new Map<string, Set<string>>([
      ["src/keep.ts", new Set(["NO_PROXY"])],
      ["src/new.ts", new Set(["CURSOR_API_KEY"])],
      ["src/reason.ts", new Set(["FOO"])],
    ]);
    const unsorted: Allowlist = {
      "src/reason.ts": { FOO: "not-a-reason" as ReasonCode },
      "src/missing.ts": { TMPDIR: "host-constant" },
      "src/keep.ts": { Z_OLD: "host-constant", NO_PROXY: "host-constant" },
    };
    const exists = (file: string) => file !== "src/missing.ts";
    expect(violationLines(variablesByFile, unsorted, exists)).toEqual([
      `${allowlistFile} paths are not sorted.`,
      `${allowlistFile} "src/keep.ts" variables are not sorted.`,
      `src/keep.ts is allowlisted for process.env["Z_OLD"] but no longer writes it. Remove it from the allowlist.`,
      `src/missing.ts is allowlisted for process.env writes but does not exist. Remove it from the allowlist.`,
      `${allowlistFile} "src/reason.ts"."FOO" has unknown reason "not-a-reason". Use host-constant, worker-only, library-env, or test-only.`,
      `src/new.ts writes process.env["CURSOR_API_KEY"]. Pass the value as an argument or in a child process's env, or if this write is a Host-wide constant, worker-only flag, library-env, or test-only helper, add "CURSOR_API_KEY" under "src/new.ts" in ${allowlistFile}.`,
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

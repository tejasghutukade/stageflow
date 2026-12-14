import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const allowlistFile = "tests/architecture/localOwner.allowlist.json";

/** Where `LOCAL_OWNER` always belongs: its definition and default resolver, the local CLI, and the conformance suites. */
const PERMANENT = ["src/owner/", "src/cli/", "src/cli.ts", "src/conformance/"];

type Allowlist = Record<string, string>;

function walk(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(abs));
    else if (entry.isFile() && /\.(ts|tsx|mts|cts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) found.push(abs);
  }
  return found;
}

function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:"'`])\/\/.*$/gm, "$1");
}

function usesLocalOwner(source: string): boolean {
  return /\bLOCAL_OWNER\b/.test(withoutComments(source));
}

/** A second module-level name for the local owner: `export const X: OwnerScope = LOCAL_OWNER`, `LOCAL_OWNER as X`. */
function localOwnerAliases(source: string): string[] {
  const code = withoutComments(source);
  const found: string[] = [];
  for (const match of code.matchAll(/^(?:export\s+)?(?:const|let|var)\s+(\w+)\s*(?::[^=;]+)?=\s*LOCAL_OWNER\s*(?=[;,)\n]|$)/gm)) {
    found.push(match[1]!);
  }
  for (const match of code.matchAll(/\bLOCAL_OWNER\s+as\s+(\w+)/g)) found.push(match[1]!);
  return found;
}

function check(files: Map<string, string>, allowlist: Allowlist): string[] {
  const problems: string[] = [];
  for (const [file, source] of files) {
    for (const alias of localOwnerAliases(source)) {
      problems.push(`${file} names LOCAL_OWNER "${alias}". Take the owner from the request or the run instead of aliasing it.`);
    }
    if (!usesLocalOwner(source)) continue;
    if (PERMANENT.some((prefix) => file.startsWith(prefix)) || allowlist[file] !== undefined) continue;
    problems.push(
      `${file} uses LOCAL_OWNER. Take the owner from the request (getRequestOwner), the run (its stored owner) or the caller. ` +
        `Only a local adapter may name it: add "${file}" to ${allowlistFile} with the reason.`,
    );
  }
  const keys = Object.keys(allowlist);
  if (keys.join("\n") !== [...keys].sort().join("\n")) problems.push(`${allowlistFile} paths are not sorted.`);
  for (const file of keys) {
    if (typeof allowlist[file] !== "string" || allowlist[file]!.trim().length === 0) {
      problems.push(`${allowlistFile} entry "${file}" needs a reason.`);
    }
    const source = files.get(file);
    if (source === undefined || !usesLocalOwner(source)) {
      problems.push(`${file} is in ${allowlistFile} but no longer uses LOCAL_OWNER. Remove it from the allowlist.`);
    }
  }
  return problems;
}

describe("LOCAL_OWNER stays at the edge", () => {
  it("is named only by the default resolver, the local CLI, tests and the listed local adapters, never under another name", () => {
    const files = new Map<string, string>();
    for (const abs of walk(path.join(repoRoot, "src"))) {
      files.set(path.relative(repoRoot, abs).split(path.sep).join("/"), readFileSync(abs, "utf8"));
    }
    const allowlistPath = path.join(repoRoot, allowlistFile);
    const allowlist = existsSync(allowlistPath) ? (JSON.parse(readFileSync(allowlistPath, "utf8")) as Allowlist) : {};
    expect(check(files, allowlist)).toEqual([]);
  });

  it("reports a new use, an alias, a re-exported alias and a stale allowlist entry", () => {
    const files = new Map([
      ["src/runtime/feature.ts", 'import { LOCAL_OWNER } from "../owner/ownerScope.js";\nrun({ owner: LOCAL_OWNER });\n'],
      ["src/artifacts/store.ts", "export const HOST_OWNER: OwnerScope = LOCAL_OWNER;\n"],
      ["src/cli/reexport.ts", 'export { LOCAL_OWNER as DEFAULT_OWNER } from "../owner/ownerScope.js";\n'],
      ["src/blobs/adapter.ts", "// LOCAL_OWNER is only mentioned here\n"],
      ["src/owner/ownerScope.ts", 'export const LOCAL_OWNER: OwnerScope = ownerScope("local");\n'],
    ]);
    expect(check(files, { "src/blobs/adapter.ts": "local layout" })).toEqual([
      expect.stringContaining("src/runtime/feature.ts uses LOCAL_OWNER"),
      'src/artifacts/store.ts names LOCAL_OWNER "HOST_OWNER". Take the owner from the request or the run instead of aliasing it.',
      expect.stringContaining("src/artifacts/store.ts uses LOCAL_OWNER"),
      'src/cli/reexport.ts names LOCAL_OWNER "DEFAULT_OWNER". Take the owner from the request or the run instead of aliasing it.',
      `src/blobs/adapter.ts is in ${allowlistFile} but no longer uses LOCAL_OWNER. Remove it from the allowlist.`,
    ]);
  });
});

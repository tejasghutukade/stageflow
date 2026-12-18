import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Host code gets its artifact store from `ArtifactHostServices.store` or `hostArtifactStore` (`src/runstore/createStore.ts`). */
const SCANNED_DIRS = ["src/server", "src/mcp", "src/runtime", "src/guide", "src/host", "src/agents"];

/** The one default left: the SQLite agent host, given no Host store, uses the store on its own connection. */
const ALLOWED: Record<string, string> = {
  "src/agents/hostContext.ts": "const artifactStore = options.artifacts?.store ?? sqliteArtifactStore(options.connection);",
};

const SQLITE_ARTIFACT_CALL = /\b(sqliteArtifactStore|sqlitePublishStores)\s*\(/;

function walk(dir: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) found.push(...walk(abs));
    else if (entry.isFile() && /\.(ts|tsx|mts|cts|js|mjs)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) found.push(abs);
  }
  return found;
}

function sqliteArtifactCalls(source: string): string[] {
  return source
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("import") && SQLITE_ARTIFACT_CALL.test(line))
    .map((line) => line.trim());
}

describe("architecture: one artifact store per Host", () => {
  it("finds a SQLite artifact store built from a handle", () => {
    expect(sqliteArtifactCalls('import { sqliteArtifactStore } from "x";\nconst store = sqliteArtifactStore(db);')).toEqual([
      "const store = sqliteArtifactStore(db);",
    ]);
    expect(sqliteArtifactCalls("publishArtifact(sqlitePublishStores (db), input);")).toHaveLength(1);
  });

  it("server, MCP, runtime and agent code never build the SQLite artifact store themselves", () => {
    const offenders: string[] = [];
    for (const dir of SCANNED_DIRS) {
      for (const abs of walk(path.join(repoRoot, dir))) {
        const rel = path.relative(repoRoot, abs).split(path.sep).join("/");
        for (const line of sqliteArtifactCalls(readFileSync(abs, "utf8"))) {
          if (ALLOWED[rel] === line) continue;
          offenders.push(`${rel}: ${line}`);
        }
      }
    }
    expect(
      offenders,
      "Use the Host's artifact store (ArtifactHostServices.store, hostArtifactStore or artifactPublishStores in src/runstore/createStore.ts)",
    ).toEqual([]);
  });
});

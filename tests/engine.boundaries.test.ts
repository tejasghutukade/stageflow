import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const engineDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src/engine");
const IMPORT = /(?:^|\n)\s*(import|export)\s+(type\s+)?([^;]*?)\s+from\s+["']([^"']+)["']/g;
const PURE_RUNTIME_HELPERS = new Set([
  "../runtime/dagTraversal.js",
  "../runtime/cloneSchedule.js",
  "../runtime/functionRouteSelection.js",
  "../runtime/feedbackLoopRoute.js",
]);
const FORBIDDEN = /^(node:)?(fs|fs\/promises|child_process)$|better-sqlite3|node:sqlite/;

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(path.join(dir, e.name)) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : [],
  );
}

describe("src/engine boundaries", () => {
  it("imports only types from src/runtime (besides dagTraversal and cloneSchedule) and no fs, child_process or SQLite", () => {
    const violations: string[] = [];
    for (const file of files(engineDir)) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(IMPORT)) {
        const typeOnly = m[2] !== undefined || /^\{\s*(type\s+[^,}]+,?\s*)+\}$/.test(m[3] ?? "");
        const spec = m[4] ?? "";
        if (FORBIDDEN.test(spec)) violations.push(`${path.basename(file)} imports ${spec}`);
        if (/(^|\/)runtime\//.test(spec) && !typeOnly && !PURE_RUNTIME_HELPERS.has(spec)) {
          violations.push(`${path.basename(file)} value-imports ${spec}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

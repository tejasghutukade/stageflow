import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { loadPipeline } from "../src/config/loadPipeline.js";
import { buildProject } from "../e2e/lib/render.js";
import { VALID_PIPELINES } from "../e2e/scenarios/host.js";
import { SCENARIOS } from "../e2e/scenarios/index.js";

const repoRoot = path.resolve(import.meta.dirname, "..");
const scenarioDir = path.join(repoRoot, "e2e/scenarios");
const scenarioFiles = readdirSync(scenarioDir).map((name) => readFileSync(path.join(scenarioDir, name), "utf8"));
const referenced = [
  ...new Set(
    scenarioFiles.flatMap((text) => text.match(/(?:examples|e2e\/catalog|tests\/fixtures)\/[\w./-]+\.ya?ml/g) ?? []),
  ),
];
/** Rejected on purpose by the catalog-validation scenario. */
const rejectedOnPurpose = /tests\/fixtures\/|missing\.pipeline\.yaml$/;

const tmp = mkdtempSync(path.join(os.tmpdir(), "e2e-scenarios-"));
let project: string;

beforeAll(() => {
  const built = buildProject({ repoRoot, dir: path.join(tmp, "project"), git: false });
  built.setModel("openrouter/openai/gpt-oss-20b");
  project = built.dir;
}, 120_000);
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("e2e scenarios stay wired to the repository", () => {
  it("references only files that exist", () => {
    expect(referenced.filter((file) => !existsSync(path.join(repoRoot, file)))).toEqual([]);
  });

  const pipelines = [...new Set([...referenced, ...VALID_PIPELINES])].filter((f) => f.endsWith(".pipeline.yaml"));

  it.each(pipelines.filter((f) => !rejectedOnPurpose.test(f)))("renders and loads %s", { timeout: 60_000 }, async (file) => {
    await expect(loadPipeline(path.join(project, file))).resolves.toBeDefined();
  });

  it.each([
    ["cycle", /cycle/],
    ["duplicate-stage", /Duplicate stage id/],
    ["route-unknown-target", /unknown route target/],
  ])("still rejects the %s fixture for that reason", async (name, reason) => {
    await expect(loadPipeline(path.join(project, `tests/fixtures/pipelines/${name}.pipeline.yaml`))).rejects.toThrow(reason);
  });

  it("maps every covered feature to a real scenario, the agent or none", () => {
    const coverage = parse(readFileSync(path.join(repoRoot, "e2e/coverage.yaml"), "utf8")) as Record<string, unknown>;
    const ids = new Set(SCENARIOS.map((s) => s.id));
    const covered = new Set<string>();
    for (const [feature, value] of Object.entries(coverage)) {
      if (value === "agent" || value === "none") continue;
      expect(Array.isArray(value), feature).toBe(true);
      for (const id of value as string[]) {
        expect(ids.has(id), `${feature} names unknown scenario ${id}`).toBe(true);
        covered.add(id);
      }
    }
    expect([...ids].filter((id) => !covered.has(id))).toEqual([]);
  });
});

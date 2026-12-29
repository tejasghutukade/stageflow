import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "yaml";
import { buildProject, renderYaml } from "../e2e/lib/render.js";

const repoRoot = path.resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(path.join(os.tmpdir(), "e2e-render-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("renderYaml", () => {
  it("names the model on the pipeline and removes it from stages", () => {
    const out = parse(
      renderYaml("id: p\nmodel: a/b\nstages:\n  - id: s\n    model: c/d\n", "x.pipeline.yaml", "openrouter/m"),
    );
    expect(out.model).toBe("openrouter/m");
    expect(out.stages[0].model).toBeUndefined();
  });

  it("removes a stage file's model and repoints an agent file", () => {
    expect(parse(renderYaml("id: s\nsystem_prompt: hi\nmodel: a/b\n", "s.yaml", "openrouter/m")).model).toBeUndefined();
    const agent = renderYaml("id: a\nmodel:\n  backend: pi\n  id: a/b\n", "a.agent.yaml", "openrouter/m");
    expect(parse(agent).model.id).toBe("openrouter/m");
  });
});

describe("buildProject", () => {
  it("copies what scenarios load from the project root and leaves the sources alone", { timeout: 120_000 }, () => {
    const source = path.join(repoRoot, "examples/memory/remember.pipeline.yaml");
    const before = readFileSync(source, "utf8");
    const project = buildProject({ repoRoot, dir: path.join(tmp, "project") });
    project.setModel("openrouter/m");
    for (const rel of ["functions/score_check.function.js", ".mcp.json", ".git"]) {
      expect(existsSync(path.join(project.dir, rel)), rel).toBe(true);
    }
    const rendered = parse(readFileSync(path.join(project.dir, "examples/memory/remember.pipeline.yaml"), "utf8"));
    expect(rendered.model).toBe("openrouter/m");
    expect(rendered.stages.every((s: { model?: string }) => s.model === undefined)).toBe(true);
    expect(readFileSync(source, "utf8")).toBe(before);
  });
});

import { describe, expect } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { cp, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { clearFindProjectRootCacheForTests } from "../src/project/findProjectRoot.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import {
  buildValidationResult,
  collectAbsolutePathCandidates,
  isPathUnderStageflowHome,
  loadPipelineValidated,
  validateCatalog,
  validatePipeline,
  type ValidationFinding,
} from "../src/config/validateCatalog.js";
import * as validateCatalogModule from "../src/config/validateCatalog.js";
import { initTempGitRepo } from "./helpers/projectContext.js";
import { REPO_ROOT, FIXTURES_ROOT, pipelinePath, SAMPLE_TASK, SINGLE_PIPELINE, DOCS_ONLY_PIPELINE, LINEAR_EXPLICIT_PIPELINE, BROKEN_PIPELINE, CYCLE_PIPELINE } from "./helpers/fixturePaths.js";

const U7_HOME_SENTINEL = "/tmp/sf-u7-home-lint";

async function withStageflowHome<T>(
  home: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = process.env.STAGEFLOW_HOME;
  process.env.STAGEFLOW_HOME = home;
  resetGlobalStageflowHomeForTests();
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.STAGEFLOW_HOME;
    else process.env.STAGEFLOW_HOME = prev;
    resetGlobalStageflowHomeForTests();
  }
}

const fixtures = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const manifestCatalog = path.join(fixtures, "manifest-catalog");
const pipelineOwned = path.join(fixtures, "pipeline-owned");

async function writeManifest(
  root: string,
  manifestYaml: string,
  extra?: { relPath: string; content: string } | { relPath: string; content: string }[],
): Promise<void> {
  await writeFile(path.join(root, "stageflow.yaml"), manifestYaml);
  if (extra) {
    const files = Array.isArray(extra) ? extra : [extra];
    for (const file of files) {
      const abs = path.join(root, file.relPath);
      await mkdir(path.dirname(abs), { recursive: true });
      await writeFile(abs, file.content);
    }
  }
}

const validStageYaml = (id: string) =>
  [
    `id: ${id}`,
    "system_prompt: test",
    "model: anthropic/claude-sonnet-4-5",
    "io:",
    "  input:",
    "    schema:",
    "      type: object",
    "  output:",
    "    schema:",
    "      type: object",
    "",
  ].join("\n");

function findingsForPath(findings: ValidationFinding[], relPath: string): ValidationFinding[] {
  return findings.filter((f) => f.path === relPath || f.path.endsWith(relPath));
}

describe("validateCatalog helpers", () => {
  it("does not export regex error mappers (S4-U3)", () => {
    expect("mapPipelineErrorCode" in validateCatalogModule).toBe(false);
    expect("mapStageErrorCode" in validateCatalogModule).toBe(false);
  });

  it("summarizeFindings promotes manifest warnings under strict", () => {
    const findings: ValidationFinding[] = [
      {
        severity: "warning",
        code: "catalog.manifest_missing",
        path: "stageflow.yaml",
        message: "missing",
        category: "catalog",
      },
    ];
    expect(buildValidationResult("full", findings, false).summary).toEqual({
      errors: 0,
      warnings: 1,
    });
    expect(buildValidationResult("full", findings, true).summary).toEqual({
      errors: 1,
      warnings: 0,
    });
    expect(buildValidationResult("full", findings, false).ok).toBe(true);
    expect(buildValidationResult("full", findings, true).ok).toBe(false);
  });

  it("summarizeFindings counts mixed errors and warnings", () => {
    const findings: ValidationFinding[] = [
      {
        severity: "error",
        code: "pipeline.missing_stage",
        path: "pipelines/broken.pipeline.yaml",
        message: "missing",
        category: "pipeline",
      },
      {
        severity: "warning",
        code: "catalog.empty_catalog",
        path: "stageflow.yaml",
        message: "empty",
        category: "catalog",
      },
    ];
    expect(buildValidationResult("full", findings, false).summary).toEqual({
      errors: 1,
      warnings: 1,
    });
    expect(buildValidationResult("full", findings, true).summary).toEqual({
      errors: 2,
      warnings: 0,
    });
  });
});

describe("validateCatalog manifest-all", () => {
  it("AE4: missing manifest warns by default and fails under strict", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      clearFindProjectRootCacheForTests();
      const defaultResult = await validateCatalog({ scope: "full", cwd: root });
      expect(defaultResult.ok).toBe(true);
      expect(defaultResult.findings.some((f) => f.code === "catalog.manifest_missing")).toBe(
        true,
      );

      const strictResult = await validateCatalog({ scope: "full", cwd: root, strict: true });
      expect(strictResult.ok).toBe(false);
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("AE5: validates pipeline-owned fixtures via manifest", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await cp(manifestCatalog, root, { recursive: true });
      clearFindProjectRootCacheForTests();
      const result = await validateCatalog({ scope: "full", cwd: root });
      expect(result.findings.some((f) => f.code === "catalog.orphan_stage")).toBe(false);
      expect(
        result.findings.some(
          (f) =>
            f.path.includes("fork-demo.pipeline.yaml") &&
            f.severity === "error",
        ),
      ).toBe(false);
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("AE6: standalone stage beside pipeline is not an orphan finding", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await writeManifest(
        root,
        [
          "version: 1",
          "catalog:",
          "  pipelines: [catalog]",
          "  tasks: [tasks/placeholder.task.yaml]",
          "",
        ].join("\n"),
        {
          relPath: "catalog/demo.pipeline.yaml",
          content: [
            "id: demo",
            "stages:",
            "  - id: used",
            "    uses: ./used.yaml",
            "",
          ].join("\n"),
        },
      );
      await writeFile(path.join(root, "catalog/used.yaml"), validStageYaml("used"));
      await writeFile(path.join(root, "catalog/unused.yaml"), validStageYaml("unused"));
      await mkdir(path.join(root, "tasks"), { recursive: true });
      await writeFile(
        path.join(root, "tasks/placeholder.task.yaml"),
        "id: t\ngoal: g\n",
      );
      clearFindProjectRootCacheForTests();
      const result = await validateCatalog({ scope: "full", cwd: root });
      expect(result.findings.some((f) => f.code === "catalog.orphan_stage")).toBe(false);
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("AE7: duplicate pipeline id across manifest entries", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await cp(manifestCatalog, root, { recursive: true });
      clearFindProjectRootCacheForTests();
      const result = await validateCatalog({ scope: "full", cwd: root });
      const dupFindings = result.findings.filter(
        (f) => f.code === "catalog.duplicate_pipeline_id",
      );
      expect(dupFindings.length).toBeGreaterThanOrEqual(2);
      expect(dupFindings.some((f) => f.path.includes("dup-a.pipeline.yaml"))).toBe(true);
      expect(dupFindings.some((f) => f.path.includes("dup-b.pipeline.yaml"))).toBe(true);
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("invalid manifest shape fails closed", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await writeFile(path.join(root, "stageflow.yaml"), "version: 2\n");
      clearFindProjectRootCacheForTests();
      const result = await validateCatalog({ scope: "full", cwd: root });
      expect(result.ok).toBe(false);
      expect(result.findings.some((f) => f.code === "catalog.manifest_invalid")).toBe(true);
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("excluded pipeline is not validated", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await cp(manifestCatalog, root, { recursive: true });
      clearFindProjectRootCacheForTests();
      const result = await validateCatalog({ scope: "full", cwd: root });
      expect(result.findings.some((f) => f.path.includes("excluded/hidden"))).toBe(false);
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("reports broken pipeline files from manifest scan", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await cp(manifestCatalog, root, { recursive: true });
      clearFindProjectRootCacheForTests();
      const result = await validateCatalog({ scope: "full", cwd: root });
      const broken = findingsForPath(result.findings, "pipelines/broken.pipeline.yaml");
      expect(broken.map((f) => f.code)).toEqual(["pipeline.invalid_shape"]);
      expect(broken[0]?.message).toMatch(/id is required/);
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });
});

describe("validateCatalog pipeline scope", () => {
  it("AE-S1-4: stage id must match filename stem", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-validate-id-mismatch-"));
    await writeManifest(
      root,
      [
        "version: 1",
        "catalog:",
        "  pipelines: [pipelines/mismatch.pipeline.yaml]",
        "  tasks: [tasks/t.task.yaml]",
        "",
      ].join("\n"),
      {
        relPath: "pipelines/mismatch.pipeline.yaml",
        content: [
          "id: mismatch",
          "stages:",
          "  - id: wrong-id",
          "    uses: ../stages/wrong-id.yaml",
          "",
        ].join("\n"),
      },
    );
    await mkdir(path.join(root, "stages"), { recursive: true });
    await writeFile(path.join(root, "stages/wrong-id.yaml"), validStageYaml("other"));
    await mkdir(path.join(root, "tasks"), { recursive: true });
    await writeFile(path.join(root, "tasks/t.task.yaml"), "id: t\ngoal: g\n");

    const result = await validateCatalog({
      scope: "pipeline",
      pipeline: path.join(root, "pipelines/mismatch.pipeline.yaml"),
      cwd: root,
    });
    expect(result.ok).toBe(false);
    const mismatch = result.findings.find(
      (f) => f.code === "pipeline.stage_id_mismatch" || f.code === "stage.id_filename_mismatch",
    );
    expect(mismatch).toBeDefined();
  });

  it("cycle pipeline produces pipeline.dag_error", async () => {
    const result = await validateCatalog({
      scope: "pipeline",
      pipeline: path.join(pipelineOwned, "negative/include-cycle/a.pipeline.yaml"),
      cwd: pipelineOwned,
    });
    expect(result.ok).toBe(false);
    expect(
      result.findings.some(
        (f) => f.code === "pipeline.dag_error" || f.code === "pipeline.include_cycle",
      ),
    ).toBe(true);
  });

  it("throws when pipeline scope omits pipeline name", async () => {
    await expect(
      validateCatalog({ scope: "pipeline", cwd: fixtures }),
    ).rejects.toThrow(/pipeline is required/i);
  });
});

describe("validateCatalog task scope", () => {
  it("AE4: valid task file passes with scope task", async () => {
    const taskPath = SAMPLE_TASK;
    const result = await validateCatalog({
      scope: "task",
      task: taskPath,
      cwd: fixtures,
    });
    expect(result.scope).toBe("task");
    expect(result.ok).toBe(true);
    expect(result.findings).toHaveLength(0);
  });

  it("invalid shape produces task finding", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-validate-task-"));
    const taskPath = path.join(root, "bad.task.yaml");
    await writeFile(taskPath, "id: bad\n");
    const result = await validateCatalog({
      scope: "task",
      task: taskPath,
      cwd: root,
    });
    expect(result.ok).toBe(false);
    expect(result.findings.some((f) => f.code === "task.invalid_shape")).toBe(true);
  });

  it("missing file produces load_error finding", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-validate-task-"));
    const result = await validateCatalog({
      scope: "task",
      task: path.join(root, "missing.task.yaml"),
      cwd: root,
    });
    expect(result.ok).toBe(false);
    expect(result.findings.some((f) => f.code === "task.load_error")).toBe(true);
  });

  it("malformed YAML produces load_error finding with line", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-validate-task-"));
    const taskPath = path.join(root, "bad.task.yaml");
    await writeFile(taskPath, "id: [\n  - unclosed\n");
    const result = await validateCatalog({
      scope: "task",
      task: taskPath,
      cwd: root,
    });
    const finding = result.findings.find((f) => f.code === "task.load_error");
    expect(finding?.line).toBe(2);
    expect(finding?.column).toBe(3);
  });

  it("throws when task scope omits task path", async () => {
    await expect(validateCatalog({ scope: "task", cwd: fixtures })).rejects.toThrow(
      /task is required/i,
    );
  });
});

describe("validateCatalog stage scope", () => {
  it("valid stage file passes with scope stage", async () => {
    const stagePath = path.join(fixtures, "stages/clarify.yaml");
    const result = await validateCatalog({
      scope: "stage",
      stage: stagePath,
      cwd: fixtures,
    });
    expect(result.scope).toBe("stage");
    expect(result.ok).toBe(true);
    expect(result.findings).toHaveLength(0);
  });

  it("stage id matches name for name.stage.yaml and name.yaml", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-validate-stage-stem-"));
    const check = async (filename: string, id: string) => {
      const stagePath = path.join(root, filename);
      await writeFile(stagePath, validStageYaml(id));
      return validateCatalog({ scope: "stage", stage: stagePath, cwd: root });
    };
    const dottedMatch = await check("x.stage.yaml", "x");
    expect(dottedMatch.ok).toBe(true);
    expect(dottedMatch.findings.some((f) => f.code === "stage.id_filename_mismatch")).toBe(false);

    const plainMatch = await check("x.yaml", "x");
    expect(plainMatch.ok).toBe(true);
    expect(plainMatch.findings.some((f) => f.code === "stage.id_filename_mismatch")).toBe(false);

    const dottedStem = await check("x.stage.yaml", "x.stage");
    expect(dottedStem.ok).toBe(false);
    expect(dottedStem.findings.filter((f) => f.code === "stage.id_filename_mismatch")).toEqual([
      expect.objectContaining({
        message: 'Stage id "x.stage" does not match filename stem "x"',
      }),
    ]);

    const otherId = await check("x.stage.yaml", "y");
    expect(otherId.ok).toBe(false);
    expect(otherId.findings.filter((f) => f.code === "stage.id_filename_mismatch")).toEqual([
      expect.objectContaining({
        message: 'Stage id "y" does not match filename stem "x"',
      }),
    ]);

    const missingPath = path.join(root, "x.stage.yaml");
    await writeFile(missingPath, validStageYaml("x").replace("id: x\n", ""));
    const missing = await validateCatalog({ scope: "stage", stage: missingPath, cwd: root });
    expect(missing.findings.some((f) => f.code === "stage.id_filename_mismatch")).toBe(false);
    expect(missing.findings.some((f) => f.code === "stage.invalid_shape")).toBe(true);
  });

  it("stage id matches name for name.stage.yml and name.yml", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-validate-stage-stem-yml-"));
    const check = async (filename: string, id: string) => {
      const stagePath = path.join(root, filename);
      await writeFile(stagePath, validStageYaml(id));
      return validateCatalog({ scope: "stage", stage: stagePath, cwd: root });
    };

    const dottedYml = await check("x.stage.yml", "x");
    expect(dottedYml.ok).toBe(true);
    expect(dottedYml.findings.some((f) => f.code === "stage.id_filename_mismatch")).toBe(false);

    const plainYml = await check("x.yml", "x");
    expect(plainYml.ok).toBe(true);
    expect(plainYml.findings.some((f) => f.code === "stage.id_filename_mismatch")).toBe(false);

    const dottedYaml = await check("x.stage.yaml", "x");
    expect(dottedYaml.ok).toBe(true);
    expect(dottedYaml.findings.some((f) => f.code === "stage.id_filename_mismatch")).toBe(false);

    const mismatched = await check("x.stage.yml", "y");
    expect(mismatched.ok).toBe(false);
    expect(mismatched.findings.filter((f) => f.code === "stage.id_filename_mismatch")).toEqual([
      expect.objectContaining({
        message: 'Stage id "y" does not match filename stem "x"',
      }),
    ]);
  });

  it("invalid shape produces stage finding", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-validate-stage-"));
    const stagePath = path.join(root, "bad.yaml");
    await writeFile(stagePath, "id: bad\n");
    const result = await validateCatalog({
      scope: "stage",
      stage: stagePath,
      cwd: root,
    });
    expect(result.ok).toBe(false);
    expect(result.findings.some((f) => f.code === "stage.invalid_shape")).toBe(true);
  });

  it("throws when stage scope omits stage path", async () => {
    await expect(validateCatalog({ scope: "stage", cwd: fixtures })).rejects.toThrow(
      /stage is required/i,
    );
  });

  it("stageContent validates the buffer, not the on-disk file", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-validate-stage-buf-"));
    const stagePath = path.join(root, "ok.yaml");
    await writeFile(
      stagePath,
      [
        "id: ok",
        "system_prompt: valid on disk",
        "io:",
        "  input:",
        "    schema:",
        "      type: object",
        "  output:",
        "    schema:",
        "      type: object",
        "",
      ].join("\n"),
      "utf8",
    );
    const bad = await validateCatalog({
      scope: "stage",
      stage: stagePath,
      cwd: root,
      stageContent: "id: ok\n",
    });
    expect(bad.ok).toBe(false);
    expect(bad.findings.some((f) => f.code === "stage.invalid_shape")).toBe(true);
    const good = await validateCatalog({
      scope: "stage",
      stage: stagePath,
      cwd: root,
    });
    expect(good.ok).toBe(true);
  });
});

describe("validateCatalog legacy fixtures", () => {
  it("full scope on project without manifest emits manifest_missing", async () => {
    clearFindProjectRootCacheForTests();
    const { root, cleanup } = await initTempGitRepo();
    try {
      const result = await validateCatalog({ scope: "full", cwd: root });
      expect(result.findings.some((f) => f.code === "catalog.manifest_missing")).toBe(
        true,
      );
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });
});

async function writeInlinePipeline(
  root: string,
  options: { id?: string; mcp?: string[] } = {},
): Promise<string> {
  const id = options.id ?? "worker";
  const mcpLines =
    options.mcp === undefined
      ? []
      : options.mcp.length === 0
        ? ["    mcp: []"]
        : ["    mcp:", ...options.mcp.map((name) => `      - ${name}`)];
  const pipelinePath = path.join(root, `${id}.pipeline.yaml`);
  await writeFile(
    pipelinePath,
    [
      `id: ${id}`,
      "stages:",
      `  - id: ${id}`,
      "    system_prompt: test",
      "    model: anthropic/claude-sonnet-4-5",
      "    io:",
      "      input:",
      "        schema:",
      "          type: object",
      "      output:",
      "        schema:",
      "          type: object",
      ...mcpLines,
      "",
    ].join("\n"),
  );
  return pipelinePath;
}

function catalogFindings(findings: ValidationFinding[]): ValidationFinding[] {
  return findings.filter((f) => f.code === "catalog.invalid_mcp");
}

describe("validateCatalog stage MCP catalog inspect", () => {
  it("AE6: no-mcp pipeline without .mcp.json has no catalog.invalid_mcp", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      const pipelinePath = await writeInlinePipeline(root);
      clearFindProjectRootCacheForTests();
      const result = await validatePipeline(pipelinePath, { cwd: root });
      expect(result.ok).toBe(true);
      expect(catalogFindings(result.findings)).toHaveLength(0);
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("AE4: listed name without .mcp.json reports catalog.invalid_mcp missing catalog", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      const pipelinePath = await writeInlinePipeline(root, { mcp: ["github"] });
      clearFindProjectRootCacheForTests();
      const result = await validatePipeline(pipelinePath, { cwd: root });
      expect(result.ok).toBe(false);
      const mcpFindings = catalogFindings(result.findings);
      expect(mcpFindings.length).toBeGreaterThan(0);
      expect(mcpFindings[0]?.message).toMatch(/missing/i);
      expect(mcpFindings[0]?.message).toMatch(/\.mcp\.json/);
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("AE5: unknown allowlist name reports catalog.invalid_mcp", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await writeFile(
        path.join(root, ".mcp.json"),
        JSON.stringify({ mcpServers: { github: { type: "http", url: "https://example.test" } } }),
      );
      const pipelinePath = await writeInlinePipeline(root, { mcp: ["notion"] });
      clearFindProjectRootCacheForTests();
      const result = await validatePipeline(pipelinePath, { cwd: root });
      expect(result.ok).toBe(false);
      const mcpFindings = catalogFindings(result.findings);
      expect(mcpFindings.length).toBeGreaterThan(0);
      expect(mcpFindings[0]?.message).toMatch(/unknown/i);
      expect(mcpFindings[0]?.message).toContain("notion");
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("AE3: reserved catalog key stageflow fails even when allowlists are empty", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await writeFile(
        path.join(root, ".mcp.json"),
        JSON.stringify({ mcpServers: { stageflow: { command: "npx" } } }),
      );
      const pipelinePath = await writeInlinePipeline(root);
      clearFindProjectRootCacheForTests();
      const result = await validatePipeline(pipelinePath, { cwd: root });
      expect(result.ok).toBe(false);
      const mcpFindings = catalogFindings(result.findings);
      expect(mcpFindings.length).toBeGreaterThan(0);
      expect(mcpFindings[0]?.message).toMatch(/reserved/i);
      expect(mcpFindings[0]?.message).toContain("stageflow");
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("invalid JSON in .mcp.json reports catalog.invalid_mcp", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await writeFile(path.join(root, ".mcp.json"), "{ not json");
      const pipelinePath = await writeInlinePipeline(root);
      clearFindProjectRootCacheForTests();
      const result = await validatePipeline(pipelinePath, { cwd: root });
      expect(result.ok).toBe(false);
      expect(catalogFindings(result.findings).map((f) => f.message)).toEqual([
        expect.stringMatching(/not valid JSON/),
      ]);
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("mcpServers as an array reports catalog.invalid_mcp", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await writeFile(
        path.join(root, ".mcp.json"),
        JSON.stringify({ mcpServers: [{ name: "github" }] }),
      );
      const pipelinePath = await writeInlinePipeline(root);
      clearFindProjectRootCacheForTests();
      const result = await validatePipeline(pipelinePath, { cwd: root });
      expect(result.ok).toBe(false);
      expect(catalogFindings(result.findings).map((f) => f.message)).toEqual([
        expect.stringMatching(/mcpServers must be an object/),
      ]);
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("R6: known object entry validates without env interpolation", async () => {
    const { root, cleanup } = await initTempGitRepo();
    const prevToken = process.env.GITHUB_TOKEN;
    delete process.env.GITHUB_TOKEN;
    try {
      await writeFile(
        path.join(root, ".mcp.json"),
        JSON.stringify({
          mcpServers: {
            github: {
              type: "http",
              url: "https://api.github.com/mcp",
              headers: { Authorization: "Bearer ${GITHUB_TOKEN}" },
            },
          },
        }),
      );
      const pipelinePath = await writeInlinePipeline(root, { mcp: ["github"] });
      clearFindProjectRootCacheForTests();
      const result = await validatePipeline(pipelinePath, { cwd: root });
      expect(result.ok).toBe(true);
      expect(catalogFindings(result.findings)).toHaveLength(0);
    } finally {
      if (prevToken === undefined) {
        delete process.env.GITHUB_TOKEN;
      } else {
        process.env.GITHUB_TOKEN = prevToken;
      }
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("single.pipeline.yaml validates with no mcp and no repo-root catalog file", async () => {
    clearFindProjectRootCacheForTests();
    const result = await validatePipeline(SINGLE_PIPELINE, { cwd: REPO_ROOT });
    expect(result.findings.some((f) => f.code === "catalog.invalid_mcp")).toBe(false);
    expect(result.ok).toBe(true);
  });

  it("single-style pipeline validates against a well-formed catalog with no reserved key", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      await writeFile(
        path.join(root, ".mcp.json"),
        JSON.stringify({ mcpServers: { github: { command: "npx" } } }),
      );
      const pipelinePath = await writeInlinePipeline(root);
      clearFindProjectRootCacheForTests();
      const result = await validatePipeline(pipelinePath, { cwd: root });
      expect(result.ok).toBe(true);
      expect(catalogFindings(result.findings)).toHaveLength(0);
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });

  it("missing project root with a non-empty allowlist reports catalog.invalid_mcp", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-mcp-nogit-"));
    try {
      const pipelinePath = await writeInlinePipeline(root, { mcp: ["github"] });
      clearFindProjectRootCacheForTests();
      const result = await validatePipeline(pipelinePath, { cwd: root });
      expect(result.ok).toBe(false);
      expect(catalogFindings(result.findings).map((f) => f.message)).toEqual([
        expect.stringMatching(/is missing/),
      ]);
    } finally {
      clearFindProjectRootCacheForTests();
    }
  });

  it("empty mcp list without .mcp.json has no catalog.invalid_mcp", async () => {
    const { root, cleanup } = await initTempGitRepo();
    try {
      const pipelinePath = await writeInlinePipeline(root, { mcp: [] });
      clearFindProjectRootCacheForTests();
      const result = await validatePipeline(pipelinePath, { cwd: root });
      expect(result.ok).toBe(true);
      expect(catalogFindings(result.findings)).toHaveLength(0);
    } finally {
      clearFindProjectRootCacheForTests();
      await cleanup();
    }
  });
});

describe("loadPipelineValidated — inline pipeline objects", () => {
  const REQUIRED_IO = {
    io: {
      input: { schema: { type: "object" } },
      output: { schema: { type: "object" } },
    },
  };

  it("accepts an inline pipeline object directly, same shape as a file-based load", async () => {
    const result = await loadPipelineValidated(
      {
        id: "inline-demo",
        stages: [
          {
            id: "plan",
            system_prompt: "Do work",
            model: "anthropic/claude-sonnet-4-5",
            ...REQUIRED_IO,
          },
        ],
      },
      { cwd: REPO_ROOT },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.loaded.pipeline.id).toBe("inline-demo");
    expect(result.loaded.stages).toHaveLength(1);
  });

  it("an inline pipeline validation failure produces the same finding shape a bad file would", async () => {
    const result = await loadPipelineValidated(
      {
        id: "inline-broken",
        stages: [{ id: "plan", system_prompt: "Do work" }],
      },
      { cwd: REPO_ROOT },
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.findings.some((f) => f.code === "stage.invalid_io")).toBe(true);
  });

  it("still accepts a plain string path — widened signature doesn't affect the existing file-based call", async () => {
    clearFindProjectRootCacheForTests();
    const result = await loadPipelineValidated(SINGLE_PIPELINE, { cwd: REPO_ROOT });
    expect(result.ok).toBe(true);
  });
});

describe("validateCatalog STAGEFLOW_HOME absolute path lint (§2.6)", () => {
  it("collectAbsolutePathCandidates finds POSIX absolute tokens", () => {
    expect(
      collectAbsolutePathCandidates(
        'edit /tmp/sf-u7-home-lint/worktrees/r1/a.ts and /usr/bin/git.',
      ),
    ).toEqual(["/tmp/sf-u7-home-lint/worktrees/r1/a.ts", "/usr/bin/git"]);
  });

  it("isPathUnderStageflowHome requires home prefix with separator", () => {
    expect(isPathUnderStageflowHome("/tmp/sf-u7-home-lint", U7_HOME_SENTINEL)).toBe(
      true,
    );
    expect(
      isPathUnderStageflowHome("/tmp/sf-u7-home-lint/worktrees/r1", U7_HOME_SENTINEL),
    ).toBe(true);
    expect(isPathUnderStageflowHome("/tmp/sf-u7-home-lint-evil", U7_HOME_SENTINEL)).toBe(
      false,
    );
    expect(isPathUnderStageflowHome("/usr/bin/git", U7_HOME_SENTINEL)).toBe(false);
  });

  it("flags absolute STAGEFLOW_HOME path in system_prompt", async () => {
    await withStageflowHome(U7_HOME_SENTINEL, async () => {
      const result = await validatePipeline(pipelinePath("home-path-absolute-prompt"), {
        cwd: FIXTURES_ROOT,
      });
      expect(result.ok).toBe(false);
      const hit = result.findings.find(
        (f) => f.code === "catalog.stageflow_home_absolute_path",
      );
      expect(hit).toBeDefined();
      expect(hit?.message).toContain("STAGEFLOW_CHECKOUT");
      expect(hit?.stageId).toBe("home-path-prompt");
    });
  });

  it("flags absolute STAGEFLOW_HOME path in verify command run", async () => {
    await withStageflowHome(U7_HOME_SENTINEL, async () => {
      const result = await validatePipeline(pipelinePath("home-path-absolute-verify"), {
        cwd: FIXTURES_ROOT,
      });
      expect(result.ok).toBe(false);
      expect(
        result.findings.some(
          (f) =>
            f.code === "catalog.stageflow_home_absolute_path" &&
            f.message.includes("verify command"),
        ),
      ).toBe(true);
    });
  });

  it("passes when prompts and verify use STAGEFLOW_CHECKOUT only", async () => {
    await withStageflowHome(U7_HOME_SENTINEL, async () => {
      const result = await validatePipeline(pipelinePath("home-path-checkout-env"), {
        cwd: FIXTURES_ROOT,
      });
      expect(
        result.findings.filter((f) => f.code === "catalog.stageflow_home_absolute_path"),
      ).toEqual([]);
      expect(result.ok).toBe(true);
    });
  });

  it("does not ban absolute paths outside STAGEFLOW_HOME", async () => {
    await withStageflowHome(U7_HOME_SENTINEL, async () => {
      const result = await validatePipeline(pipelinePath("home-path-other-absolute"), {
        cwd: FIXTURES_ROOT,
      });
      expect(
        result.findings.filter((f) => f.code === "catalog.stageflow_home_absolute_path"),
      ).toEqual([]);
      expect(result.ok).toBe(true);
    });
  });
});

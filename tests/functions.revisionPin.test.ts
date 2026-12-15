import { cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { beforeEach, describe, expect } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { compilePipelineRevision } from "../src/catalog/revision.js";
import { catalogPath } from "../src/config/catalogSource.js";
import { createFileCatalogSource } from "../src/config/fileCatalogSource.js";
import { FunctionService } from "../src/functions/service.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";
import { agentProjectKey } from "../src/agents/store.js";
import { SqliteFunctionStore } from "../src/runstore/sqlite/functionStore.js";
import { applyPendingMigrations } from "../src/runstore/sqlite/migrations/index.js";
import { pinMissingRunFunctions } from "../src/runtime/stageFunctionChecks.js";
import { FIXTURES_ROOT, pipelinePath } from "./helpers/fixturePaths.js";

describe("function definitions come from the pinned revision", () => {
  let project: string;
  let db: Database.Database;
  let service: FunctionService;
  let sources: Record<string, string>;
  const functionFile = () => path.join(project, "functions", "score.function.yaml");

  beforeEach(async () => {
    project = await mkdtemp(path.join(tmpdir(), "sf-fnpin-"));
    await mkdir(path.join(project, "functions"), { recursive: true });
    await cp(path.join(FIXTURES_ROOT, "functions", "score.function.yaml"), functionFile());
    const pipelineText = await readFile(pipelinePath("function-verify"), "utf8");
    await writeFile(path.join(project, "function-verify.pipeline.yaml"), pipelineText);
    db = new Database(":memory:");
    applyPendingMigrations(db);
    service = new FunctionService({ store: new SqliteFunctionStore(db) });
    const outcome = await compilePipelineRevision(
      createFileCatalogSource(project),
      catalogPath("function-verify.pipeline.yaml"),
    );
    if (!outcome.ok) throw new Error(JSON.stringify(outcome.issues));
    sources = outcome.value.sources;
  });

  const pinnedYaml = async (runId: string) => {
    const pin = await service.getPin(project, "run", runId, "score");
    const revision = await new SqliteFunctionStore(db).getRevision(LOCAL_OWNER, agentProjectKey(project), "score", pin!.revision);
    return revision!.yaml;
  };

  it("includes the function file in the revision sources", () => {
    expect(Object.keys(sources)).toContain("functions/score.function.yaml");
  });

  it("pins the original function body after the file is edited", async () => {
    const original = await readFile(functionFile(), "utf8");
    await writeFile(functionFile(), original.replace("passed: true", "passed: false"));

    await pinMissingRunFunctions(service, project, "run-pinned", ["score"], sources);
    expect(await pinnedYaml("run-pinned")).toContain("passed: true");

    await pinMissingRunFunctions(service, project, "run-unpinned", ["score"]);
    expect(await pinnedYaml("run-unpinned")).toContain("passed: false");
  });

  it("does not move the registry's current revision", async () => {
    const original = await readFile(functionFile(), "utf8");
    await writeFile(functionFile(), original.replace("passed: true", "passed: false"));
    await pinMissingRunFunctions(service, project, "run-edited", ["score"]);
    const store = new SqliteFunctionStore(db);
    const before = (await store.getDefinition(LOCAL_OWNER, agentProjectKey(project), "score"))!.currentRevision;

    await pinMissingRunFunctions(service, project, "run-pinned", ["score"], sources);
    expect(await pinnedYaml("run-pinned")).toContain("passed: true");
    expect((await store.getDefinition(LOCAL_OWNER, agentProjectKey(project), "score"))!.currentRevision).toBe(before);

    await pinMissingRunFunctions(service, project, "run-pinned-again", ["score"], sources);
    const first = await service.getPin(project, "run", "run-pinned", "score");
    const second = await service.getPin(project, "run", "run-pinned-again", "score");
    expect(second!.revision).toBe(first!.revision);
    expect(await store.listRevisions(LOCAL_OWNER, agentProjectKey(project), "score")).toHaveLength(2);
  });

  it("fails with function.missing when the revision lacks the function", async () => {
    const withoutFunction = { ...sources };
    delete withoutFunction["functions/score.function.yaml"];
    await expect(pinMissingRunFunctions(service, project, "run-1", ["score"], withoutFunction)).rejects.toMatchObject({
      issues: [expect.objectContaining({ code: "function.missing" })],
    });
  });
});

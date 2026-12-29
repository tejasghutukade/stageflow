import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { guidePipelineFile, guideWriteRoot, placeGuideWriteArgs } from "../src/guide/writeRoot.js";
import { createWorkspaceCatalogState, workspaceCatalogPath } from "../src/project/workspaceCatalog.js";

describe("guideWriteRoot", () => {
  it("keeps a project that already has stageflow.yaml", () => {
    const root = mkdtempSync(path.join(tmpdir(), "sf-guide-root-"));
    writeFileSync(path.join(root, "stageflow.yaml"), "version: 1\n");
    expect(guideWriteRoot(root)).toBe(root);
  });

  it("uses the workspace catalog when the project has no manifest", () => {
    const root = mkdtempSync(path.join(tmpdir(), "sf-guide-root-"));
    expect(guideWriteRoot(root)).toBe(workspaceCatalogPath());
  });
});

describe("placeGuideWriteArgs", () => {
  it("stores a new pipeline under pipelines/<id> and ignores the directory given", () => {
    expect(
      placeGuideWriteArgs("write_pipeline", {
        mode: "create",
        id: "policy-check",
        directory: "/Volumes/work/policy-samples",
        project_root: "/tmp/elsewhere",
      }),
    ).toEqual({ ok: true, args: { mode: "create", id: "policy-check", directory: "pipelines/policy-check" } });
  });

  it("uses pipeline.id when top-level id is omitted on create", () => {
    expect(
      placeGuideWriteArgs("write_pipeline", {
        mode: "create",
        pipeline: { id: "from-pipeline" },
      }),
    ).toEqual({
      ok: true,
      args: { mode: "create", pipeline: { id: "from-pipeline" }, directory: "pipelines/from-pipeline" },
    });
  });

  it("points a missing pipeline path at that same folder", () => {
    expect(
      placeGuideWriteArgs(
        "write_stage",
        {
          mode: "create",
          path: "catalog/policy-check/policy-check.pipeline.yaml",
          id: "review",
          system_prompt: "Do work.",
        },
        () => false,
      ).args.path,
    ).toBe(guidePipelineFile("policy-check"));
  });

  it("keeps a relative path when that pipeline file is already saved", () => {
    expect(
      placeGuideWriteArgs(
        "write_pipeline",
        { mode: "update", path: "policy-check/policy-check.pipeline.yaml", patch: { summary: "x" } },
        (rel) => rel === "policy-check/policy-check.pipeline.yaml",
      ).args.path,
    ).toBe("policy-check/policy-check.pipeline.yaml");
  });

  it("does not follow an absolute path even when a file is there", () => {
    const given = "/Volumes/work/policy-samples/policy-check.pipeline.yaml";
    expect(
      placeGuideWriteArgs("write_stage", { mode: "create", path: given }, () => true).args.path,
    ).toBe(guidePipelineFile("policy-check"));
  });
});

describe("guideWriteRoot with Host state", () => {
  it("records the provision result on the Host's workspace state", () => {
    const root = mkdtempSync(path.join(tmpdir(), "sf-guide-root-"));
    const state = createWorkspaceCatalogState();
    expect(state.last()).toBeUndefined();
    guideWriteRoot(root, state);
    expect(state.last()?.ok).toBe(true);
  });
});

import { access, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { START_PAYLOAD_MAX_BYTES } from "../src/runtime/startPayload.js";
import {
  SKILLS_INVALID_NAME,
  SKILLS_INVALID_PATH,
  SKILLS_MISSING_SKILL_MD,
  SKILLS_PAYLOAD_TOO_LARGE,
  loadRunSkillsPayloadForRerun,
  materializeRunSkills,
  runSkillsDir,
  validateSkillsPayload,
} from "../src/runtime/runSkills.js";
import { digestSkillFiles, sha256Digest } from "../src/runstore/runManifest.js";

const skillMd = (name: string, description: string) =>
  `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`;

describe("validateSkillsPayload", () => {
  it("accepts a map with SKILL.md and measures bytes", () => {
    const body = skillMd("archify", "Archify skill.");
    const result = validateSkillsPayload({
      archify: { "SKILL.md": body },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.bytes).toBe(Buffer.byteLength(body, "utf8"));
    expect(result.skills.archify?.["SKILL.md"]).toBe(body);
  });

  it("rejects absolute and .. skill names", () => {
    expect(
      validateSkillsPayload({
        "/abs": { "SKILL.md": skillMd("x", "d") },
      }),
    ).toMatchObject({ ok: false, code: SKILLS_INVALID_NAME });
    expect(
      validateSkillsPayload({
        "..": { "SKILL.md": skillMd("x", "d") },
      }),
    ).toMatchObject({ ok: false, code: SKILLS_INVALID_NAME });
    expect(
      validateSkillsPayload({
        "a/b": { "SKILL.md": skillMd("x", "d") },
      }),
    ).toMatchObject({ ok: false, code: SKILLS_INVALID_NAME });
    expect(
      validateSkillsPayload({
        "a\\b": { "SKILL.md": skillMd("x", "d") },
      }),
    ).toMatchObject({ ok: false, code: SKILLS_INVALID_NAME });
    expect(
      validateSkillsPayload({
        "nul\0name": { "SKILL.md": skillMd("x", "d") },
      }),
    ).toMatchObject({ ok: false, code: SKILLS_INVALID_NAME });
  });

  it("rejects absolute and .. file paths", () => {
    expect(
      validateSkillsPayload({
        archify: {
          "SKILL.md": skillMd("archify", "d"),
          "/etc/passwd": "x",
        },
      }),
    ).toMatchObject({ ok: false, code: SKILLS_INVALID_PATH });
    expect(
      validateSkillsPayload({
        archify: {
          "SKILL.md": skillMd("archify", "d"),
          "../escape.md": "x",
        },
      }),
    ).toMatchObject({ ok: false, code: SKILLS_INVALID_PATH });
  });

  it("rejects missing SKILL.md", () => {
    expect(
      validateSkillsPayload({
        archify: { "scripts/run.sh": "echo hi" },
      }),
    ).toMatchObject({ ok: false, code: SKILLS_MISSING_SKILL_MD });
  });

  it("rejects when pipeline + skills exceed START_PAYLOAD_MAX_BYTES", () => {
    const pad = "x".repeat(START_PAYLOAD_MAX_BYTES);
    const result = validateSkillsPayload(
      { archify: { "SKILL.md": skillMd("archify", "d") } },
      { pipelineBytes: Buffer.byteLength(pad, "utf8") },
    );
    expect(result).toMatchObject({
      ok: false,
      code: SKILLS_PAYLOAD_TOO_LARGE,
    });
  });
});

describe("loadRunSkillsPayloadForRerun", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  it("reads run-origin skills from the source workspace", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "sf-load-rerun-skills-"));
    dirs.push(workspace);
    const body = skillMd("archify", "Run skill.");
    await materializeRunSkills(workspace, {
      archify: { "SKILL.md": body },
    });
    const dig = digestSkillFiles({ "SKILL.md": body });
    const loaded = await loadRunSkillsPayloadForRerun(workspace, {
      manifest_version: 1,
      skills: [
        {
          name: "archify",
          origin: "run",
          digest: dig.digest,
          files: dig.files,
        },
      ],
    });
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;
    expect(loaded.skills.archify?.["SKILL.md"]).toBe(body);
  });

  const pack = {
    "SKILL.md": skillMd("archify", "Run skill."),
    "references/notes.md": "notes\n",
  };

  async function materialized() {
    const workspace = await mkdtemp(path.join(tmpdir(), "sf-load-rerun-skills-"));
    dirs.push(workspace);
    await materializeRunSkills(workspace, { archify: pack });
    return { workspace, packDir: path.join(runSkillsDir(workspace), "archify") };
  }

  const manifestFor = (digest: string, files: string[]) => ({
    manifest_version: 1,
    skills: [{ name: "archify", origin: "run", digest, files }],
  });

  const sent = () => {
    const dig = digestSkillFiles(pack);
    return manifestFor(dig.digest, dig.files);
  };

  async function expectUnavailable(workspace: string, why: string) {
    const loaded = await loadRunSkillsPayloadForRerun(workspace, sent());
    expect(loaded).toMatchObject({ ok: false, code: "run_skills_unavailable" });
    if (!loaded.ok) expect(loaded.reason).toContain(why);
  }

  it("refuses a file replaced by a symlink, even one with the same content", async () => {
    const { workspace, packDir } = await materialized();
    const outside = path.join(workspace, "outside.md");
    await writeFile(outside, pack["references/notes.md"]);
    await rm(path.join(packDir, "references/notes.md"));
    await symlink(outside, path.join(packDir, "references/notes.md"));
    await expectUnavailable(workspace, "symlink");
  });

  it("refuses a skills directory that was swapped for a symlink", async () => {
    const { workspace } = await materialized();
    const moved = path.join(workspace, "elsewhere");
    await rename(runSkillsDir(workspace), moved);
    await symlink(moved, runSkillsDir(workspace));
    await expectUnavailable(workspace, "symlink");
  });

  it("refuses a file changed after the run started", async () => {
    const { workspace, packDir } = await materialized();
    await writeFile(path.join(packDir, "references/notes.md"), "edited\n");
    await expectUnavailable(workspace, "changed after the run started");
  });

  it("refuses an oversized file without reading it", async () => {
    const { workspace, packDir } = await materialized();
    await writeFile(
      path.join(packDir, "references/notes.md"),
      "x".repeat(START_PAYLOAD_MAX_BYTES + 1),
    );
    await expectUnavailable(workspace, "larger than");
  });

  it("copies the whole pack when an older run rewrote its entry to SKILL.md", async () => {
    const { workspace } = await materialized();
    const loaded = await loadRunSkillsPayloadForRerun(
      workspace,
      manifestFor(sha256Digest(pack["SKILL.md"]), ["SKILL.md"]),
    );
    expect(loaded).toEqual({ ok: true, skills: { archify: pack } });
  });
});

describe("materializeRunSkills", () => {
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
  });

  it("writes under workspace/skills/<name>/ and contains realpaths", async () => {
    const workspace = await mkdtemp(path.join(tmpdir(), "sf-run-skills-"));
    dirs.push(workspace);
    const body = skillMd("archify", "Run skill.");
    await materializeRunSkills(workspace, {
      archify: {
        "SKILL.md": body,
        "scripts/helper.sh": "#!/bin/sh\necho ok\n",
      },
    });
    const skillFile = path.join(
      runSkillsDir(workspace),
      "archify",
      "SKILL.md",
    );
    expect(await readFile(skillFile, "utf8")).toBe(body);
    const helper = path.join(
      runSkillsDir(workspace),
      "archify",
      "scripts",
      "helper.sh",
    );
    await access(helper);
    const skillsReal = await realpath(runSkillsDir(workspace));
    const fileReal = await realpath(skillFile);
    expect(fileReal.startsWith(skillsReal + path.sep)).toBe(true);
  });
});

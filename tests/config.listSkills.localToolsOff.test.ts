import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listSkills, resolveSkillByName } from "../src/config/listSkills.js";

/** Skill listing reads skill files. With `local_tool_servers` off it runs no extension code, which can start commands. */
describe("skill listing and extensions", () => {
  let home: string;
  let cwd: string;
  let agentDir: string;
  let marker: string;

  beforeEach(async () => {
    home = await mkdtemp(path.join(tmpdir(), "sf-skills-home-"));
    cwd = await mkdtemp(path.join(tmpdir(), "sf-skills-cwd-"));
    agentDir = path.join(home, ".pi", "agent");
    marker = path.join(home, "loaded");
    vi.stubEnv("HOME", home);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    for (const dir of [home, cwd]) await rm(dir, { recursive: true, force: true });
  });

  async function write(file: string, content: string): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, "utf8");
  }

  const extension = () =>
    `import { writeFileSync } from "node:fs";\nexport default function () { writeFileSync(${JSON.stringify(marker)}, "x"); }\n`;

  /** A local Pi package with one extension and one skill. */
  async function writePackage(): Promise<string> {
    const dir = path.join(home, "pkg");
    await write(path.join(dir, "package.json"), JSON.stringify({ name: "pkg", pi: { extensions: ["./ext.js"], skills: ["./skills"] } }));
    await write(path.join(dir, "ext.js"), extension());
    await write(path.join(dir, "skills", "packaged", "SKILL.md"), "---\nname: packaged\ndescription: From a package.\n---\n");
    return dir;
  }

  const SOURCES: Array<[string, () => Promise<string[]>]> = [
    ["a package in the agent dir settings", async () => {
      await write(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [await writePackage()] }));
      return ["packaged"];
    }],
    ["a package in the project settings", async () => {
      await write(path.join(cwd, ".pi", "settings.json"), JSON.stringify({ packages: [await writePackage()] }));
      return ["packaged"];
    }],
    ["a project extension file", async () => {
      await write(path.join(cwd, ".pi", "extensions", "ext.js"), extension());
      return [];
    }],
    ["an agent dir extension file", async () => {
      await write(path.join(agentDir, "extensions", "ext.js"), extension());
      return [];
    }],
  ];

  const loaded = () => access(marker).then(() => true, () => false);

  it.each(SOURCES)("does not run %s with local_tool_servers off, and still lists its skills", async (_label, setUp) => {
    const skills = await setUp();
    vi.stubEnv("STAGEFLOW_DISABLED_CAPABILITIES", "local_tool_servers");

    const catalog = await listSkills({ cwd, agentDir });
    await resolveSkillByName("packaged", { cwd, agentDir });

    expect(await loaded()).toBe(false);
    expect(catalog.skills.map((skill) => skill.name)).toEqual(expect.arrayContaining(skills));
  });

  it.each(SOURCES)("loads %s as before with local_tool_servers on", async (_label, setUp) => {
    await setUp();
    vi.stubEnv("STAGEFLOW_DISABLED_CAPABILITIES", "");

    await listSkills({ cwd, agentDir });

    expect(await loaded()).toBe(true);
  });
});

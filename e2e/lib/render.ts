import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { isMap, isSeq, parseDocument } from "yaml";

/** Copied into the disposable project at the same repo-relative paths. */
export const PROJECT_SOURCES = [
  "examples",
  "tests/fixtures/pipelines",
  "tests/fixtures/stages",
  "tests/fixtures/tasks",
  "e2e/catalog",
  "functions",
  ".mcp.json",
];

const PLACEHOLDER = "e2e/placeholder";

const MANIFEST = `version: 1
model: ${PLACEHOLDER}
catalog:
  pipelines:
    - examples
    - e2e/catalog
  tasks:
    - examples
    - e2e/catalog
  triggers:
    - e2e/catalog/triggers
  evals:
    - examples/evals
  datasets:
    - examples/evals
  patterns:
    pipeline: "*.pipeline.yaml"
    task: "*.task.yaml"
    trigger: "*.trigger.yaml"
`;

/**
 * Points a catalog file at `model`: pipelines, manifests and agents name it, stages lose their own
 * so they inherit it. Returns the text unchanged when there is nothing to rewrite.
 */
export function renderYaml(text: string, file: string, model: string): string {
  if (/\.(task|trigger|eval)\.ya?ml$/.test(file)) return text;
  const doc = parseDocument(text);
  if (doc.errors.length > 0 || !isMap(doc.contents)) return text;
  const name = path.basename(file);
  if (name.endsWith(".agent.yaml")) {
    if (!doc.hasIn(["model", "id"])) return text;
    doc.setIn(["model", "id"], model);
  } else if (name === "stageflow.yaml") {
    if (!doc.has("model")) return text;
    doc.set("model", model);
  } else if (doc.has("stages")) {
    doc.set("model", model);
    const stages = doc.get("stages");
    if (isSeq(stages)) for (const stage of stages.items) if (isMap(stage)) stage.delete("model");
  } else if (doc.has("system_prompt")) {
    doc.delete("model");
  } else {
    return text;
  }
  return doc.toString({ lineWidth: 0 });
}

function yamlFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === ".git" ? [] : yamlFiles(full);
    return /\.ya?ml$/.test(entry.name) ? [full] : [];
  });
}

/** The container user differs from the host user, and stages and the Host write into the project. */
function openPermissions(target: string): void {
  const stat = statSync(target);
  chmodSync(target, stat.isDirectory() ? 0o777 : stat.mode | 0o666);
  if (stat.isDirectory()) for (const name of readdirSync(target)) openPermissions(path.join(target, name));
}

export type Project = { dir: string; setModel(model: string): void };

export function buildProject(input: { repoRoot: string; dir: string; git?: boolean }): Project {
  mkdirSync(input.dir, { recursive: true });
  for (const source of PROJECT_SOURCES) {
    cpSync(path.join(input.repoRoot, source), path.join(input.dir, source), { recursive: true });
  }
  writeFileSync(path.join(input.dir, "stageflow.yaml"), MANIFEST);
  const originals = new Map(yamlFiles(input.dir).map((file) => [file, readFileSync(file, "utf8")]));
  if (input.git !== false) {
    const git = (...args: string[]) =>
      execFileSync("git", ["-c", "user.name=e2e", "-c", "user.email=e2e@localhost", ...args], {
        cwd: input.dir,
        stdio: "pipe",
      });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "--no-verify", "--no-gpg-sign", "-m", "e2e project");
  }
  openPermissions(input.dir);
  return {
    dir: input.dir,
    setModel(model) {
      for (const [file, text] of originals) {
        const next = renderYaml(text, file, model);
        // Skipping unchanged files keeps the host from needing to write ones the container replaced.
        if (!lstatSync(file).isSymbolicLink() && readFileSync(file, "utf8") === next) continue;
        // The container can write this tree, so never write through a link it may have planted.
        if (!realpathSync(path.dirname(file)).startsWith(realpathSync(input.dir))) {
          throw new Error(`${file} now resolves outside the e2e project`);
        }
        rmSync(file, { force: true });
        writeFileSync(file, next, { flag: "wx" });
        chmodSync(file, 0o666);
      }
    },
  };
}

/** A run belongs to one project: its task and pipeline must come from the same one. */

type Row = { path: string; project_root?: string };

export type StartPair<T, P> = { task?: T; pipeline?: P };

export function sameCatalogPath(rowPath: string, path: string): boolean {
  if (rowPath === path) return true;
  return rowPath.endsWith(`/${path}`) || path.endsWith(`/${rowPath}`);
}

/** Rows a request allows: all without a path, else that path, in the requested project if it has it. */
function requested<R extends Row>(rows: readonly R[], path: string | undefined, root: string | undefined): R[] {
  const inRoot = (row: R) => row.project_root === root;
  if (!path) return [...rows.filter(inRoot), ...rows.filter((row) => !inRoot(row))];
  const matches = rows.filter((row) => sameCatalogPath(row.path, path));
  const own = matches.filter(inRoot);
  return own.length > 0 ? own : matches;
}

/**
 * The selection the dialog opens with, always from one project. When the requests cannot pair,
 * one side stays empty; a requested pipeline wins over a requested task.
 */
export function defaultStartPair<T extends Row, P extends Row>(
  tasks: readonly T[],
  pipelines: readonly P[],
  wanted: { taskPath?: string; pipelinePath?: string; projectRoot?: string },
): StartPair<T, P> {
  const ts = requested(tasks, wanted.taskPath, wanted.projectRoot);
  const ps = requested(pipelines, wanted.pipelinePath, wanted.projectRoot);
  for (const task of ts) {
    const pipeline = ps.find((p) => p.project_root === task.project_root);
    if (pipeline) return { task, pipeline };
  }
  if ((wanted.pipelinePath && ps[0]) || !ts[0]) return ps[0] ? { pipeline: ps[0] } : {};
  return { task: ts[0] };
}

/** Folder name per project, "Workspace" for the workspace; folders of one name keep their parent folder. */
export function projectNames(roots: Iterable<string>): Map<string, string> {
  const parts = (root: string) => root.split(/[/\\]/).filter(Boolean);
  const all = [...new Set(roots)];
  return new Map(
    all.map((root) => {
      if (root === "workspace") return [root, "Workspace"];
      const own = parts(root);
      const name = own.at(-1) ?? root;
      const shared = all.some((other) => other !== root && parts(other).at(-1) === name);
      return [root, shared ? own.slice(-2).join("/") : name];
    }),
  );
}

export function catalogProjects(tasks: readonly Row[], pipelines: readonly Row[]): Map<string, string> {
  return projectNames([...tasks, ...pipelines].flatMap((row) => row.project_root ?? []));
}

/** Why one half of the pair is empty when there are several projects. */
export function pairGapMessage(
  tasks: readonly Row[],
  pipelines: readonly Row[],
  task: Row | null,
  pipeline: Row | null,
): string | null {
  const chosen = task ?? pipeline;
  const names = catalogProjects(tasks, pipelines);
  if (!chosen?.project_root || (task && pipeline) || names.size < 2) return null;
  const name = names.get(chosen.project_root);
  const missing = task ? "pipeline" : "task";
  const candidates: readonly Row[] = task ? pipelines : tasks;
  if (candidates.some((row) => row.project_root === chosen.project_root)) {
    return `Pick a ${missing} from ${name}. A run's task and pipeline come from one project.`;
  }
  const other = task ? "task" : "pipeline";
  return `${name} has no ${missing}. Pick a ${other} from another project: a run's task and pipeline come from one project.`;
}

function shellArg(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/** Task and pipeline paths are relative to their project, so with several the command names it. */
export function startCliLine(task: string, pipeline: string, root: string | undefined, severalProjects: boolean): string {
  const project = severalProjects && root ? ` --project-root ${shellArg(root)}` : "";
  return `sf run --task ${shellArg(task)} --pipeline ${shellArg(pipeline)}${project}`;
}

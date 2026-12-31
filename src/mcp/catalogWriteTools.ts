import { Effect } from "effect";
import { hostPlacesFiles, kindDirectory } from "../config/hostPlacement.js";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { CatalogPathError } from "../config/catalogRelativePath.js";
import { runEffect } from "../effect/runEffect.js";
import {
  importTaskFromIssue,
  parseImportTaskBody,
  type IssueFetch,
} from "../config/importTask.js";
import { getRequestOwner } from "../owner/context.js";
import type { McpToolDeps } from "./deps.js";
import { textResult } from "./toolResults.js";
import { catching, projectFields, resolveWriteTarget } from "./writeTarget.js";

type CatalogWriteDeps = McpToolDeps & {
  issueFetch?: IssueFetch;
};

const projectRootField = z
  .string()
  .optional()
  .describe(
    "Catalog project root. When omitted, the Host workspace is used.",
  );

function catalogWriteDep<A>(run: () => Promise<A>): Promise<A> {
  return runEffect(
    Effect.tryPromise({
      try: run,
      catch: (cause): Error =>
        cause instanceof CatalogPathError
          ? cause
          : cause instanceof Error
            ? cause
            : new Error(String(cause)),
    }),
  );
}

function rejected(result: {
  error: string;
  status: number;
  code?: string;
}) {
  return textResult(
    {
      error: result.error,
      status: result.status,
      ...(result.code !== undefined ? { code: result.code } : {}),
    },
    true,
  );
}

export function registerCatalogWriteTools(server: McpServer, deps: CatalogWriteDeps): void {
  server.registerTool(
    "import_task",
    {
      description:
        "Import a GitHub issue as a standalone catalog task file.",
      inputSchema: z.object({
        project_root: projectRootField,
        repo: z.string().describe("GitHub owner/repo"),
        number: z.number().describe("Positive GitHub issue number"),
        directory: z.string().optional().describe("Directory relative to the project root, e.g. tasks. Optional on a Host that picks file names"),
      }),
    },
    async ({ project_root, ...body }) =>
      catching(async () => {
        const leftOut = hostPlacesFiles(deps.store) && !body.directory;
        const parsed = parseImportTaskBody(leftOut ? { ...body, directory: "tasks" } : body);
        if ("ok" in parsed) return rejected(parsed);
        const target = await catalogWriteDep(() => resolveWriteTarget(deps, project_root));
        if (leftOut) parsed.directory = await catalogWriteDep(() => kindDirectory(target.path, "tasks", "tasks"));
        const run = () => importTaskFromIssue(target.path, parsed, deps.issueFetch);
        const result = await catalogWriteDep(() =>
          deps.catalogDefinitions ? deps.catalogDefinitions.write(getRequestOwner(), target.path, run) : run(),
        );
        if (!result.ok) return rejected(result);
        return textResult({ task: result.task, ...projectFields(target) });
      }),
  );
}
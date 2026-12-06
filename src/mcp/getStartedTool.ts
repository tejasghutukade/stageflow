import { Effect } from "effect";
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import { runEffect } from "../effect/runEffect.js";
import { PACKAGE_VERSION } from "../package-meta.js";
import { listPipelinesMultiProject, listTasksMultiProject } from "../config/multiProjectCatalog.js";
import { resolveCatalogRoots } from "../config/resolveCatalogRoots.js";
import type { McpToolDeps } from "./deps.js";
import { textResult } from "./toolResults.js";
import { toolchainHealthMap } from "../preflight/toolchain.js";
import { TOOLSETS } from "../toolkit/meta.js";

function toolsetSections(deps: McpToolDeps) {
  const session = deps.mcpToolsetSession;
  if (!session) return {};
  const loaded = new Set(session.loadedToolsetIds);
  const loaded_toolsets = TOOLSETS.filter((entry) => loaded.has(entry.id)).map((entry) => ({
    id: entry.id,
    title: entry.title,
    summary: entry.summary,
  }));
  const unloaded_toolsets = TOOLSETS.filter((entry) => !loaded.has(entry.id)).map((entry) => ({
    id: entry.id,
    title: entry.title,
    summary: entry.summary,
    reconnect_url: `${session.baseUrl}/mcp?toolsets=${entry.id}`,
  }));
  return { loaded_toolsets, unloaded_toolsets };
}

export function registerGetStartedTool(server: McpServer, deps: McpToolDeps): void {
  server.registerTool(
    "get_started",
    {
      description:
        "Host version, providers, toolchain, catalog roots, and loaded and unloaded MCP toolsets.",
      inputSchema: z.object({}),
    },
    async () => {
      const catalogOptions = { store: deps.store, bootCwd: deps.cwd };
      const roots = await runEffect(
        Effect.tryPromise({
          try: () => resolveCatalogRoots(catalogOptions),
          catch: (cause): Error => (cause instanceof Error ? cause : new Error(String(cause))),
        }),
      );
      const pipelines = await runEffect(
        Effect.tryPromise({
          try: () => listPipelinesMultiProject(catalogOptions),
          catch: (cause): Error => (cause instanceof Error ? cause : new Error(String(cause))),
        }),
      );
      const tasks = await runEffect(
        Effect.tryPromise({
          try: () => listTasksMultiProject(catalogOptions),
          catch: (cause): Error => (cause instanceof Error ? cause : new Error(String(cause))),
        }),
      );
      const catalog_roots = roots.map((root) => ({
        project_root: root.project_root,
        kind: root.kind,
        read_only: root.read_only,
        pipeline_count: pipelines.items.filter(
          (p) => p.project_root === root.project_root,
        ).length,
        task_count: tasks.items.filter((t) => t.project_root === root.project_root)
          .length,
      }));
      const authoringRoot =
        catalog_roots.find((r) => r.kind === "workspace" && r.read_only !== true) ??
        catalog_roots.find((r) => r.kind === "registered") ??
        catalog_roots[0];
      const browseRoot =
        catalog_roots.find((r) => r.kind === "seeded") ?? authoringRoot;
      const samplePipeline = pipelines.items.find(
        (p) => p.project_root === browseRoot?.project_root,
      );
      const sampleTask = tasks.items.find(
        (t) => t.project_root === browseRoot?.project_root,
      );
      return textResult({
        host: { version: PACKAGE_VERSION },
        providers: deps.providerAuthContext
          ? { note: "Use list_catalog with kind providers for status" }
          : { configured: [] },
        toolchain: toolchainHealthMap(),
        catalog_roots,
        ...toolsetSections(deps),
        next_steps: [
          {
            tool: "list_catalog",
            args: {
              kind: "pipelines",
              ...(authoringRoot ? { project_root: authoringRoot.project_root } : {}),
            },
          },
          {
            tool: "list_catalog",
            args: {
              kind: "tasks",
              ...(authoringRoot ? { project_root: authoringRoot.project_root } : {}),
            },
          },
          {
            tool: "start_run",
            args: {
              ...(authoringRoot
                ? { project_root: authoringRoot.project_root }
                : {}),
              pipeline: samplePipeline?.path ?? "pipelines/demo.pipeline.yaml",
              task_path: sampleTask?.path ?? "tasks/demo.task.yaml",
            },
          },
        ],
      });
    },
  );
}

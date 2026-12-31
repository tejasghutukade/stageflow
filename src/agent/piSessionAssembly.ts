import type {
  DefaultResourceLoader,
  EventBus,
  InlineExtension,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { formatToolName, getServerPrefix } from "pi-mcp-adapter/types";
import {
  createSessionContextWiring,
  type SessionContextWiring,
} from "../compaction/sessionWiring.js";
import { grantNameForMcpTool, isShortenedMcpToolName, type ShortenedMcpTools } from "../config/mcpToolCache.js";
import type { IndependenceLevel } from "../types/stage.js";
import { STAGEFLOW_PI_MCP_EXTENSION_NAME } from "./piIsolatedMcp.js";
import type { OwnerScope } from "../owner/ownerScope.js";
import { warmIsolatedMcpMetadata } from "./piIsolatedMcpProbe.js";
import { createSealedResourceLoader } from "./piSessionFactory.js";
import { createPiSettingsManager } from "./piSettings.js";
import type { StageProviderSupport } from "./providerSupport.js";

export type PiSessionContext = {
  settingsManager: SettingsManager;
  contextWiring: SessionContextWiring;
};

export function createPiSessionContext(options: {
  workingState: boolean;
  independence?: IndependenceLevel;
}): PiSessionContext {
  return {
    settingsManager: createPiSettingsManager(),
    contextWiring: createSessionContextWiring(options),
  };
}

export type PreparedProvider =
  | { ok: true; extensionPaths: string[]; restore?: () => void }
  | { ok: false; error: string };

export function prepareProviderForSession(
  provider: StageProviderSupport | undefined,
  modelRef: string,
): PreparedProvider {
  if (!provider) return { ok: true, extensionPaths: [] };
  const prepared = provider.prepare(modelRef);
  if (prepared.error) return { ok: false, error: prepared.error };
  return {
    ok: true,
    extensionPaths: [...prepared.extensionPaths],
    ...(prepared.restore !== undefined ? { restore: prepared.restore } : {}),
  };
}

export function mcpExtensionTools(loader: DefaultResourceLoader): string[] {
  const inlinePath = `<inline:${STAGEFLOW_PI_MCP_EXTENSION_NAME}>`;
  return loader
    .getExtensions()
    .extensions.filter((ext) => ext.path === inlinePath)
    .flatMap((ext) => [...ext.tools.keys()]);
}

/**
 * The adapter labels each tool with the server's own name for it, so a cut name's full name is the one that shortens to
 * it. Servers whose names overlap can both match, but then with the same full name: the hash covers all of it.
 */
export function shortenedMcpTools(loader: DefaultResourceLoader, servers: readonly string[]): ShortenedMcpTools {
  const inlinePath = `<inline:${STAGEFLOW_PI_MCP_EXTENSION_NAME}>`;
  const fullNames = new Map<string, string>();
  for (const ext of loader.getExtensions().extensions) {
    if (ext.path !== inlinePath) continue;
    for (const [name, { definition }] of ext.tools) {
      if (!isShortenedMcpToolName(name)) continue;
      const tool = definition.label.replace(/^MCP: /, "");
      const server = servers.find((candidate) => formatToolName(tool, candidate, "server") === name);
      if (server === undefined) continue;
      const prefix = getServerPrefix(server, "server");
      fullNames.set(name, `${prefix}_${grantNameForMcpTool(prefix, tool)}`);
    }
  }
  return fullNames;
}

export function mcpToolMetadataMissing(loader: DefaultResourceLoader): boolean {
  return mcpExtensionTools(loader).includes("mcp");
}

export function formatExtensionLoadErrors(loader: DefaultResourceLoader): string | undefined {
  const errors = loader.getExtensions().errors;
  if (errors.length === 0) return undefined;
  return errors.map((e) => `${e.path}: ${e.error}`).join("; ");
}

export type PiSessionAssemblyOptions = {
  cwd: string;
  agentDir: string;
  context: PiSessionContext;
  systemPrompt: string;
  systemPromptIncludesGuidance?: boolean;
  leadingExtensions?: InlineExtension[];
  attached?: {
    extensionFactories?: InlineExtension[];
    eventBus?: EventBus;
  };
  additionalExtensionPaths?: string[];
  additionalSkillPaths?: string[];
  warmMcp?: { servers: Parameters<typeof warmIsolatedMcpMetadata>[0]; cwd: string; owner?: OwnerScope };
};

export type PiSessionAssemblyFailure =
  | { kind: "mcp_warm_failed"; error: unknown }
  | { kind: "mcp_metadata_missing" }
  | { kind: "extension_load_failed"; detail: string };

export type PiSessionAssembly =
  | { ok: true; loader: DefaultResourceLoader }
  | { ok: false; failure: PiSessionAssemblyFailure };

export function composeContextSystemPrompt(
  systemPrompt: string,
  wiring: SessionContextWiring,
): string {
  return wiring.guidance ? `${systemPrompt}\n\n${wiring.guidance}` : systemPrompt;
}

export function composeSessionExtensions(options: {
  leadingExtensions?: InlineExtension[];
  contextWiring: SessionContextWiring;
  attachedExtensions?: InlineExtension[];
}): InlineExtension[] {
  return [
    ...(options.leadingExtensions ?? []),
    ...options.contextWiring.extensions,
    ...(options.attachedExtensions ?? []),
  ];
}

export async function assemblePiSessionLoader(
  options: PiSessionAssemblyOptions,
): Promise<PiSessionAssembly> {
  const { contextWiring, settingsManager } = options.context;
  const loader = createSealedResourceLoader({
    cwd: options.cwd,
    agentDir: options.agentDir,
    settingsManager,
    systemPrompt: options.systemPromptIncludesGuidance
      ? options.systemPrompt
      : composeContextSystemPrompt(options.systemPrompt, contextWiring),
    ...(options.additionalExtensionPaths !== undefined
      ? { additionalExtensionPaths: options.additionalExtensionPaths }
      : {}),
    ...(options.additionalSkillPaths !== undefined && options.additionalSkillPaths.length > 0
      ? { additionalSkillPaths: options.additionalSkillPaths }
      : {}),
    extensionFactories: composeSessionExtensions({
      ...(options.leadingExtensions !== undefined ? { leadingExtensions: options.leadingExtensions } : {}),
      contextWiring,
      ...(options.attached?.extensionFactories !== undefined
        ? { attachedExtensions: options.attached.extensionFactories }
        : {}),
    }),
    ...(options.attached?.eventBus !== undefined ? { eventBus: options.attached.eventBus } : {}),
  });
  await loader.reload();
  if (options.warmMcp !== undefined && mcpToolMetadataMissing(loader)) {
    try {
      await warmIsolatedMcpMetadata(options.warmMcp.servers, {
        cwd: options.warmMcp.cwd,
        ...(options.warmMcp.owner !== undefined ? { owner: options.warmMcp.owner } : {}),
      });
    } catch (error) {
      return { ok: false, failure: { kind: "mcp_warm_failed", error } };
    }
    await loader.reload();
    if (mcpToolMetadataMissing(loader)) {
      return { ok: false, failure: { kind: "mcp_metadata_missing" } };
    }
  }
  const detail = formatExtensionLoadErrors(loader);
  if (detail !== undefined) {
    return { ok: false, failure: { kind: "extension_load_failed", detail } };
  }
  return { ok: true, loader };
}

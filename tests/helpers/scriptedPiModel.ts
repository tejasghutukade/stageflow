import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { ModelAccess } from "../../src/models/modelAccess.js";

export const SCRIPTED_MODEL = "faux-artifacts/tiny";

export type SeenToolResult = { tool: string; isError: boolean; text: string };
export type SeenTurn = { systemPrompt: string; tools: string[]; results: SeenToolResult[] };

/** One scripted tool call per model turn, on a real Pi session. "done" ends the turn. `seen` is what the model was given last. */
export function scriptedPiModel(calls: Array<{ tool: string; args: Record<string, unknown> } | "done">) {
  const faux = createFauxCore({ models: [{ id: "tiny", contextWindow: 100_000, maxTokens: 1000 }] });
  const seen: SeenTurn = { systemPrompt: "", tools: [], results: [] };
  const record = (context: { messages: unknown[] }) => {
    const system = (context.messages as Array<{ role: string; sections?: Record<string, string>; toolsAdded?: { name: string }[] }>)
      .filter((message) => message.role === "system");
    seen.systemPrompt = system.flatMap((message) => Object.values(message.sections ?? {})).join("\n");
    seen.tools = system.flatMap((message) => (message.toolsAdded ?? []).map((tool) => tool.name));
    seen.results = (context.messages as Array<{ role: string; toolName: string; isError: boolean; content: Array<{ text?: string }> }>)
      .filter((message) => message.role === "toolResult")
      .map((message) => ({
        tool: message.toolName,
        isError: message.isError,
        text: message.content.map((part) => part.text ?? "").join(""),
      }));
  };
  faux.setResponses([
    ...calls.map((call) => (context: Parameters<typeof record>[0]) => {
      record(context);
      return call === "done"
        ? fauxAssistantMessage("done")
        : fauxAssistantMessage([fauxToolCall(call.tool, call.args as never)], { stopReason: "toolUse" });
    }),
    (context: Parameters<typeof record>[0]) => {
      record(context);
      return fauxAssistantMessage("done");
    },
  ] as never);
  const modelAccess: ModelAccess = {
    async openModelRuntime() {
      const runtime = await ModelRuntime.create({ refreshOnCreate: false });
      runtime.registerProvider("faux-artifacts", {
        api: faux.api,
        streamSimple: (model, context, options) => faux.streamSimple(model, context, options),
        baseUrl: "http://localhost:0",
        apiKey: "test",
        models: [
          {
            id: "tiny",
            name: "tiny",
            contextWindow: 100_000,
            maxTokens: 1000,
            input: ["text" as const],
            reasoning: false,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          },
        ],
      });
      return runtime;
    },
  };
  return { modelAccess, seen };
}

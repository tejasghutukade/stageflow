/**
 * Host-owned tool output budget for sealed stage sessions. Each non-exempt
 * tool result is measured against the remaining context window; a result that
 * does not fit is written to the stage attempt's artifacts directory and the
 * model sees a path, size, and short preview instead.
 */
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  buildPreview,
  decideToolOutput,
  decideTurnCap,
  estimateTokens,
  IMAGE_BLOCK_EST_TOKENS,
  truncateUtf8,
  UNKNOWN_USAGE_INLINE_MAX_BYTES,
  utf8ByteLength,
  type BudgetDecision,
  type SpillReason,
} from "./toolOutputBudget.js";
import { spillToolOutput, type SpilledToolOutput } from "./toolOutputSpill.js";
import { discardAdapterSpill, readAdapterSpill } from "./adapterSpill.js";

export const STAGEFLOW_TOOL_OUTPUT_EXTENSION_NAME = "stageflow-tool-output";

export type ToolOutputSpillEvent = {
  toolName: string;
  toolCallId: string;
  reason: SpillReason;
  originalBytes: number;
  estTokens: number;
  runRelativePath?: string;
  error?: string;
};

export type ToolOutputBudgetOptions = {
  runWorkspaceDir: string;
  stageId: string;
  attempt: number;
  exempt: ReadonlySet<string>;
  /** Exempt tools that keep output inline but share the per-turn token cap (read, bash). */
  turnCapped?: ReadonlySet<string>;
  onSpill?: (event: ToolOutputSpillEvent) => void;
  /** The built-in tools the session has, so the notice names only those. Left out means all. */
  builtinTools?: readonly string[];
};

type ContentBlock = TextContent | ImageContent;

export function formatSpillNotice(
  spilled: SpilledToolOutput,
  estTokens: number,
  lostReason?: string,
  builtinTools?: readonly string[],
): string {
  const has = (name: string) => builtinTools === undefined || builtinTools.includes(name);
  const readers = [
    ...(has("read") ? ["read it with `read` (offset/limit)"] : []),
    ...(has("grep") ? [has("read") ? "grep it" : "grep that file"] : []),
  ];
  const howToRead = readers.length > 0 ? `${readers.join(" or ")}, and ` : "";
  return [
    `[Tool output saved as stage artifact: ${spilled.runRelativePath}`,
    ` Read path: ${spilled.absolutePath}`,
    ` Size: ${spilled.bytes} bytes, ${spilled.lines} lines (~${estTokens} tokens). Too large to include inline.`,
    lostReason !== undefined
      ? ` The MCP adapter cut this output and the rest is not available (${lostReason}). This file holds only what was returned.`
      : undefined,
    spilled.wrapped
      ? ` Long lines were wrapped at 4 KiB so the file can be paged; the breaks are not part of the data.`
      : undefined,
    spilled.hasLongLines
      ? ` Some JSON lines are long string values${has("bash") ? "; page them with bash (jq, cut -c)" : ""}.`
      : undefined,
    ` It is already a stage artifact: ${howToRead}list`,
    ` this path in the envelope artifacts if the stage output depends on it. Do not copy it.]`,
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

function joinText(content: ContentBlock[]): string {
  return content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

export function createToolOutputBudgetExtension(
  options: ToolOutputBudgetOptions,
): ExtensionFactory {
  return (pi) => {
    let turnLedgerTokens = 0;

    pi.on("message_end", async (event) => {
      if (event.message.role === "assistant") {
        turnLedgerTokens = 0;
      }
      return undefined;
    });

    const capTurnTotal = (
      event: {
        toolName: string;
        toolCallId: string;
        content: ContentBlock[];
        details: unknown;
      },
      ctx: { getContextUsage(): { tokens: number | null; contextWindow: number } | undefined },
    ) => {
      const images = event.content.filter((block) => block.type === "image");
      const resultTokens =
        estimateTokens(utf8ByteLength(joinText(event.content))) +
        images.length * IMAGE_BLOCK_EST_TOKENS;
      const usage = ctx.getContextUsage();
      const verdict = decideTurnCap({
        resultTokens,
        contextWindow: usage?.contextWindow ?? 0,
        knownTokens: usage?.tokens ?? null,
        turnLedgerTokens,
      });
      if (verdict === "inline") {
        turnLedgerTokens += resultTokens;
        return undefined;
      }
      const notice =
        event.toolName === "bash"
          ? `[bash output not returned: this turn's tool results already fill the context budget (this one is ~${resultTokens} tokens). The command already ran; do not run it again. Re-read its output with a read-only command (for example write it to a file earlier, or use grep/head/tail on the files it produced) in a later turn, and keep to one large call per turn.]`
          : `[${event.toolName} output not returned: this turn's tool results already fill the context budget (this one is ~${resultTokens} tokens). Nothing was lost. Call ${event.toolName} again for this one on its own, in a later turn, and keep to one large ${event.toolName} call per turn.]`;
      turnLedgerTokens += estimateTokens(utf8ByteLength(notice));
      options.onSpill?.({
        toolName: event.toolName,
        toolCallId: event.toolCallId,
        reason: "turn_cap_deferred",
        originalBytes: utf8ByteLength(joinText(event.content)),
        estTokens: resultTokens,
      });
      const previousDetails =
        event.details !== null && typeof event.details === "object"
          ? (event.details as Record<string, unknown>)
          : {};
      return {
        content: [{ type: "text" as const, text: notice }],
        details: { ...previousDetails, stageflowToolOutput: { deferred: true, estTokens: resultTokens } },
      };
    };

    pi.on("tool_result", async (event, ctx) => {
      if (event.parentToolCallId !== undefined) return undefined;
      if (options.exempt.has(event.toolName)) {
        if (!options.turnCapped?.has(event.toolName)) return undefined;
        return capTurnTotal(event, ctx);
      }

      const images = event.content.filter(
        (block): block is ImageContent => block.type === "image",
      );
      turnLedgerTokens += images.length * IMAGE_BLOCK_EST_TOKENS;
      const visible = joinText(event.content);
      // A result the MCP adapter already cut is incomplete inline: always spill
      // it, from the adapter's full-output file when that file checks out.
      const adapterSpill = await readAdapterSpill(visible, event.details);
      const text = adapterSpill.kind === "full" ? adapterSpill.text : visible;
      const resultBytes = utf8ByteLength(text);
      const usage = ctx.getContextUsage();
      const decision: BudgetDecision =
        adapterSpill.kind === "none"
          ? decideToolOutput({
              resultBytes,
              contextWindow: usage?.contextWindow ?? 0,
              knownTokens: usage?.tokens ?? null,
              turnLedgerTokens,
            })
          : { kind: "spill", estTokens: estimateTokens(resultBytes), reason: "adapter_truncated" };

      if (decision.kind === "inline") {
        turnLedgerTokens += decision.estTokens;
        return undefined;
      }

      let replacement: string;
      let spillDetails: Record<string, unknown>;
      let fullOutputPath: string | undefined;
      try {
        const spilled = await spillToolOutput({
          runWorkspaceDir: options.runWorkspaceDir,
          stageId: options.stageId,
          attempt: options.attempt,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          text,
        });
        if (adapterSpill.kind === "full") {
          await discardAdapterSpill(adapterSpill.sourcePath);
          fullOutputPath = spilled.absolutePath;
        }
        const notice = formatSpillNotice(
          spilled,
          decision.estTokens,
          adapterSpill.kind === "lost" ? adapterSpill.reason : undefined,
          options.builtinTools,
        );
        replacement = `${notice}\n\n${buildPreview(spilled.body, spilled.json !== undefined ? { json: spilled.json } : {})}`;
        spillDetails = {
          spilled: true,
          path: spilled.runRelativePath,
          bytes: spilled.bytes,
          lines: spilled.lines,
          originalBytes: resultBytes,
          estTokens: decision.estTokens,
          reason: decision.reason,
          ...(adapterSpill.kind === "lost" ? { incomplete: true } : {}),
        };
        options.onSpill?.({
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          reason: decision.reason,
          originalBytes: resultBytes,
          estTokens: decision.estTokens,
          runRelativePath: spilled.runRelativePath,
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        replacement = `${truncateUtf8(text, UNKNOWN_USAGE_INLINE_MAX_BYTES)}\n\n[Tool output truncated: original ${resultBytes} bytes. Saving the full output as a stage artifact failed: ${message}]`;
        spillDetails = {
          spilled: false,
          originalBytes: resultBytes,
          estTokens: decision.estTokens,
          reason: decision.reason,
          error: message,
        };
        options.onSpill?.({
          toolName: event.toolName,
          toolCallId: event.toolCallId,
          reason: decision.reason,
          originalBytes: resultBytes,
          estTokens: decision.estTokens,
          error: message,
        });
      }

      turnLedgerTokens += estimateTokens(utf8ByteLength(replacement));
      const previousDetails =
        event.details !== null && typeof event.details === "object"
          ? (event.details as Record<string, unknown>)
          : {};
      const outputGuard = previousDetails.outputGuard;
      return {
        content: [{ type: "text" as const, text: replacement }, ...images],
        details: {
          ...previousDetails,
          ...(fullOutputPath !== undefined &&
          outputGuard !== null &&
          typeof outputGuard === "object"
            ? { outputGuard: { ...outputGuard, fullOutputPath } }
            : {}),
          stageflowToolOutput: spillDetails,
        },
      };
    });
  };
}

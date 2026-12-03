---
layout: default
title: Effect migration spike, wave 16
---

# Effect migration spike, wave 16

MCP tool handlers. The list is [effect-migration-remaining.md](effect-migration-remaining.md). Rules: [effect-migration.md](effect-migration.md).

Expected failures still return `textResult(data, true)` from `src/mcp/toolResults.ts`. They do not start throwing. Tool schemas stay Zod. Descriptions still must not contain `/api/`. `$schema` stays stripped. `McpToolDeps` stays a bag. Do not collapse it into one optional service.

```text
Read docs/effect-migration.md and the package <id> in docs/effect-migration-spike-wave16.md.
Do that package only.
```

| Order | Package | File | Starts when |
| --- | --- | --- | --- |
| 1 | P1 | `src/mcp/validateMcpKinds.ts` and the validate tool in `src/mcp/tools.ts` | Wave 15 is in |
| 2 | P2 | The start-run tool in `src/mcp/tools.ts` or `src/mcp/controlTools.ts`, whichever calls the host start | P1 |
| 3 | P3 | `src/mcp/evalTools.ts` | P2 |
| 4 | P4 | `src/mcp/agentTools.ts` | P3 |
| 5 | P5 | The remaining tool files under `src/mcp/` that still `await` a dep. One file per time this package is repeated. The worker names the file in the PR and does not take a second file | P4 |

### Shared change

**Owns.** That file.

**Change.** Awaited dep calls use `runEffect` / `Effect.tryPromise`. A `PipelineValidationError`, `PipelinePreflightError`, or `CatalogSourceError` still becomes the existing `isError` JSON, not a thrown MCP failure. Eval tools do not log the run token. Agent tools do not include eval sessions.

**Leave.** `src/mcp/defineTool.ts` and `src/toolkit/meta.ts`. `src/mcp/server.ts` transport `close`.

**Verify.** `npx vitest run tests/mcp.toolsList.test.ts tests/mcp.startRunParity.test.ts --hookTimeout 60000` and the test for the tool file you edited. `npm run typecheck`.

**Done.** `isError` and the JSON keys for that tool are unchanged.

## After P5

P5 repeats until `src/mcp/*.ts` tool handlers that perform I/O import `runEffect` or only forward to a handler that does. Then stop. CLI is [wave 17](effect-migration-spike-wave17.md).

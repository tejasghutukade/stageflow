import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelAccess, OpenModelRuntimeInput } from "../src/models/modelAccess.js";
import {
  createWorkshopDraftContext,
  emptyDraftPackage,
  readDraftFromContext,
  WORKSHOP_AUTHOR_PROFILE_ID,
} from "../src/operatorAgent/index.js";
import { createOperatorAgentHost } from "../src/operatorAgent/host.js";
import {
  createPiOperatorAgentModel,
  openDefaultPiSession,
  OPERATOR_EXECUTOR_REFUSAL,
} from "../src/operatorAgent/piModel.js";
import { createWorkshopAuthorProfile } from "../src/operatorAgent/profiles/workshopAuthor.js";
import { LOCAL_OWNER } from "../src/owner/ownerScope.js";

const PROVIDER = "faux-operator";
const MODEL = "tiny";
const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "sf-operator-step-"));
  dirs.push(root);
  const authPath = path.join(root, "creds", "auth.json");
  await mkdir(path.dirname(authPath), { recursive: true });
  await writeFile(authPath, JSON.stringify({ [PROVIDER]: { type: "api_key", key: "x" } }));
  const faux = createFauxCore({ models: [{ id: MODEL, contextWindow: 100_000, maxTokens: 1000 }] });
  const opened: OpenModelRuntimeInput[] = [];
  const modelAccess: ModelAccess = {
    async openModelRuntime(input) {
      opened.push(input);
      const runtime = await ModelRuntime.create({ refreshOnCreate: false });
      runtime.registerProvider(PROVIDER, {
        api: faux.api,
        streamSimple: (model, context, options) => faux.streamSimple(model, context, options),
        baseUrl: "http://localhost:0",
        apiKey: "test",
        models: [{
          id: MODEL,
          name: MODEL,
          contextWindow: 100_000,
          maxTokens: 1000,
          input: ["text"],
          reasoning: false,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        }],
      });
      return runtime;
    },
  };
  const options = {
    owner: LOCAL_OWNER,
    cwd: root,
    agentDir: path.join(root, "agent"),
    authPath,
    modelAccess,
    resolveModelId: () => `${PROVIDER}/${MODEL}`,
  };
  return { root, faux, opened, authPath, options, modelAccess: options.modelAccess };
}

function toolResultTexts(messages: readonly unknown[]): string[] {
  return messages
    .filter((m): m is { role: string; content: Array<{ type: string; text?: string }> } =>
      typeof m === "object" && m !== null && (m as { role?: unknown }).role === "toolResult")
    .map((m) => m.content.map((c) => c.text ?? "").join(""));
}

function openWorkshop(options: Awaited<ReturnType<typeof fixture>>["options"]) {
  const model = createPiOperatorAgentModel(options);
  const host = createOperatorAgentHost(model, [createWorkshopAuthorProfile()]);
  const session = host.openSession({
    profileId: WORKSHOP_AUTHOR_PROFILE_ID,
    context: createWorkshopDraftContext(emptyDraftPackage("demo")),
  });
  return {
    session,
    close: async () => {
      session.close();
      await model.dispose();
    },
  };
}

describe("operator agent sessions open through the session step", () => {
  it("a Workshop turn calls its tool through a real Pi session opened with purpose operator", async () => {
    const { faux, opened, authPath, options } = await fixture();
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("create_stage", {
        id: "intake",
        system_prompt: "Collect intake",
        summary: "intake form",
      })),
      fauxAssistantMessage("Added the intake stage."),
    ]);
    const workshop = openWorkshop(options);
    try {
      const events = await workshop.session.send("add an intake stage");
      expect(events.find((e) => e.type === "error")).toBeUndefined();
      expect(events).toContainEqual(expect.objectContaining({ type: "tool_result", name: "create_stage" }));
      expect(events).toContainEqual({ type: "message", role: "assistant", text: "Added the intake stage." });
      expect(readDraftFromContext(workshop.session.getContext()).pipeline.stages.map((stage) => stage.id)).toContain("intake");
      expect(opened).toEqual([{ owner: LOCAL_OWNER, purpose: "operator", binding: { authPath } }]);
    } finally {
      await workshop.close();
    }
  });

  it("Workshop sessions do not expose bash", async () => {
    const { root, faux, options } = await fixture();
    const marker = path.join(root, "ran");
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("bash", { command: `touch ${marker}` })),
      fauxAssistantMessage("ok"),
    ]);
    const workshop = openWorkshop(options);
    try {
      const events = await workshop.session.send("run something");
      expect(events.find((e) => e.type === "error")).toBeUndefined();
      expect(faux.state.callCount).toBe(2);
      expect(existsSync(marker)).toBe(false);
    } finally {
      await workshop.close();
    }
  });

  it("refuses a named built-in through the refusing executor, so nothing runs on the Host", async () => {
    const { root, faux, authPath, modelAccess, options } = await fixture();
    const marker = path.join(root, "ran");
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("bash", { command: `touch ${marker}` })),
      fauxAssistantMessage("ok"),
    ]);
    const handle = await openDefaultPiSession(
      {
        owner: LOCAL_OWNER,
        cwd: root,
        agentDir: path.join(root, "agent"),
        systemPrompt: "operator test",
        toolNames: ["bash"],
        customTools: [],
        modelId: options.resolveModelId!(),
        authPath,
        binding: { authPath },
      },
      modelAccess,
    );
    try {
      await handle.session.prompt("run something");
      const messages = handle.session.agent?.state.messages;
      expect(toolResultTexts(messages ?? [])[0]).toContain(OPERATOR_EXECUTOR_REFUSAL);
      expect(existsSync(marker)).toBe(false);
    } finally {
      await handle.shutdown();
    }
  });
});

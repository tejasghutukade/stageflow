import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { openRouterOverrideMaxTokens } from "../src/agent/openRouterOutputCap.js";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("OpenRouter modelOverrides maxTokens", () => {
  it("reads an explicit models.json override from the runtime Pi already applied", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "sf-or-override-"));
    dirs.push(root);
    const modelsPath = path.join(root, "models.json");
    await writeFile(
      modelsPath,
      JSON.stringify({
        providers: {
          openrouter: {
            modelOverrides: {
              "z-ai/glm-5.3-flash": { maxTokens: 65_536 },
            },
          },
        },
      }),
    );
    const runtime = await ModelRuntime.create({
      modelsPath,
      authPath: path.join(root, "auth.json"),
      refreshOnCreate: false,
    });
    expect(
      openRouterOverrideMaxTokens(
        runtime as unknown as {
          config?: { getProvider?: (id: string) => { modelOverrides?: Record<string, { maxTokens?: number }> } | undefined };
        },
        { provider: "openrouter", id: "z-ai/glm-5.3-flash" },
      ),
    ).toBe(65_536);
    const model = runtime.getModel("openrouter", "z-ai/glm-5.3-flash");
    expect(model?.maxTokens).toBe(65_536);
  });
});

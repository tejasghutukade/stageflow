import { describe, expect, it } from "vitest";
import { createTerminalAuthInteraction } from "../src/cli/terminalAuthInteraction.js";

describe("terminal sign-in", () => {
  function interaction() {
    const asked: string[] = [];
    return {
      asked,
      ui: createTerminalAuthInteraction({
        write: () => undefined,
        promptLine: async (message) => (asked.push(message), "device_code"),
      }),
    };
  }
  const select = (ids: string[]) => ({
    type: "select" as const,
    message: "Select login method:",
    options: ids.map((id) => ({ id, label: id })),
  });

  it("keeps Anthropic's browser sign-in without asking", async () => {
    const { asked, ui } = interaction();
    expect(await ui.prompt(select(["browser", "copy_code"]))).toBe("browser");
    expect(asked).toEqual([]);
  });

  it("still asks when a provider offers another choice", async () => {
    const { asked, ui } = interaction();
    expect(await ui.prompt(select(["browser", "device_code"]))).toBe("device_code");
    expect(asked).toHaveLength(1);
  });
});

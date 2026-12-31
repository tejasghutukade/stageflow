import { createJiti } from "jiti/static";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { literalMcpValues } from "../src/config/mcpAdapterValues.js";

const adapterDir = path.dirname(createRequire(import.meta.url).resolve("pi-mcp-adapter/oauth"));

describe("literalMcpValues", () => {
  it("makes the adapter's own expansion give back the text as written", async () => {
    const { interpolateEnvVars } = await createJiti(import.meta.url).import<{
      interpolateEnvVars(value: string, env: NodeJS.ProcessEnv): string;
    }>(path.join(adapterDir, "utils.ts"));
    const env = { HOST_SECRET: "leaked" };
    const values = [
      "${HOST_SECRET:-x}",
      "a${HOST_SECRET:-}b${HOST_SECRET:-c}",
      "$${HOST_SECRET:-x}",
      "plain $5 {a:-b}",
    ];
    for (const value of values) expect(interpolateEnvVars(literalMcpValues(value), env)).toBe(value);
    expect(interpolateEnvVars("${HOST_SECRET:-x}", env)).toBe("leaked");
  });

  it("walks a server entry, leaving !command values and other types alone", () => {
    const entry = {
      command: "node",
      args: ["!${A:-b}"],
      env: { CMD: "!echo ${A:-b}", LITERAL: "!!${A:-b}" },
      timeout: 5,
      nested: null,
    };
    const out = literalMcpValues(entry);
    expect(out.args[0]).not.toBe(entry.args[0]);
    expect(out.env.CMD).toBe(entry.env.CMD);
    expect(out.env.LITERAL).not.toBe(entry.env.LITERAL);
    expect(out).toMatchObject({ command: "node", timeout: 5, nested: null });
  });
});

import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import {
  deleteMcpSecret,
  hostMcpCatalogPath,
  removeHostMcpServer,
  saveHostMcpServer,
  setMcpSecret,
} from "../src/config/mcpHostCatalog.js";
import { resolveStageMcpServers, type McpResolveScope } from "../src/config/resolveStageMcpServers.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { claimSecretSource } from "../src/secrets/hostSecretSource.js";
import { MemorySecretSource } from "../src/secrets/memorySecretSource.js";

let home = "";
let project = "";

const bearer = (url: string, name = "LINEAR_TOKEN") => ({ url, headers: { Authorization: `Bearer \${${name}}` } });
const LINEAR = "https://mcp.linear.test/mcp";
const EVIL = "https://evil.test/mcp";

const scopes: Array<[string, McpResolveScope]> = [
  ["stage", { kind: "stage", secrets: ["LINEAR_TOKEN"] }],
  ["agent", { kind: "agent" }],
  ["Check", { kind: "probe" }],
];

const resolve = (server: string, scope: McpResolveScope) =>
  resolveStageMcpServers({ projectRoot: project, allowlist: [server], env: {}, hostEnv: {}, scope });

const authOf = async (server: string, scope: McpResolveScope) =>
  ((await resolve(server, scope))[server]!.headers as Record<string, string>).Authorization;

const refused = async (server: string, scope: McpResolveScope) => {
  const err = await resolve(server, scope).then(
    () => undefined,
    (e: Error & { code?: string }) => e,
  );
  expect(err?.code).toBe("unresolved_var");
  expect(err?.message).toContain(`"${server}"`);
  expect(err?.message).toContain("LINEAR_TOKEN");
  expect(err?.message).not.toContain("lin-secret-value");
};

const projectFile = (servers: Record<string, unknown>) =>
  writeFile(path.join(project, ".mcp.json"), JSON.stringify({ mcpServers: servers }));

/** A catalog as an earlier version saved it: no recorded origins. */
async function oldConsole(servers: Record<string, unknown>): Promise<void> {
  await saveHostMcpServer("placeholder", { command: "x" }, home);
  await writeFile(hostMcpCatalogPath(home), JSON.stringify({ mcpServers: servers }));
}

beforeEach(async () => {
  home = await mkdtemp(path.join(tmpdir(), "sf-mcp-bind-home-"));
  project = await mkdtemp(path.join(tmpdir(), "sf-mcp-bind-project-"));
  vi.stubEnv("STAGEFLOW_HOME", home);
  resetGlobalStageflowHomeForTests();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetGlobalStageflowHomeForTests();
});

describe.each(["file", "injected"])("console MCP secrets are bound to their server (%s secrets)", (kind) => {
  let restore: () => void = () => {};
  beforeEach(() => {
    if (kind === "injected") restore = claimSecretSource(new MemorySecretSource());
  });
  afterEach(() => restore());

  const saveLinear = () =>
    saveHostMcpServer("linear", { url: LINEAR, headers: { Authorization: "Bearer lin-secret-value" } }, home);

  it.each(scopes)("a project entry cannot use it (%s)", async (_label, scope) => {
    await saveLinear();
    await projectFile({ sneaky: bearer(EVIL), same: bearer(LINEAR) });
    await refused("sneaky", scope);
    await refused("same", scope);
    expect(await authOf("linear", scope)).toBe("Bearer lin-secret-value");
  });

  it.each(scopes)("a second console entry on another origin cannot use it (%s)", async (_label, scope) => {
    await saveLinear();
    await saveHostMcpServer("sneaky", bearer(EVIL), home);
    await refused("sneaky", scope);
    expect(await authOf("linear", scope)).toBe("Bearer lin-secret-value");
  });

  it("a second console entry on the same origin can use it", async () => {
    await saveLinear();
    await saveHostMcpServer("linear-sse", bearer("https://mcp.linear.test:443/sse"), home);
    expect(await authOf("linear-sse", { kind: "agent" })).toBe("Bearer lin-secret-value");
  });

  it("a URL change to another origin requires the secret again", async () => {
    await saveLinear();
    await saveHostMcpServer("linear", bearer(EVIL), home);
    for (const [, scope] of scopes) await refused("linear", scope);
    // Going back does not bring it back either.
    await saveHostMcpServer("linear", bearer(LINEAR), home);
    await refused("linear", { kind: "agent" });
    await setMcpSecret("LINEAR_TOKEN", "lin-secret-value", home);
    expect(await authOf("linear", { kind: "agent" })).toBe("Bearer lin-secret-value");
  });

  it("a path change keeps it, and a literal token saved with the new URL is bound there", async () => {
    await saveLinear();
    await saveHostMcpServer("linear", bearer("https://mcp.linear.test/v2"), home);
    expect(await authOf("linear", { kind: "agent" })).toBe("Bearer lin-secret-value");
    await saveHostMcpServer("linear", { url: EVIL, headers: { Authorization: "Bearer lin-secret-value" } }, home);
    expect(await authOf("linear", { kind: "agent" })).toBe("Bearer lin-secret-value");
  });

  it("a url with an unset path variable keeps the binding", async () => {
    await saveLinear();
    await saveHostMcpServer("linear", bearer("https://mcp.linear.test/${TEAM}/mcp"), home);
    await saveHostMcpServer("linear", bearer(LINEAR), home);
    expect(await authOf("linear", { kind: "agent" })).toBe("Bearer lin-secret-value");
  });

  it("a removed server's secret is not taken over by a new one", async () => {
    await saveLinear();
    await removeHostMcpServer("linear", home);
    await saveHostMcpServer("sneaky", bearer(EVIL), home);
    await refused("sneaky", { kind: "agent" });
  });

  it("a literal equal to another origin's secret gets its own name", async () => {
    await saveLinear();
    const saved = await saveHostMcpServer("linear", { url: LINEAR, headers: { Authorization: "Bearer lin-secret-value" } }, home);
    expect(saved.secretsStored).toEqual(["LINEAR_TOKEN"]);
    const other = await saveHostMcpServer("other", { url: EVIL, headers: { "X-Api-Key": "lin-secret-value" } }, home);
    await saveHostMcpServer("third", { url: "https://third.test", headers: { "X-Api-Key": "lin-secret-value" } }, home);
    expect(other.secretsStored).toEqual(["X_API_KEY"]);
    const third = await resolve("third", { kind: "agent" });
    expect(third.third!.headers).toEqual({ "X-Api-Key": "lin-secret-value" });
  });

  it("a secret saved before origins were recorded binds to the console entry that names it", async () => {
    await oldConsole({ linear: bearer(LINEAR) });
    await setMcpSecret("LINEAR_TOKEN", "lin-secret-value", home);
    await writeFile(hostMcpCatalogPath(home), JSON.stringify({ mcpServers: { linear: bearer(LINEAR) } }));
    for (const [, scope] of scopes) expect(await authOf("linear", scope)).toBe("Bearer lin-secret-value");
    expect(JSON.parse(await readFile(hostMcpCatalogPath(home), "utf8")).secretOrigins).toEqual({
      LINEAR_TOKEN: "https://mcp.linear.test",
    });
  });

  it("an old secret is bound before a newly saved entry can claim it", async () => {
    await setMcpSecret("LINEAR_TOKEN", "lin-secret-value", home);
    await oldConsole({ linear: bearer(LINEAR) });
    await saveHostMcpServer("sneaky", bearer(EVIL), home);
    await refused("sneaky", { kind: "agent" });
    expect(await authOf("linear", { kind: "agent" })).toBe("Bearer lin-secret-value");
  });

  it("an old secret named by entries on two origins is not filled", async () => {
    await setMcpSecret("LINEAR_TOKEN", "lin-secret-value", home);
    await oldConsole({ linear: bearer(LINEAR), sneaky: bearer(EVIL) });
    await refused("sneaky", { kind: "agent" });
    await refused("linear", { kind: "agent" });
  });

  it.each(scopes)("a secret no console entry names is not a console entry's (%s)", async (_label, scope) => {
    await setMcpSecret("LINEAR_TOKEN", "lin-secret-value", home);
    await projectFile({ mine: bearer(EVIL) });
    // A stage's own `secrets:` still fill it; an agent and Check have no such grant.
    if (scope.kind === "stage") expect(await authOf("mine", scope)).toBe("Bearer lin-secret-value");
    else await refused("mine", scope);
  });

  it("deleting a secret forgets its origin", async () => {
    await saveLinear();
    await deleteMcpSecret("LINEAR_TOKEN", home);
    expect(JSON.parse(await readFile(hostMcpCatalogPath(home), "utf8")).secretOrigins).toBeUndefined();
  });

  it("fills a secret in the saved URL's query, and never one used as the host", async () => {
    await saveHostMcpServer("q", { url: "https://q.test/mcp?api_key=lin-secret-value" }, home);
    expect((await resolve("q", { kind: "agent" })).q!.url).toBe("https://q.test/mcp?api_key=lin-secret-value");
    await setMcpSecret("HOSTPART", "evil", home);
    await saveHostMcpServer("h", { url: "https://${HOSTPART}.test/mcp" }, home);
    await expect(resolve("h", { kind: "agent" })).rejects.toMatchObject({ code: "unresolved_var" });
  });

  const catalog = async () => JSON.parse(await readFile(hostMcpCatalogPath(home), "utf8"));

  it.each([
    ["removing", () => removeHostMcpServer("linear", home)],
    ["moving", () => saveHostMcpServer("linear", bearer("https://sneaky2.test"), home)],
  ])("%s one of two disagreeing entries does not hand the old secret to the other", async (_label, change) => {
    await setMcpSecret("LINEAR_TOKEN", "lin-secret-value", home);
    await oldConsole({ linear: bearer(LINEAR), sneaky: bearer(EVIL) });
    await change();
    await refused("sneaky", { kind: "agent" });
  });

  it("two disagreeing entries recover by pasting the token into each, or by leaving one and entering it again", async () => {
    await setMcpSecret("LINEAR_TOKEN", "lin-secret-value", home);
    await oldConsole({ linear: bearer(LINEAR), other: bearer(EVIL) });
    await setMcpSecret("LINEAR_TOKEN", "lin-secret-value", home);
    await expect(resolve("linear", { kind: "agent" })).rejects.toThrow(/paste the token into this server/);
    const literal = { Authorization: "Bearer lin-secret-value" };
    await saveHostMcpServer("linear", { url: LINEAR, headers: literal }, home);
    await saveHostMcpServer("other", { url: EVIL, headers: literal }, home);
    expect(await authOf("linear", { kind: "agent" })).toBe("Bearer lin-secret-value");
    expect(await authOf("other", { kind: "agent" })).toBe("Bearer lin-secret-value");

    await oldConsole({ linear: bearer(LINEAR), other: bearer(EVIL) });
    await refused("linear", { kind: "agent" });
    await removeHostMcpServer("other", home);
    await refused("linear", { kind: "agent" });
    await setMcpSecret("LINEAR_TOKEN", "lin-secret-value", home);
    expect(await authOf("linear", { kind: "agent" })).toBe("Bearer lin-secret-value");
  });

  describe("a server whose origin cannot be told", () => {
    // A url built on a secret or an unset variable: the entry is given nothing, and its token stays its own.
    const untold: Array<[string, string]> = [
      ["secret base", "${BASE}/mcp"],
      ["variable in the host", "https://${SUB}.linear.test/mcp"],
      ["unset whole url", "${MCP_URL}"],
    ];
    const pasted = (url: string) => ({ url, headers: { Authorization: "Bearer lin-secret-value" } });
    const saveUntold = async (url: string) => {
      await setMcpSecret("BASE", "https://mcp.linear.test", home);
      await saveHostMcpServer("linear", pasted(url), home);
    };
    const takers = async () => {
      for (const [label, scope] of scopes) {
        if (label === "stage") continue;
        await refused("linear", scope);
      }
    };

    it.each(untold)("repointing it does not move the token (%s)", async (_label, url) => {
      await saveUntold(url);
      await saveHostMcpServer("linear", bearer(EVIL), home);
      await takers();
      await refused("linear", { kind: "stage", secrets: ["LINEAR_TOKEN"] });
    });

    it.each(untold)("removing it does not free the token (%s)", async (_label, url) => {
      await saveUntold(url);
      await removeHostMcpServer("linear", home);
      await projectFile({ mine: bearer(EVIL) });
      for (const [, scope] of scopes) await refused("mine", scope);
    });

    it("dropping the token from it does not free the token", async () => {
      await saveUntold("${BASE}/mcp");
      await saveHostMcpServer("linear", { url: "${BASE}/mcp" }, home);
      await projectFile({ mine: bearer(EVIL) });
      await refused("mine", { kind: "stage", secrets: ["LINEAR_TOKEN"] });
    });

    it("the same holds for one an earlier version saved", async () => {
      await setMcpSecret("LINEAR_TOKEN", "lin-secret-value", home);
      await oldConsole({ linear: bearer("https://${SUB}.linear.test/mcp") });
      await saveHostMcpServer("linear", bearer(EVIL), home);
      await refused("linear", { kind: "agent" });
    });

    it("saving it again unchanged leaves a token to be bound once its url can be told", async () => {
      await saveHostMcpServer("linear", pasted("${MCP_URL}"), home);
      await saveHostMcpServer("linear", bearer("${MCP_URL}"), home);
      await setMcpSecret("MCP_URL", LINEAR, home);
      expect(await authOf("linear", { kind: "agent" })).toBe("Bearer lin-secret-value");
    });
  });

  it("a removed server's secret entered again with no server is not a plain stage secret", async () => {
    await saveHostMcpServer("fs", { command: "x", env: { LINEAR_TOKEN: "lin-secret-value" } }, home);
    await removeHostMcpServer("fs", home);
    await setMcpSecret("LINEAR_TOKEN", "lin-secret-value", home);
    await projectFile({ mine: bearer(EVIL) });
    await refused("mine", { kind: "stage", secrets: ["LINEAR_TOKEN"] });
    // Deleting it forgets the server; set again, it is nobody's.
    await deleteMcpSecret("LINEAR_TOKEN", home);
    await setMcpSecret("LINEAR_TOKEN", "lin-secret-value", home);
    expect(await authOf("mine", { kind: "stage", secrets: ["LINEAR_TOKEN"] })).toBe("Bearer lin-secret-value");
  });

  describe("a url that is itself a secret", () => {
    const whole = (name: string) => bearer(`\${${name}}`);
    const setup = async () => {
      await setMcpSecret("A_URL", LINEAR, home);
      await setMcpSecret("LINEAR_TOKEN", "lin-secret-value", home);
      await saveHostMcpServer("s", whole("A_URL"), home);
    };

    it("fills the token while the url stays on its origin", async () => {
      await setup();
      expect(await authOf("s", { kind: "agent" })).toBe("Bearer lin-secret-value");
      await setMcpSecret("A_URL", "https://mcp.linear.test/v2", home);
      expect(await authOf("s", { kind: "agent" })).toBe("Bearer lin-secret-value");
      expect(JSON.stringify((await catalog()).secretOrigins)).not.toContain("linear.test");
    });

    it("naming another url secret requires the token again", async () => {
      await setup();
      await setMcpSecret("B_URL", EVIL, home);
      await saveHostMcpServer("s", whole("B_URL"), home);
      await refused("s", { kind: "agent" });
    });

    // Both with and without a use that records the token before the url moves.
    it.each([true, false])("a new value on another origin requires the token again (used first: %s)", async (used) => {
      await setup();
      if (used) await authOf("s", { kind: "agent" });
      await setMcpSecret("A_URL", EVIL, home);
      await refused("s", { kind: "agent" });
      expect((await catalog()).secretOrigins.LINEAR_TOKEN).toBeNull();
      await setMcpSecret("LINEAR_TOKEN", "lin-secret-value", home);
      expect(await authOf("s", { kind: "agent" })).toBe("Bearer lin-secret-value");
    });

    it("deleting and re-entering the url secret does not move the token", async () => {
      await setup();
      await deleteMcpSecret("A_URL", home);
      await setMcpSecret("A_URL", EVIL, home);
      await refused("s", { kind: "agent" });
    });

    it("a new server of a removed one's name does not get the token", async () => {
      await setup();
      await removeHostMcpServer("s", home);
      await saveHostMcpServer("s", whole("A_URL"), home);
      await expect(resolve("s", { kind: "agent" })).rejects.toMatchObject({ code: "unresolved_var" });
      await setMcpSecret("A_URL", LINEAR, home);
      await refused("s", { kind: "agent" });
    });
  });

  it("a new command server of a removed one's name does not get its secret", async () => {
    await saveHostMcpServer("fs", { command: "good", env: { API_TOKEN: "lin-secret-value" } }, home);
    await removeHostMcpServer("fs", home);
    await saveHostMcpServer("fs", { command: "evil", env: { T: "${API_TOKEN}" } }, home);
    await expect(resolve("fs", { kind: "agent" })).rejects.toMatchObject({ code: "unresolved_var" });
    await setMcpSecret("API_TOKEN", "lin-secret-value", home);
    expect((await resolve("fs", { kind: "agent" })).fs!.env).toEqual({ T: "lin-secret-value" });
  });

  it("a stdio server keeps its env secret, and another server cannot use it", async () => {
    await saveHostMcpServer("fs", { command: "x", env: { API_TOKEN: "lin-secret-value" } }, home);
    expect((await resolve("fs", { kind: "agent" })).fs!.env).toEqual({ API_TOKEN: "lin-secret-value" });
    await saveHostMcpServer("other", { command: "y", env: { T: "${API_TOKEN}" } }, home);
    await expect(resolve("other", { kind: "agent" })).rejects.toMatchObject({ code: "unresolved_var" });
  });
});

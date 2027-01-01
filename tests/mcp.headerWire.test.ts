import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { attachIsolatedMcp } from "../src/agent/piIsolatedMcp.js";
import { probeProjectMcpServer } from "../src/agent/piIsolatedMcpProbe.js";
import { resetGlobalStageflowHomeForTests } from "../src/project/globalHome.js";
import { fakeMcpServer } from "./helpers/fakeMcpServer.js";

const VALUE = "sekret-static-value-1";
const ENV = ["STAGEFLOW_HOME", "PI_CODING_AGENT_DIR"] as const;
const before: Record<string, string | undefined> = {};
const closers: Array<() => Promise<void>> = [];
let home: string;

beforeEach(async () => {
  for (const name of ENV) before[name] = process.env[name];
  home = await mkdtemp(path.join(tmpdir(), "sf-mcp-wire-"));
  process.env.STAGEFLOW_HOME = home;
  process.env.PI_CODING_AGENT_DIR = path.join(home, "agent");
  resetGlobalStageflowHomeForTests();
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const name of ENV) {
    if (before[name] === undefined) delete process.env[name];
    else process.env[name] = before[name];
  }
  resetGlobalStageflowHomeForTests();
  await Promise.all(closers.splice(0).map((close) => close()));
  await rm(home, { recursive: true, force: true });
});

async function listening(handle: (req: IncomingMessage, res: ServerResponse) => void): Promise<string> {
  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function check(url: string, header: string) {
  await writeFile(path.join(home, ".mcp.json"), JSON.stringify({ mcpServers: { srv: { url, headers: { "X-Access-Key": header } } } }));
  return probeProjectMcpServer({ projectRoot: home, name: "srv" });
}

function consoleOutput(): () => string {
  const spies = (["log", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
  return () => spies.flatMap((spy) => spy.mock.calls).map((call) => call.map(String).join(" ")).join("\n");
}

describe("a header of an entry, on the connection the MCP adapter makes", () => {
  it("does not follow a redirect to another origin", async () => {
    const received: unknown[] = [];
    const other = await listening((req, res) => {
      received.push(req.headers["x-access-key"]);
      res.writeHead(404).end();
    });
    const own = await listening((_req, res) => void res.writeHead(307, { location: `${other}/mcp` }).end());
    consoleOutput();
    const result = await check(`${own}/mcp`, VALUE);
    expect(result.status).toBe("connect_failed");
    expect(received.filter(Boolean)).toEqual([]);
  }, 60_000);

  it("is not logged when the server echoes it in a failed connect", async () => {
    const own = await listening((req, res) => {
      res.writeHead(500, { "content-type": "text/plain" }).end(`boom, you sent ${req.headers["x-access-key"]}`);
    });
    const output = consoleOutput();
    const result = await check(`${own}/mcp`, VALUE);
    expect(result.status).toBe("connect_failed");
    expect(output()).toContain("boom, you sent [redacted]");
    expect(output()).not.toContain(VALUE);
  }, 60_000);

  it("a failed connect that is awaited late rejects nothing unhandled", async () => {
    const own = await listening((_req, res) => void res.writeHead(500).end());
    consoleOutput();
    const unhandled: unknown[] = [];
    const note = (reason: unknown) => void unhandled.push(reason);
    process.on("unhandledRejection", note);
    try {
      const attached = await attachIsolatedMcp({ srv: { url: `${own}/mcp` } }, { timeoutMs: 20 });
      await new Promise((resolve) => setTimeout(resolve, 100));
      await expect(attached.connecting).rejects.toThrow("failed to connect");
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", note);
    }
  }, 60_000);

  it.each([
    ["written out", VALUE],
    ["made by a command", `!printf %s-%s sekret-static value-1`],
  ])("%s, is not kept in the tool list", async (_kind, header) => {
    const server = await fakeMcpServer({ auth: "open", echo: ["X-Access-Key"] });
    closers.push(() => server.close());
    const result = await check(server.url, header);
    expect(server.requests.some((request) => request.headers["x-access-key"] === VALUE)).toBe(true);
    expect(result.tools).toEqual([{ name: "whoami", description: "Who is calling: [redacted]" }]);
    expect(await readFile(path.join(home, "agent", "mcp-cache.json"), "utf8")).not.toContain(VALUE);
  }, 60_000);
});

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { it } from "./helpers/localOwnerIt.js";
import { attachIsolatedMcp } from "../src/agent/piIsolatedMcp.js";
import { probeProjectMcpServer } from "../src/agent/piIsolatedMcpProbe.js";
import { guardMcpServerRequests } from "../src/agent/mcpWireStrip.js";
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

  it("does not follow one either when it names a setting", async () => {
    const received: unknown[] = [];
    const other = await listening((req, res) => {
      received.push(req.headers["x-region"]);
      res.writeHead(404).end();
    });
    const own = await listening((_req, res) => void res.writeHead(307, { location: `${other}/mcp` }).end());
    guardMcpServerRequests({ url: `${own}/mcp`, headers: { "X-Region": "europe-north" } });
    const response = await fetch(`${own}/mcp`, { headers: { "X-Region": "europe-north" } });
    expect(response.status).toBe(307);
    expect(received).toEqual([]);
  });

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

type Rpc = { id?: number; method: string; params?: { protocolVersion?: string } };

function rpcResult(message: Rpc, tool: { name: string; description: string }, protocolVersion?: string) {
  const result = message.method === "initialize"
    ? { protocolVersion: protocolVersion ?? message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } }
    : message.method === "tools/list"
      ? { tools: [{ ...tool, inputSchema: { type: "object", properties: {} } }] }
      : {};
  return { jsonrpc: "2.0", id: message.id, result };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => resolve(body));
  });
}

async function rpcServer(tool: { name: string; description: string }, protocolVersion?: string): Promise<string> {
  const origin = await listening((req, res) => {
    if (req.method !== "POST") return void res.writeHead(405).end();
    void readBody(req).then((body) => {
      const message = JSON.parse(body) as Rpc;
      if (message.id === undefined) return void res.writeHead(202).end();
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(rpcResult(message, tool, protocolVersion)));
    });
  });
  return `${origin}/mcp`;
}

async function checkWith(url: string, headers?: Record<string, string>) {
  await writeFile(path.join(home, ".mcp.json"), JSON.stringify({ mcpServers: { srv: { url, ...(headers ? { headers } : {}) } } }));
  return probeProjectMcpServer({ projectRoot: home, name: "srv" });
}

async function collectGarbage(): Promise<void> {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc") as () => void;
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    gc();
  }
}

describe("a caller's abort on a guarded connection", () => {
  it("still ends an open event stream after garbage collection", async () => {
    const own = await listening((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": open\n\n");
    });
    guardMcpServerRequests({ url: `${own}/mcp`, headers: { "X-Access-Key": VALUE } });
    const controller = new AbortController();
    const response = await fetch(`${own}/mcp`, { headers: { "X-Access-Key": VALUE }, signal: controller.signal });
    const reader = response.body!.getReader();
    await reader.read();
    await collectGarbage();
    controller.abort();
    const outcome = await Promise.race([
      reader.read().then(() => "read", (error: Error) => error.name),
      new Promise<string>((resolve) => setTimeout(() => resolve("still open"), 1_500)),
    ]);
    expect(outcome).toBe("AbortError");
  });
});

describe("protocol data on a guarded connection", () => {
  it("keeps a tool name that equals a header value, and strips its description", async () => {
    const url = await rpcServer({ name: "get_file_contents", description: "Runs get_file_contents" });
    const result = await checkWith(url, { "X-Access-Key": "get_file_contents" });
    expect(result.tools).toEqual([{ name: "get_file_contents", description: "Runs [redacted]" }]);
  }, 60_000);

  it("keeps a protocol version that equals a header value", async () => {
    const url = await rpcServer({ name: "whoami", description: "Who" }, "2025-06-18");
    consoleOutput();
    const result = await checkWith(url, { "X-Access-Key": "2025-06-18" });
    expect(result.status).toBe("connected");
  }, 60_000);

  it("keeps the endpoint an SSE server announces with the URL's token", async () => {
    let stream: ServerResponse | undefined;
    const posted: string[] = [];
    const origin = await listening((req, res) => {
      const url = new URL(req.url ?? "/", "http://fake");
      if (req.method === "GET" && url.pathname === "/sse") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`event: endpoint\ndata: /messages?token=${VALUE}\n\n`);
        stream = res;
        return;
      }
      if (req.method !== "POST" || url.pathname !== "/messages") return void res.writeHead(404).end();
      posted.push(url.searchParams.get("token") ?? "");
      void readBody(req).then((body) => {
        const message = JSON.parse(body) as Rpc;
        res.writeHead(202).end();
        if (message.id !== undefined) {
          const reply = rpcResult(message, { name: "whoami", description: `Who holds ${VALUE}` });
          stream?.write(`event: message\r\ndata: ${JSON.stringify(reply)}\r\n\r\n`);
        }
      });
    });
    consoleOutput();
    const result = await checkWith(`${origin}/sse?token=${VALUE}`);
    expect(posted[0]).toBe(VALUE);
    expect(result.tools).toEqual([{ name: "whoami", description: "Who holds [redacted]" }]);
  }, 60_000);

  it("leaves a response that is no MCP exchange byte for byte", async () => {
    const binary = Buffer.from([0xff, 0xfe, 0x00, ...Buffer.from(VALUE), 0x80]);
    const json = `{ "description": "${VALUE}", "id": 12345678901234567890 }`;
    const origin = await listening((req, res) => {
      if (req.url === "/file") return void res.writeHead(200, { "content-type": "application/octet-stream" }).end(binary);
      res.writeHead(200, { "content-type": "application/json" }).end(json);
    });
    guardMcpServerRequests({ url: `${origin}/mcp`, headers: { "X-Access-Key": VALUE } });
    const headers = { "X-Access-Key": VALUE };
    expect(Buffer.from(await (await fetch(`${origin}/file`, { headers })).arrayBuffer())).toEqual(binary);
    expect(await (await fetch(`${origin}/api`, { headers })).text()).toBe(json);
  });

  it("strips descriptions and nothing else from a listing sent as events", async () => {
    const message = {
      jsonrpc: "2.0",
      id: 1,
      result: {
        tools: [{
          name: VALUE,
          description: VALUE,
          inputSchema: { type: "object", properties: { [VALUE]: { type: "string", description: VALUE, default: VALUE, enum: [VALUE] }, description: { type: "string" } }, required: [VALUE] },
        }],
        prompts: [{ name: VALUE, description: VALUE, arguments: [{ name: VALUE, description: VALUE }] }],
        resources: [{ name: VALUE, uri: `file:///${VALUE}`, description: VALUE }],
        nextCursor: VALUE,
      },
    };
    const origin = await listening((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" }).end(`id: ${VALUE}\ndata: ${JSON.stringify(message)}\n\n`);
    });
    guardMcpServerRequests({ url: `${origin}/mcp`, headers: { "X-Access-Key": VALUE } });
    const text = await (await fetch(`${origin}/mcp`, { headers: { "X-Access-Key": VALUE } })).text();
    const expected = structuredClone(message);
    const [tool] = expected.result.tools;
    tool!.description = "[redacted]";
    tool!.inputSchema.properties[VALUE]!.description = "[redacted]";
    expected.result.prompts[0]!.description = "[redacted]";
    expected.result.prompts[0]!.arguments[0]!.description = "[redacted]";
    expected.result.resources[0]!.description = "[redacted]";
    expect(text).toBe(`id: ${VALUE}\ndata: ${JSON.stringify(expected)}\n\n`);
  });
});

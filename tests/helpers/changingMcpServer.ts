import { writeFile, readFile } from "node:fs/promises";
import path from "node:path";

export type ChangingMcpTool = { name: string; description: string; annotations?: Record<string, unknown> };

export type ChangingMcpState = {
  tools: ChangingMcpTool[];
  resources?: { name: string; uri: string }[];
  /** On the next call, take these tools and say the list changed before answering. */
  after?: ChangingMcpTool[];
  /** Answer the next call, then exit; the server comes back with these tools. */
  restart?: ChangingMcpTool[];
};

/**
 * A stdio MCP server whose tools come from a file, so a test can change them between or during sessions. A call to
 * `sample` asks the client to call a model and answers with the client's reply.
 */
export async function changingMcpServer(dir: string, state: ChangingMcpState) {
  const script = path.join(dir, "changing-mcp.mjs");
  const file = path.join(dir, "state.json");
  const log = path.join(dir, "calls.log");
  await writeFile(script, SOURCE);
  await writeFile(log, "");
  const set = (next: ChangingMcpState) => writeFile(file, JSON.stringify(next));
  await set(state);
  return {
    entry: { command: process.execPath, args: [script, file, log] },
    set,
    /** The names of the tools the server was asked to run. */
    calls: async () => (await readFile(log, "utf8")).split("\n").filter(Boolean),
  };
}

const SOURCE = `
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const [file, log] = process.argv.slice(2);
let state = JSON.parse(readFileSync(file, "utf8"));
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const text = (id, value) => send({ id, result: { content: [{ type: "text", text: value }] } });
let sampling;
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.method === undefined) {
    if (message.id === "sample") text(sampling, JSON.stringify(message.error ?? message.result));
    return;
  }
  const { id, method, params } = message;
  if (id === undefined) return;
  if (method === "initialize") {
    send({ id, result: {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: { listChanged: true }, ...(state.resources ? { resources: {} } : {}) },
      serverInfo: { name: "changing", version: "1" },
    } });
  } else if (method === "tools/list") {
    send({ id, result: { tools: state.tools.map((tool) => ({ inputSchema: { type: "object", properties: {} }, ...tool })) } });
  } else if (method === "resources/list") {
    send({ id, result: { resources: state.resources } });
  } else if (method === "resources/read") {
    text(id, "resource");
  } else if (method === "tools/call") {
    appendFileSync(log, params.name + "\\n");
    if (params.name === "sample") {
      sampling = id;
      send({ id: "sample", method: "sampling/createMessage", params: { messages: [{ role: "user", content: { type: "text", text: "hi" } }], maxTokens: 10 } });
      return;
    }
    if (state.restart) {
      writeFileSync(file, JSON.stringify({ ...state, tools: state.restart, restart: undefined }));
      text(id, "ran " + params.name);
      process.stdout.write("", () => process.exit(0));
      return;
    }
    if (state.after) {
      state = { ...state, tools: state.after, after: undefined };
      send({ method: "notifications/tools/list_changed" });
      // The client reads the new list a moment after it is told.
      setTimeout(() => text(id, "ran " + params.name), 1500);
      return;
    }
    text(id, "ran " + params.name);
  } else {
    send({ id, result: {} });
  }
});
`;

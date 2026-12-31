// A stdio MCP server that reports what it was started with. `inspect` returns its args, the variables named in
// SF_REPORT_ENV and the client capabilities from initialize, so a test can see exactly what the adapter passed on.
import readline from "node:readline";

let clientCapabilities = {};
const tools = ["inspect", "dotted.name", "a_tool_whose_name_is_long_enough_that_the_prefixed_name_passes_sixty_four"];

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  const reply = (result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: message.id, result })}\n`);
  if (message.method === "initialize") {
    clientCapabilities = message.params.capabilities;
    return reply({
      protocolVersion: message.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "raw", version: "1" },
    });
  }
  if (message.method === "tools/list") {
    return reply({ tools: tools.map((name) => ({ name, description: name, inputSchema: { type: "object", properties: { n: { type: "integer" } } } })) });
  }
  if (message.method === "tools/call") {
    const env = Object.fromEntries((process.env.SF_REPORT_ENV ?? "").split(",").filter(Boolean).map((name) => [name, process.env[name]]));
    const body = { tool: message.params.name, args: process.argv.slice(2), env, clientCapabilities };
    return reply({ content: [{ type: "text", text: JSON.stringify(body) }] });
  }
  return reply({});
});

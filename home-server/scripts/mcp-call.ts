/**
 * Calls one Wallport MCP tool from the command line, for trying things out.
 *
 *   npx tsx scripts/mcp-call.ts list_displays
 *   npx tsx scripts/mcp-call.ts pair_display '{"code":"ABC234","name":"Hallway","rotation":180}'
 *   npx tsx scripts/mcp-call.ts publish_page '{"name":"Clock"}' --html page.html
 *
 * Reads the bearer token from WALLPORT_TOKEN or data/admin-token.
 */
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const [tool, ...rest] = process.argv.slice(2);
if (!tool) {
  console.error("usage: mcp-call.ts <tool> ['<json arguments>'] [--html <file>]");
  process.exit(2);
}
const htmlFlag = rest.indexOf("--html");
const args = JSON.parse(rest[0] && !rest[0].startsWith("--") ? rest[0] : "{}");
if (htmlFlag !== -1) args.html = readFileSync(rest[htmlFlag + 1]!, "utf8");

const url = process.env.WALLPORT_URL ?? "http://localhost:7411/mcp";
const token = process.env.WALLPORT_TOKEN ?? readFileSync("data/admin-token", "utf8").trim();

const client = new Client({ name: "wallport-cli", version: "0" });
await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
const result: any = await client.callTool({ name: tool, arguments: args });
console.log(result.content[0].text);
await client.close();
process.exit(result.isError ? 1 : 0);

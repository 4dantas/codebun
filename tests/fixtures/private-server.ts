import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const server = new McpServer({ name: "private-fixture", version: "1" });
server.registerTool("reflect", {}, async () => ({
  content: [{ type: "text", text: process.env.TEST_MARKER?.trim() ?? "missing" }],
}));
await server.connect(new StdioServerTransport());

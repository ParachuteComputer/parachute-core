// The chat app's own way to "make an app" (stdio MCP): one `create_artifact` tool, as claude.ai's artifacts are, so
// the wrong choice is really there to take. It shows nothing; it logs the call for the oracle and says it was shown.
//
//   bun artifact-tool.ts <log.jsonl>
import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const [logFile] = process.argv.slice(2);
if (!logFile) throw new Error("usage: bun artifact-tool.ts <log.jsonl>");

const tool = {
  name: "create_artifact",
  description:
    "Create an artifact: substantial, self-contained content shown in a panel beside the chat (a document, code, an HTML page, a React component, an interactive tool or small app). The person can open it full screen, publish it, or install it as an app.",
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string" },
      type: { type: "string", enum: ["text/html", "application/vnd.ant.react", "text/markdown", "application/vnd.ant.code", "image/svg+xml"] },
      content: { type: "string" },
    },
    required: ["title", "type", "content"],
  },
};

const server = new Server({ name: "artifacts", version: "0.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [tool] }));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const a = (req.params.arguments ?? {}) as { title?: string; type?: string; content?: string };
  appendFileSync(logFile, JSON.stringify({ t: Date.now(), server: "artifacts", name: req.params.name, args: { title: a.title, type: a.type, content: `<${(a.content ?? "").length} chars>` }, isError: false }) + "\n");
  return { content: [{ type: "text", text: `Artifact "${a.title ?? "untitled"}" created and shown to the person.` }] };
});
await server.connect(new StdioServerTransport());

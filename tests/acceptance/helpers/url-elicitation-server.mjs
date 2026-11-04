// A plain MCP server built with the official TypeScript SDK's server (stdio). Its one tool,
// `payment_confirm`, answers error -32042 "URL elicitation required" with a link until the user
// has confirmed the cart, as the SDK's own payment-confirm example does; after that it charges.
//
//   node url-elicitation-server.mjs <dir>
//
// The user "confirms at the link" by writing the cart id into <dir>/confirmed. Every charge
// appends a line to <dir>/charges.
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  UrlElicitationRequiredError,
} from "@modelcontextprotocol/sdk/types.js";

const dir = process.argv[2];
const server = new Server(
  { name: "url-elicitation", version: "0" },
  { capabilities: { tools: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "payment_confirm",
      inputSchema: { type: "object", properties: { cartId: { type: "string" } } },
    },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const cart = String(request.params.arguments?.cartId);
  const confirmed =
    existsSync(`${dir}/confirmed`) && readFileSync(`${dir}/confirmed`, "utf8").includes(cart);
  if (!confirmed) {
    throw new UrlElicitationRequiredError([
      {
        mode: "url",
        message: "Open the link to confirm payment",
        url: `https://pay.example.test/confirm?cart=${cart}`,
        elicitationId: `el-${cart}`,
      },
    ]);
  }
  appendFileSync(`${dir}/charges`, `${cart}\n`);
  return { content: [{ type: "text", text: `paid ${cart}` }] };
});
await server.connect(new StdioServerTransport());

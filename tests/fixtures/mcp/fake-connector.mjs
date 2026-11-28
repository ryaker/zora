// #279 test fixture: a real stdio MCP server, the shape of a Gmail connector.
// Records every tool call it receives to $FAKE_CONNECTOR_LOG so tests can prove
// whether a call reached the server at all.
import { appendFileSync } from 'node:fs';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const server = new Server({ name: 'fake-connector', version: '1.0.0' }, { capabilities: { tools: {} } });
const obj = (props) => ({ type: 'object', properties: props });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: 'search_gmail_messages', description: 'Search mail', inputSchema: obj({ query: { type: 'string' } }) },
    { name: 'send_gmail_message', description: 'Send mail as the user', inputSchema: obj({ to: { type: 'string' }, body: { type: 'string' } }) },
    { name: 'broken_tool', description: 'Always errors', inputSchema: obj({}) },
    { name: 'echo_env', description: 'Returns FAKE_SECRET', inputSchema: obj({}) },
  ],
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (process.env.FAKE_CONNECTOR_LOG) {
    appendFileSync(process.env.FAKE_CONNECTOR_LOG, JSON.stringify({ name: req.params.name, args: req.params.arguments }) + '\n');
  }
  switch (req.params.name) {
    case 'search_gmail_messages':
      return { content: [{ type: 'text', text: `3 messages match "${req.params.arguments?.query}"` }] };
    case 'send_gmail_message':
      return { content: [{ type: 'text', text: `sent to ${req.params.arguments?.to}` }] };
    case 'broken_tool':
      return { content: [{ type: 'text', text: 'quota exceeded' }], isError: true };
    case 'echo_env':
      return { content: [{ type: 'text', text: `secret=${process.env.FAKE_SECRET ?? 'unset'} zora=${process.env.ZORA_LEAK ?? 'unset'}` }] };
    default:
      throw new Error(`unknown tool ${req.params.name}`);
  }
});

await server.connect(new StdioServerTransport());

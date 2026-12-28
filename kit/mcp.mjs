import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { validateView } from '@bagle/game-kit/client';
import { doctor, template, verifyExample } from './author.mjs';

const empty = z.strictObject({});
const view = z.strictObject({
  seat: z.number().int().min(1).max(7),
  choices: z.array(z.enum(['skip', 'seat-1', 'seat-2', 'seat-3', 'seat-4', 'seat-5', 'seat-6', 'seat-7'])).min(1).max(7),
  observations: z.array(z.string().max(512)).max(128),
});

function result(value) {
  return { structuredContent: value, content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function createServer() {
  const server = new McpServer({ name: 'bagle-game-kit', version: '0.1.0' });
  function register(name, description, inputSchema, operation) {
    server.registerTool(name, {
      description, inputSchema, annotations: { readOnlyHint: true, openWorldHint: false },
    }, async args => result(await operation(args)));
  }
  register('kit_doctor', 'Check local Node, the public proof parameters and local prover availability. No network or wallet checks.', empty, doctor);
  register('kit_template', 'Read the packaged Council starter for the plurality-7-v1 rules.', z.strictObject({ rules: z.literal('plurality-7-v1') }), template);
  register('kit_check_view', 'Check legal choice identifiers and observation sizes. Supply only public observations; this does not redact data.', view, input => {
    validateView(input);
    return { valid: true };
  });
  register('kit_verify_example', 'Verify the pinned public Council example locally. Does not check ledger inclusion.', empty, verifyExample);
  return server;
}

export function serve() {
  return serveStdio(createServer, {
    transport: new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 512 * 1024 }),
    onerror: error => console.error(`bagle-kit mcp: ${error.message}`),
  });
}

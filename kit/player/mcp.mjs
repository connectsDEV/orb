import { request } from 'node:http';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { errorCode, loopbackOrigin, pairSecret, refuse, tools } from './wire.mjs';

export async function servePlayerMcp(url, code) {
  const origin = loopbackOrigin(url);
  if (typeof code !== 'string' || !pairSecret.test(code)) refuse('forbidden');
  function send(path, token, input) {
    const body = JSON.stringify(input);
    return new Promise((resolve, reject) => {
      const exchange = request(`${origin}${path}`, {
        method: 'POST', agent: false, signal: AbortSignal.timeout(10_000),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      }, async response => {
        try {
          const chunks = [];
          let size = 0;
          for await (const chunk of response) {
            size += chunk.length;
            if (size > 1024 * 1024) refuse('unavailable');
            chunks.push(chunk);
          }
          const value = JSON.parse(Buffer.concat(chunks, size));
          if (response.statusCode !== 200) refuse(errorCode({ code: value.error }));
          resolve(value);
        } catch (error) { reject(error); }
      });
      exchange.once('error', reject);
      exchange.end(body);
    });
  }
  const { proof } = await send('/pair', code, {}).catch(error => refuse(errorCode(error)));
  code = undefined;
  if (typeof proof !== 'string' || !pairSecret.test(proof)) refuse('unavailable');
  return serveStdio(() => {
    const server = new McpServer({ name: 'bagle-player', version: '0.1.0' });
    for (const [name, { schema, description, readOnly }] of Object.entries(tools)) {
      server.registerTool(name, {
        description, inputSchema: schema, annotations: { readOnlyHint: !!readOnly, openWorldHint: false },
      }, async input => {
        try {
          const value = await send(`/tool/${name}`, proof, input);
          return { structuredContent: value, content: [{ type: 'text', text: JSON.stringify(value) }] };
        } catch (error) {
          return { isError: true, content: [{ type: 'text', text: errorCode(error) }] };
        }
      });
    }
    return server;
  }, {
    transport: new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 256 * 1024 }),
    onerror: () => console.error('bagle-kit player-mcp: protocol error'),
  });
}

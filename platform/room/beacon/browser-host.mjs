import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { replayBeacon } from './replay.mjs';

const [, , path] = process.argv;
if (!path) throw new Error('Usage: node browser-host.mjs path/to/docs/beacon-v2.json');
const pin = JSON.parse(await readFile(path, 'utf8'));
const files = new Map(await Promise.all([
  ['/', './browser.html', 'text/html'], ['/browser.mjs', './browser.mjs', 'text/javascript'],
  ['/client.mjs', '../client.mjs', 'text/javascript'], ['/protocol.mjs', '../protocol.mjs', 'text/javascript'],
].map(async ([route, file, type]) => [route, { type, body: await readFile(new URL(file, import.meta.url)) }])));

let report, pending, waiting, finished, started = false;
const json = (response, body) => {
  response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
};

function deliver() {
  if (!waiting) return;
  if (pending && !pending.sent) {
    pending.sent = true;
    json(waiting, pending.command);
  } else if (finished) json(waiting, finished);
  else return;
  waiting = undefined;
}

function dispatch(op, args) {
  assert(!pending, 'Only one browser exercise instruction may be in flight');
  return new Promise((resolve, reject) => {
    const deadline = setTimeout(() => {
      pending = undefined;
      reject(new Error('The browser peer did not return its observed result'));
    }, 10_000);
    deadline.unref();
    pending = { command: { op, args }, resolve(value) { clearTimeout(deadline); resolve(value); } };
    deliver();
  });
}

function expectedSurface({ public: { position, turn, L, R, winner } }) {
  return { cell: position, position, turn, L, R, winner, authority: 'spectator', intent: '—', choices: '—' };
}

function browserFactory({ url, token, onEvent }) {
  let connected = false, cursor;
  async function run(op, args) {
    if (!connected) {
      const answer = await dispatch('connect', [{ url, token }]);
      if (answer.error) throw Object.assign(new Error(answer.error.message), { code: answer.error.code });
      connected = true;
    }
    const answer = await dispatch(op, args);
    cursor = answer.cursor;
    assert.deepEqual(answer.pushedSurfaces, answer.events.filter(event => event.result.name === 'projection')
      .map(event => expectedSurface(event.result.value)));
    for (const event of answer.events) onEvent(event);
    if (answer.error) throw Object.assign(new Error(answer.error.message), { code: answer.error.code });
    if (op === 'request') {
      const projection = answer.value.result.projection ?? (['observe', 'snapshot'].includes(args[0]) ? answer.value.result : null);
      if (projection) assert.deepEqual(answer.surface, expectedSurface(projection));
    }
    return answer.value;
  }
  return {
    get cursor() { return cursor; },
    request: (...args) => run('request', args),
    poll: () => run('poll', []),
    disconnect: () => run('disconnect', []),
  };
}

async function browserRun() {
  try {
    report = await replayBeacon(pin, { browserFactory });
    const { steps, effects, variants } = report;
    finished = { op: 'finish', args: [`Matched ${steps.length} steps, ${effects.length} applied effects and ${variants.length} variants.`, true] };
  } catch (error) {
    console.error(error);
    finished = { op: 'finish', args: [`Exercise failed: ${error.message}`, false] };
  }
  deliver();
}

const server = createServer(async (request, response) => {
  const origin = `http://127.0.0.1:${server.address().port}`;
  if (request.headers.host !== origin.slice(7) || (request.method === 'POST' && request.headers.origin !== origin)) {
    response.writeHead(403).end();
    return;
  }
  try {
    const file = request.method === 'GET' ? files.get(request.url) : null;
    if (file) {
      response.writeHead(200, {
        'Content-Type': `${file.type}; charset=utf-8`,
        'Content-Security-Policy': "default-src 'self'; style-src 'unsafe-inline'; connect-src 'self' http://127.0.0.1:*; frame-ancestors 'none'",
        'Cache-Control': 'no-store',
      }).end(file.body);
    } else if (request.method === 'POST' && request.url === '/start' && !started) {
      started = true;
      request.resume();
      json(response, {});
      void browserRun();
    } else if (request.method === 'GET' && request.url === '/next' && started && !waiting) {
      waiting = response;
      response.once('close', () => { if (waiting === response) waiting = undefined; });
      deliver();
    } else if (request.method === 'POST' && request.url === '/answer' && pending?.sent) {
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 1_048_576) throw new Error('Browser exercise response too large');
        chunks.push(chunk);
      }
      const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const answer = pending;
      if (!answer) throw new Error('Browser exercise response timed out');
      pending = undefined;
      json(response, {});
      answer.resolve(value);
    } else if (request.method === 'GET' && request.url === '/result' && report) {
      json(response, report);
    } else response.writeHead(404).end('No browser exercise resource');
  } catch {
    response.writeHead(400).end('Malformed browser exercise request');
  }
});
server.listen(0, '127.0.0.1', () => console.log(`Open http://127.0.0.1:${server.address().port}/ and click Run pinned transcript`));

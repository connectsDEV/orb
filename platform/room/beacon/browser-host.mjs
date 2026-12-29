import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';
import { replayBeacon } from './replay.mjs';

const json = (response, body) => {
  response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
};

function expectedSurface({ public: { position, turn, L, R, winner } }) {
  return { cell: position, position, turn, L, R, winner, authority: 'spectator', intent: '—', choices: '—' };
}

export async function serveBeaconBrowser(pin, { replay = replayBeacon, reportPath } = {}) {
  const files = new Map(await Promise.all([
    ['/', './browser.html', 'text/html'], ['/browser.mjs', './browser.mjs', 'text/javascript'],
    ['/client.mjs', '../client.mjs', 'text/javascript'], ['/protocol.mjs', '../protocol.mjs', 'text/javascript'],
  ].map(async ([route, file, type]) => [route, { type, body: await readFile(new URL(file, import.meta.url)) }])));
  let pending, waiting, finished, currentCase, mainSurface, started = false;
  const rendered = new Map();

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
      rendered.get(currentCase).pushes += answer.pushedSurfaces.length;
      for (const event of answer.events) onEvent(event);
      if (answer.error) throw Object.assign(new Error(answer.error.message), { code: answer.error.code });
      if (op === 'request') {
        const projection = answer.value.result.projection ?? (['observe', 'snapshot'].includes(args[0]) ? answer.value.result : null);
        if (projection) {
          assert.deepEqual(answer.surface, expectedSurface(projection));
          if (args[0] === 'snapshot') {
            rendered.get(currentCase).snapshots++;
            if (currentCase === 'main') mainSurface = answer.surface;
          }
        }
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
      const report = await replay(pin, {
        browserFactory,
        async onCase(name) {
          const answer = await dispatch('case', [rendered.size + 1]);
          if (answer.error) throw new Error(answer.error.message);
          currentCase = name;
          rendered.set(name, { pushes: 0, snapshots: 0 });
        },
      });
      assert.equal(rendered.size, pin.variants.length + 1);
      for (const [name, counts] of rendered) assert(counts.snapshots > 0, `No browser snapshot for ${name}`);
      const restored = await dispatch('show-main', []);
      if (restored.error) throw new Error(restored.error.message);
      assert.deepEqual([restored.value, restored.surface], ['1', mainSurface]);
      if (reportPath) {
        await writeFile(reportPath, `${JSON.stringify({ ...report, browserCases: Object.fromEntries(rendered) })}\n`, { flag: 'wx', mode: 0o600 });
        console.log(`Wrote private comparison result to ${reportPath}`);
      }
      const { steps, effects, variants } = report;
      finished = { op: 'finish', args: [`Matched ${steps.length} steps, ${effects.length} applied effects and ${variants.length} variants.`] };
    } catch (error) {
      console.error(error);
      finished = { op: 'finish', args: ['Exercise failed. See the browser host terminal.'] };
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
      } else response.writeHead(404).end('No browser exercise resource');
    } catch {
      response.writeHead(400).end('Malformed browser exercise request');
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/`;
  console.log(`Open ${url} and click Run pinned transcript`);
  return url;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , path, reportPath] = process.argv;
  if (!path) throw new Error('Usage: node browser-host.mjs path/to/docs/beacon-v2.json [private-report.json]');
  await serveBeaconBrowser(JSON.parse(await readFile(path, 'utf8')), { reportPath });
}

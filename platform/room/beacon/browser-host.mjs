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

function expectedSurface({ public: { position, turn, L, R, winner }, authority, private: observation, choices }) {
  const intent = observation?.intent;
  return { cell: position, position, turn, L, R, winner,
    authority: authority ? `${authority.seatId}:${authority.generation}` : 'spectator',
    intent: intent ? `${intent.choice} (${intent.status})` : '—', choices: choices.join(', ') || '—' };
}

export async function serveBeaconBrowser(pin, { replay = replayBeacon, reportPath, clientModule, workersOrigin, browserPeers, assets } = {}) {
  const files = assets ?? new Map(await Promise.all([
    ['/', './browser.html', 'text/html'], ['/browser.mjs', './browser.mjs', 'text/javascript'],
    ['/client.mjs', '../client.mjs', 'text/javascript'], ['/protocol.mjs', '../protocol.mjs', 'text/javascript'],
  ].map(async ([route, file, type]) => [route, { type, body: await readFile(new URL(file, import.meta.url)) }])));
  if (clientModule) files.set('/client.mjs', { type: 'text/javascript', body: await readFile(clientModule) });
  if (workersOrigin) {
    const url = new URL(workersOrigin);
    assert.equal(workersOrigin, url.origin);
    assert.equal(url.protocol, 'http:');
    assert.equal(url.hostname, '127.0.0.1');
  }
  const connectPolicy = `connect-src 'self' http://127.0.0.1:*${workersOrigin ? ` ${workersOrigin.replace(/^http:/, 'ws:')}` : ''}`;
  const stylePolicy = assets ? "style-src 'self'" : "style-src 'unsafe-inline'";
  let pending, waiting, finished, currentCase, mainSurface, started = false;
  let commands = Promise.resolve(), instruction = 0;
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

  function dispatch(op, args, peer) {
    const job = commands.then(() => new Promise((resolve, reject) => {
      const deadline = setTimeout(() => {
        pending = undefined;
        reject(new Error('The browser peer did not return its observed result'));
      }, 10_000);
      deadline.unref();
      pending = { command: { id: ++instruction, op, args, peer }, resolve(value) { clearTimeout(deadline); resolve(value); } };
      deliver();
    }));
    commands = job.catch(() => {});
    return job;
  }

  function browserFactory({ url, token, onEvent }, peer) {
    let connected = false, cursor;
    async function run(op, args) {
      if (!connected) {
        const answer = await dispatch('connect', [{ url, token }], peer);
        if (answer.error) throw Object.assign(new Error(answer.error.message), { code: answer.error.code });
        connected = true;
      }
      const answer = await dispatch(op, args, peer);
      cursor = answer.cursor;
      assert.deepEqual(answer.pushedSurfaces, answer.events.filter(event => event.result.name === 'projection')
        .map(event => expectedSurface(event.result.value)));
      const peers = rendered.get(currentCase);
      let counts = peers.get(peer);
      if (!counts) peers.set(peer, counts = { pushes: 0, snapshots: 0 });
      counts.pushes += answer.pushedSurfaces.length;
      if (currentCase === 'main' && answer.pushedSurfaces.length) mainSurface = answer.pushedSurfaces.at(-1);
      for (const event of answer.events) onEvent(event);
      if (answer.error) throw Object.assign(new Error(answer.error.message), { code: answer.error.code });
      if (op === 'request') {
        const projection = answer.value.result.projection ?? (['observe', 'snapshot'].includes(args[0]) ? answer.value.result : null);
        if (projection) {
          assert.deepEqual(answer.surface, expectedSurface(projection));
          if (currentCase === 'main') mainSurface = answer.surface;
          if (args[0] === 'snapshot') counts.snapshots++;
        }
      }
      return answer.value;
    }
    return {
      get cursor() { return cursor; },
      request: (...args) => run('request', args),
      poll: () => run('poll', []),
      disconnect: () => run('disconnect', []),
      ...(workersOrigin && { waitForDrop: () => run('wait-for-drop', []) }),
    };
  }

  async function browserRun() {
    try {
      const report = await replay(pin, {
        browserFactory, browserPeers,
        async onCase(name) {
          const answer = await dispatch('case', [rendered.size + 1]);
          if (answer.error) throw new Error(answer.error.message);
          currentCase = name;
          rendered.set(name, new Map());
        },
      });
      assert.equal(rendered.size, pin.variants.length + 1);
      for (const [name, peers] of rendered) {
        assert(peers.size > 0, `No browser peer for ${name}`);
        if (browserPeers) assert.deepEqual([...peers.keys()].sort(), [...browserPeers].sort(), `Missing browser peers for ${name}`);
        for (const [peer, counts] of peers) {
          assert(counts.snapshots > 0, `No browser snapshot for ${name}/${peer}`);
          if (browserPeers) assert(counts.pushes > 0, `No subscribed browser projection for ${name}/${peer}`);
        }
      }
      const restored = await dispatch('show-main', []);
      if (restored.error) throw new Error(restored.error.message);
      assert.deepEqual([restored.value, restored.surface], ['1', mainSurface]);
      if (reportPath) {
        const browserCases = Object.fromEntries([...rendered].map(([name, peers]) => [name, Object.fromEntries(peers)]));
        await writeFile(reportPath, `${JSON.stringify({ ...report, browserCases })}\n`, { flag: 'wx', mode: 0o600 });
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
          'Content-Security-Policy': file.embedded
            ? "default-src 'self'; img-src 'self' data:; object-src 'none'; base-uri 'none'; frame-ancestors 'self'"
            : `default-src 'self'; ${stylePolicy}; ${connectPolicy}; frame-ancestors 'none'`,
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
        if (!answer || answer.command.id !== value.id) throw new Error('Browser exercise response no longer matches');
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

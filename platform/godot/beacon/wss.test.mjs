import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { get } from 'node:https';
import { createRequire } from 'node:module';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { connect as connectTls } from 'node:tls';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, promisify } from 'node:util';
import { beacon } from '../../room/beacon/local.mjs';
import { openAuthorityBroker } from '../authority.mjs';
import { listenBeaconWss } from '../loopback-wss.mjs';
import { AUTHORITY_VERSION, MAX_BYTES } from '../wire.mjs';
import { openSidecarBeacon, replaySidecarBeacon } from './replay-sidecar.mjs';

const trial = process.env.BAGLE_BEACON_TLS_TEST === '1';
const openssl = 'C:/Program Files/Git/ucrt64/bin/openssl.exe';
const kit = new URL('../../../kit/', import.meta.url);
const transcript = new URL('../../../docs/beacon-v2.json', import.meta.url);
const transcriptHash = '66167819ac454f87768b5f7dc69027fb058b3e41d38606affb77d8608874ffc8';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const clientOptions = { perMessageDeflate: false, followRedirects: false, agent: false, handshakeTimeout: 2000 };
const clock = () => 1_700_000_000_000;
const errorCode = promise => promise.then(() => 'unexpected-success', error => error.code ?? 'unexpected-error');

async function requireHash(path, expected, name) {
  let actual;
  try { actual = hash(await readFile(path)); }
  catch { assert.fail(`${name} is unavailable; the TLS trial is held.`); }
  assert(actual === expected, `${name} pin mismatch; the TLS trial is held.`);
}

async function pinnedWebSocket() {
  const require = createRequire(new URL('package.json', kit));
  try {
    const lock = JSON.parse(await readFile(new URL('package-lock.json', kit), 'utf8'));
    const pin = lock.packages['node_modules/ws'];
    if (pin.version === '8.23.4' && pin.integrity ===
      'sha512-fCvBW950sCPQdxt9hnxMvBNfEuoVX+yoX47AfFV1lrNkH2UVa51ek9M44MbNYqJ8yL6akB3JNdzSYGjeDv3DMw==' &&
      require.resolve('ws/package.json') === await realpath(fileURLToPath(new URL('node_modules/ws/package.json', kit))) &&
      require('ws/package.json').version === pin.version) return require('ws');
  } catch { /* A missing or mismatched checkout-local install holds the trial. */ }
  assert.fail('ws 8.23.4 must match the kit lock and be installed in that kit; the TLS trial is held.');
}

function trackedTransport(Ws, key, cert, inspectSend) {
  const upgrades = { game: 0, room: 0, verified: 0 };
  const urls = new Map();
  const seenUrls = new Set();
  const outstanding = new Map();
  class Socket extends Ws {
    constructor(url) {
      super(url, { ...clientOptions, ca: cert });
      const endpoint = new URL(url).pathname.slice(1);
      urls.set(endpoint, url);
      seenUrls.add(url);
      outstanding.set(this, new Promise(resolve => this.once('close', () => {
        outstanding.delete(this);
        resolve();
      })));
      this.once('upgrade', response => {
        upgrades[endpoint]++;
        if (response.socket.authorized && response.socket.encrypted) upgrades.verified++;
      });
    }
    send(data, ...args) {
      if (!inspectSend?.(new URL(this.url).pathname, data)) super.send(data, ...args);
    }
  }
  async function drain() {
    let deadline;
    try {
      const clean = await Promise.race([
        Promise.all(outstanding.values()).then(() => true),
        new Promise(resolve => { deadline = setTimeout(() => resolve(false), 3000); }),
      ]);
      assert(clean, 'TLS client remained open after teardown');
    } finally {
      clearTimeout(deadline);
      for (const socket of outstanding.keys()) socket.terminate();
      await Promise.all(outstanding.values());
    }
  }
  return { transport: { WebSocketServer: Ws.WebSocketServer, WebSocket: Socket, key, cert }, upgrades, urls, seenUrls, drain };
}

// Observe only denial codes and the type of reply, never tokens, session IDs or private frames.
function wireAttempt(Ws, url, options, frame) {
  return new Promise(resolve => {
    const peer = new Ws(url, { ...clientOptions, ...options });
    const result = { opened: false, code: null, error: null, op: null, denial: null };
    const deadline = setTimeout(() => { result.error = 'deadline'; peer.terminate(); }, 3000);
    peer.on('error', error => { result.error ??= error.code ?? 'websocket-error'; });
    peer.once('open', () => {
      result.opened = true;
      if (frame !== undefined) peer.send(frame);
      else peer.close();
    });
    peer.on('message', data => {
      let value;
      try { value = JSON.parse(data); }
      catch { result.error = 'invalid-frame'; peer.terminate(); return; }
      result.op = value?.op === 'session' ? 'session' : value?.op === 'authenticate' ? 'authenticate' : 'other';
      result.denial = value?.error === 'forbidden' ? 'forbidden' : null;
      if (result.op === 'session') peer.close();
    });
    peer.once('close', code => { clearTimeout(deadline); result.code = code; resolve(result); });
  });
}

function httpStatus(url, cert) {
  return new Promise(resolve => {
    const request = get(url.replace('wss:', 'https:'), { ca: cert, agent: false, signal: AbortSignal.timeout(3000) }, res => {
      res.resume();
      res.once('end', () => resolve(res.statusCode));
    });
    request.once('error', error => resolve(error.code ?? 'unexpected-error'));
  });
}

function connectingSocket(url, cert) {
  const port = Number(new URL(url).port);
  const socket = cert ? connectTls({ host: '127.0.0.1', port, ca: cert }) : createConnection({ host: '127.0.0.1', port });
  let failure;
  socket.setTimeout(3500, () => { failure = 'deadline'; socket.destroy(); });
  socket.on('error', error => { failure ??= error.code; });
  const closed = new Promise(resolve => socket.once('close', () => resolve(failure)));
  const connected = new Promise(resolve => {
    socket.once(cert ? 'secureConnect' : 'connect', () => resolve(cert ? socket.authorized : true));
    socket.once('close', () => resolve(false));
  });
  return { socket, closed, connected };
}

test('pinned Node Beacon WSS trial', { skip: !trial && 'requires BAGLE_BEACON_TLS_TEST=1', timeout: 60_000 }, async t => {
  const start = performance.now();
  await requireHash(process.execPath, 'f5109dc868ec38703ad8f305e0aceece717cb60d4889873f434017af4e96cccb', 'Node');
  await requireHash(openssl, '7ac505eb2e164fabcc9a7dd9acd1e1baba80e6c805167483adefc771430b6f15', 'Git OpenSSL');
  const Ws = await pinnedWebSocket();
  let bytes;
  try { bytes = await readFile(transcript); }
  catch { assert.fail('Reviewed Beacon transcript not available; the TLS trial is held.'); }
  assert(hash(bytes) === transcriptHash, 'Beacon transcript pin mismatch; the TLS trial is held.');
  const pin = JSON.parse(bytes);
  const directory = await mkdtemp(join(tmpdir(), 'orbit-beacon-tls-'));
  try {
    const generated = performance.now();
    try {
      await promisify(execFile)(openssl, ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
        '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', 'key.pem', '-out', 'cert.pem'], {
        cwd: directory, env: { SystemRoot: process.env.SystemRoot }, shell: false, windowsHide: true, timeout: 10_000,
      });
    } catch { assert.fail('Pinned OpenSSL could not prepare the single TLS fixture; no fallback.'); }
    const [key, cert] = await Promise.all(['key.pem', 'cert.pem'].map(name => readFile(join(directory, name))))
      .catch(() => assert.fail('TLS fixture files were not available; no fallback.'));
    t.diagnostic(`pins: Node SHA-256, Git OpenSSL SHA-256, kit ws 8.23.4 and transcript SHA-256 matched; one certificate (${Math.round(performance.now() - generated)} ms)`);

    await t.test('all four participants and the outbound authority match the pinned transcript over verified TLS', async st => {
      const started = performance.now();
      const handles = new Set();
      const { transport, upgrades, seenUrls, drain } = trackedTransport(Ws, key, cert, (endpoint, data) => {
        if (endpoint === '/room') {
          const frame = JSON.parse(data);
          if (frame.op === 'authenticate' && /^[A-Za-z0-9_-]{43}$/.test(frame.token)) handles.add(hash(frame.token));
        }
      });
      let observed;
      try { observed = await replaySidecarBeacon(pin, { transport }); }
      catch { assert.fail(`Pinned replay failed after ${upgrades.game} game and ${upgrades.room} player upgrades.`); }
      finally { await drain(); }
      assert(isDeepStrictEqual(observed.steps, pin.steps), 'Beacon rows changed');
      assert(isDeepStrictEqual(observed.effects, pin.effects), 'Beacon effects changed');
      assert(isDeepStrictEqual(observed.variants, pin.variants), 'Beacon variants changed');
      assert.deepEqual(observed.deliveries.main.Dee, { rpc: 0, outcomes: 0 });
      assert.deepEqual(upgrades, { game: 9, room: 37, verified: 46 });
      assert.equal(handles.size, upgrades.room, 'a player connection did not use a fresh opaque handle');
      assert((await Promise.all([...seenUrls].map(url => httpStatus(url, cert)))).every(code => code === 'ECONNREFUSED'),
        'a replay listener survived teardown');
      st.diagnostic(`${Math.round(performance.now() - started)} ms / ${observed.steps.length} main rows, ${observed.effects.length} effects, ${observed.variants.length} variants; ` +
        `${upgrades.verified} verified upgrades (${upgrades.game} game, ${upgrades.room} player including restart/resume); turn 1: 4→4, revoked push ignored, replacement: 4→5, finish: 8/R turn 5; Dee: 0 private RPCs, 0 outcomes`);
    });

    await t.test('only exact Node upgrades are allowed; incomplete handshakes are bounded and drained', async st => {
      const started = performance.now();
      const listener = await listenBeaconWss({ key, cert, WebSocketServer: Ws.WebSocketServer,
        acceptGame: peer => peer.close(), acceptPlayer: peer => peer.close() });
      const { gameUrl, playerUrl } = listener;
      const refused = [
        ['untrusted certificate', gameUrl, {}, 'DEPTH_ZERO_SELF_SIGNED_CERT'],
        ['foreign Host', gameUrl, { ca: cert, headers: { Host: 'foreign.invalid' } }],
        ['browser Origin', playerUrl, { ca: cert, origin: 'https://foreign.invalid' }],
        ['unexpected path', gameUrl.replace('/game', '/other'), { ca: cert }],
        ['query', `${playerUrl}?fixture`, { ca: cert }],
        ['HTTP authorization header', playerUrl, { ca: cert, headers: { Authorization: 'Bearer synthetic' } }],
      ];
      try {
        for (const [name, url, options, code] of refused) {
          const result = await wireAttempt(Ws, url, options);
          assert(!result.opened && result.error && result.error !== 'deadline', `${name} was not refused`);
          if (code) assert.equal(result.error, code, name);
        }
        assert.equal(await httpStatus(gameUrl, cert), 403, 'ordinary HTTPS must not serve a resource');
        const partial = connectingSocket(gameUrl);
        try {
          assert(await partial.connected, 'TCP handshake fixture');
          assert.notEqual(await partial.closed, 'deadline', 'listener did not expire the incomplete TLS handshake');
        } finally { partial.socket.destroy(); }
        const held = Array.from({ length: 16 }, () => connectingSocket(gameUrl, cert));
        try {
          assert((await Promise.all(held.map(peer => peer.connected))).every(Boolean), 'TLS handshakes did not fill the listener');
          const excess = connectingSocket(gameUrl, cert);
          try { assert.equal(await excess.connected, false, 'seventeenth socket exceeded the cap'); }
          finally { excess.socket.destroy(); }
          assert(held.every(peer => !peer.socket.destroyed), 'socket cap check did not overlap the held sockets');
          await listener.close();
          await Promise.all(held.map(peer => peer.closed));
        } finally { for (const peer of held) peer.socket.destroy(); }
      } finally { await listener.close(); }
      assert.equal(await httpStatus(gameUrl, cert), 'ECONNREFUSED', 'listener survived teardown');
      st.diagnostic(`${Math.round(performance.now() - started)} ms / ${refused.length} refused upgrades; ordinary HTTPS denied, stalled TLS expired, 16/16 held sockets drained, 17th refused`);
    });

    await t.test('authority rejects player frames and a stale epoch before accepting the current grant', async st => {
      const started = performance.now();
      const scope = { projectId: 'trial-project', buildId: 'trial-build', roomId: 'trial-room' };
      const broker = openAuthorityBroker({ filename: join(directory, 'stale.sqlite'), scope, profile: beacon, clock });
      let listener;
      try {
        const previous = broker.issueGrant();
        broker.freeze();
        const assignment = broker.issueGrant();
        listener = await listenBeaconWss({ key, cert, WebSocketServer: Ws.WebSocketServer, acceptGame: broker.accept,
          acceptPlayer: peer => peer.close(1008) });
        const { gameUrl } = listener;
        const attach = { version: AUTHORITY_VERSION, op: 'attach', grant: assignment.grant, scope, profile: beacon, epoch: assignment.epoch };
        const wrongRoute = await wireAttempt(Ws, gameUrl, { ca: cert }, JSON.stringify({ op: 'authenticate', token: 'synthetic' }));
        assert(wrongRoute.opened && wrongRoute.code === 4000 && !wrongRoute.op, 'player frame admitted on the game route');
        const stale = await wireAttempt(Ws, gameUrl, { ca: cert }, JSON.stringify({ ...attach, epoch: previous.epoch }));
        assert(stale.opened && stale.code === 4000 && !stale.op, 'superseded epoch admitted on the game route');
        const current = await wireAttempt(Ws, gameUrl, { ca: cert }, JSON.stringify(attach));
        assert(current.opened && current.op === 'session', 'refusals consumed the legitimate grant');
      } finally {
        try { broker.close(); }
        finally { await listener?.close(); }
      }
      st.diagnostic(`${Math.round(performance.now() - started)} ms / 2 authority refusals, 1 current epoch accepted`);
    });

    await t.test('player handles are one-use and broker interruption cancels an in-flight proposal', async st => {
      const started = performance.now();
      const gameDirectory = await mkdtemp(join(directory, 'game-'));
      let proposed;
      const proposal = new Promise(resolve => { proposed = resolve; });
      let authFrame;
      const { transport, urls, drain } = trackedTransport(Ws, key, cert, (endpoint, data) => {
        const frame = JSON.parse(data);
        if (endpoint === '/room' && frame.op === 'authenticate') authFrame = data;
        if (endpoint === '/game' && frame.op === 'reply' && frame.reply.result?.status === 'proposed') {
          proposed();
          return true; // The original game prepared the intent; the broker never receives its reply.
        }
        return false;
      });
      const room = await openSidecarBeacon({ directory: gameDirectory, startMs: clock(), clock, withholdOutcomeResponses: true }, undefined, transport);
      try {
        const { scope } = await room.create();
        const playerUrl = urls.get('game').replace('/game', '/room');
        const early = await wireAttempt(Ws, playerUrl, { ca: cert }, JSON.stringify({ op: 'authenticate', token: 'synthetic' }));
        assert(early.opened && early.code === 1008 && !early.op, 'player route accepted before the room was bound');
        const member = room.connect('Ada');
        const admission = room.admit(scope, 'Ada', clock() + 1000);
        const { result: { memberId } } = await member.request('join', { ...beacon, admission }, scope);
        room.label(memberId, 'Ada');
        assert(typeof authFrame === 'string' && /^[A-Za-z0-9_-]{43}$/.test(JSON.parse(authFrame).token), 'player did not use an opaque handle');
        const url = urls.get('room');
        const reused = await wireAttempt(Ws, url, { ca: cert }, authFrame);
        authFrame = undefined;
        assert(reused.opened && reused.code === 1008 && reused.denial === 'forbidden', 'used player handle authenticated twice');
        const swapped = await wireAttempt(Ws, url, { ca: cert }, JSON.stringify({ version: AUTHORITY_VERSION, op: 'attach' }));
        assert(swapped.opened && swapped.code === 1008 && swapped.denial === 'forbidden', 'game frame admitted on the player route');
        const oversized = await wireAttempt(Ws, url, { ca: cert }, 'x'.repeat(MAX_BYTES + 1));
        assert(oversized.opened && oversized.code === 1009, 'oversized frame did not hit the carrier limit');
        const { result: { offerId } } = await room.operator.request('offer', { seatId: 'R', memberId, expiresAtMs: clock() + 1000 });
        await member.request('claim', { offerId });
        const { result: view } = await member.request('observe', {});
        const pending = errorCode(member.request('action', { ...view.authority, revision: view.revision, key: 'interrupted', choice: 'push' }));
        assert.equal(await Promise.race([proposal.then(() => 'prepared'), pending]), 'prepared', 'interruption did not reach an in-flight proposal');
        room.interruptAuthority();
        assert.equal(await pending, 'unavailable');
        assert.equal(await errorCode(member.request('snapshot', {})), 'unavailable');
        assert.equal((await room.effects(scope)).length, 0, 'an interrupted proposal committed');
      } finally {
        try { await room.stop(); }
        finally { await drain(); }
      }
      assert.equal(await httpStatus(urls.get('game'), cert), 'ECONNREFUSED', 'interrupted listener was left open');
      st.diagnostic(`${Math.round(performance.now() - started)} ms / 4 player refusals; 1 prepared reply interrupted, 0 effects, old carrier unavailable`);
    });

    await t.test('sidecar startup TLS failure never falls back and releases its listener', async st => {
      const started = performance.now();
      const gameDirectory = await mkdtemp(join(directory, 'failed-start-'));
      let endpoint, tlsError;
      class UntrustedSocket extends Ws {
        constructor(url) {
          super(url, clientOptions);
          endpoint = url;
          this.once('error', error => { tlsError = error.code; });
        }
      }
      const transport = { WebSocketServer: Ws.WebSocketServer, WebSocket: UntrustedSocket, key, cert };
      const room = await openSidecarBeacon({ directory: gameDirectory, startMs: clock(), clock }, undefined, transport);
      try { assert.equal(await errorCode(room.create()), 'unavailable'); }
      finally { await room.stop(); }
      assert.equal(tlsError, 'DEPTH_ZERO_SELF_SIGNED_CERT');
      assert.equal(await httpStatus(endpoint, cert), 'ECONNREFUSED', 'startup failure leaked the listener');
      st.diagnostic(`${Math.round(performance.now() - started)} ms / 1 failed startup, 0 fallback, listener closed`);
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
  t.diagnostic(`TLS trial and private fixture teardown: ${Math.round(performance.now() - start)} ms total; loopback only, no Godot runtime or deployment`);
});

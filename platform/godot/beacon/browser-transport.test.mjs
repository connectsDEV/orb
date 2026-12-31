import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, realpath, rm, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pairedPlayerAssets } from '../browser-player.mjs';
import { beaconUpgradeTarget } from '../loopback-wss.mjs';
import { verifiedBeaconAssets } from './export-assets.mjs';
import { admissionRequest, seatControls } from './participant.mjs';

test('a join lost after registration resumes with no cursor and cannot switch members', () => {
  const ticket = { scope: { roomId: 'beacon' }, handle: 'one-use', memberId: 'existing' };
  assert.deepEqual(admissionRequest(ticket), { op: 'resume', data: { memberId: 'existing', after: null } });
  assert.equal(admissionRequest(ticket, { memberId: 'another' }), null);
});

test('a reconnect preserves an outstanding receipt only on its original generation; a finish locks every control', () => {
  const seat = { seatId: 'L', generation: 3 };
  const snapshot = { result: { authority: seat, public: { winner: null }, choices: ['push', 'hold'] }, serverTimeMs: 2500 };
  assert.equal(seatControls(snapshot, null, seat).keepReceipt, true);
  assert.equal(seatControls(snapshot, null, { ...seat, generation: 2 }).keepReceipt, false);
  snapshot.result.public.winner = 'L';
  assert.deepEqual(seatControls(snapshot, null, seat), {
    claim: false, revoke: false, push: false, hold: false, keepReceipt: true,
  });
  snapshot.result.authority = null;
  const offer = { expiresAtMs: 3000 };
  assert.equal(seatControls(snapshot, offer).claim, false);
  snapshot.result.public.winner = null;
  assert.equal(seatControls(snapshot, offer).claim, true);
  snapshot.serverTimeMs = 3000;
  assert.equal(seatControls(snapshot, offer).claim, false);
});
const host = '127.0.0.1:51428';
const origin = `https://${host}`;
const paired = { desktop: true };
const desktopHeaders = [
  ['Host', host], ['Upgrade', 'websocket'], ['Connection', 'Upgrade'],
  ['Sec-WebSocket-Key', 'dGhlIHNhbXBsZSBub25jZQ=='], ['Sec-WebSocket-Version', '13'],
];
const browserHeaders = [...desktopHeaders,
  ['Pragma', 'no-cache'], ['Cache-Control', 'no-cache'], ['Origin', origin],
  ['User-Agent', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/159.0.0.0 Safari/537.36'],
  ['Accept-Encoding', 'gzip, deflate, br, zstd'], ['Accept-Language', 'en-US,en;q=0.9'],
  ['Sec-WebSocket-Extensions', 'permessage-deflate; client_max_window_bits'],
];

function request(url, pairs, overrides) {
  return { method: 'GET', httpVersion: '1.1', url, rawHeaders: pairs.flat(),
    headers: Object.fromEntries(pairs.map(([name, value]) => [name.toLowerCase(), value])), ...overrides };
}

function replace(pairs, name, value) {
  return pairs.map(entry => entry[0] === name ? [name, value] : entry);
}

function browserTarget(pairs = browserHeaders, url = '/browser/room', overrides) {
  return beaconUpgradeTarget(request(url, pairs, overrides), host, paired);
}

test('paired paths attach only players and require independent opt-ins', () => {
  const browser = request('/browser/room', browserHeaders);
  const desktop = request('/desktop/room', desktopHeaders);
  assert.equal(beaconUpgradeTarget(browser, host), undefined);
  assert.equal(beaconUpgradeTarget(desktop, host), undefined);
  assert.equal(beaconUpgradeTarget(desktop, host, { desktop: false }), undefined);
  assert.equal(beaconUpgradeTarget(browser, host, { desktop: false }), 'player');
  assert.equal(beaconUpgradeTarget(desktop, host, paired), 'player');
  for (const [url, target] of [['/game', 'game'], ['/room', 'player']]) {
    assert.equal(beaconUpgradeTarget(request(url, desktopHeaders), host, paired), target);
    assert.equal(beaconUpgradeTarget(request(url, browserHeaders), host, paired), undefined);
  }
  assert.equal(browserTarget(desktopHeaders), undefined, 'no originless browser fallback');
  assert.equal(browserTarget(browserHeaders, '/desktop/room'), undefined, 'no browser on the desktop path');
  assert.equal(browserTarget([...desktopHeaders, ['User-Agent', 'Godot']], '/desktop/room'), undefined);
});

test('browser route binds the raw target, host and browser Origin to one port', () => {
  for (const url of ['/browser/room?', '/browser/room?credential=synthetic', '/browser/room#x', '/browser/%72oom',
    '/browser/room/', `wss://${host}/browser/room`, `wss://user:synthetic@${host}/browser/room`]) {
    assert.equal(browserTarget(browserHeaders, url), undefined, url);
  }
  for (const value of ['127.0.0.1', '127.0.0.1:51429', 'localhost:51428', '127.0.0.2:51428', '[::1]:51428']) {
    assert.equal(browserTarget(replace(browserHeaders, 'Host', value)), undefined, value);
  }
  for (const value of ['null', 'http://' + host, 'https://127.0.0.1:51429', 'https://localhost:51428',
    `${origin}/`, `${origin}, ${origin}`, `https://test@${host}`]) {
    assert.equal(browserTarget(replace(browserHeaders, 'Origin', value)), undefined, value);
  }
});

test('paired routes reject credentials, duplicate raw headers and unrequested protocols', () => {
  for (const [path, headers] of [['/browser/room', browserHeaders], ['/desktop/room', desktopHeaders]]) {
    for (const [name, value] of [['Cookie', ''], ['Cookie2', 'test=1'], ['Authorization', 'Bearer synthetic'],
      ['Proxy-Authorization', 'synthetic'], ['X-Player-Credential', 'synthetic'], ['Sec-WebSocket-Protocol', ''],
      ['Sec-WebSocket-Protocol', 'bagle-room, credential'], ['hOsT', host], ['connection', 'Upgrade'],
      ['Sec-WebSocket-Key', desktopHeaders[3][1]], ['Content-Length', '0'], ['Transfer-Encoding', 'chunked']]) {
      assert.equal(browserTarget([...headers, [name, value]], path), undefined, `${path} ${name}`);
    }
  }
  assert.equal(browserTarget([...browserHeaders, ['origin', origin]]), undefined);
  assert.equal(browserTarget([...browserHeaders, ['user-agent', 'Chromium']]), undefined);
});

test('browser parsing rejects non-handshakes and bounds request metadata', () => {
  assert.equal(browserTarget(browserHeaders, '/browser/room', { method: 'POST' }), undefined);
  assert.equal(browserTarget(browserHeaders, '/browser/room', { httpVersion: '1.0' }), undefined);
  for (const [name, value] of [['Connection', 'Upgrade, authorization'], ['Upgrade', 'websocket, h2c'],
    ['Sec-WebSocket-Key', 'not-a-key'], ['Sec-WebSocket-Version', '8'], ['User-Agent', 'x'.repeat(1025)],
    ['User-Agent', 'invalid\r\n'], ['Sec-WebSocket-Extensions', 'permessage-deflate; client_max_window_bits=15']]) {
    assert.equal(browserTarget(replace(browserHeaders, name, value)), undefined, name);
  }
  const huge = browserHeaders.map(([name, value]) => [name, name.startsWith('Accept-') || name === 'User-Agent'
    ? 'x'.repeat(1024) : value]);
  assert.equal(browserTarget([...huge, ['Accept', 'x'.repeat(1024)]]), undefined, 'aggregate header byte limit');
});

function servedAsset(serve, path, pairs = [['Host', host]]) {
  let delivered;
  const response = { writeHead(status, headers) {
    return { end(body) { delivered = { status, headers, body }; } };
  } };
  assert.equal(serve(request(path, pairs), response, host), true);
  return delivered;
}

const genericCsp = `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; img-src 'self'; worker-src 'self'; connect-src ${origin} wss://${host}/browser/room; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`;
const sha256 = (bytes, encoding = 'hex') => createHash('sha256').update(bytes).digest(encoding);

async function tempBuild(t) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'beacon-web-assets-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test('HTTPS assets serve only the snapshotted reviewed bytes on exact paths', () => {
  const body = Buffer.from('export const player = 1;');
  const assets = { '/browser': { contentType: 'text/html; charset=utf-8', body: '<title>Beacon</title>' },
    '/browser.mjs': { contentType: 'text/javascript; charset=utf-8', body } };
  const serve = pairedPlayerAssets(assets);
  body.fill(0);
  assets['/browser.mjs'].contentType = 'text/html; charset=utf-8';
  assets['/added'] = assets['/browser'];
  const hostHeader = [['Host', host]];
  const delivered = servedAsset(serve, '/browser.mjs', hostHeader);
  assert.equal(delivered.status, 200);
  assert.equal(delivered.body.toString(), 'export const player = 1;');
  assert.equal(delivered.headers['Content-Type'], 'text/javascript; charset=utf-8');
  assert.equal(delivered.headers['Content-Security-Policy'], genericCsp);

  for (const url of ['/added', '/browser?', '/browser%2emjs', '/a/../browser', '/game', '/room', '/browser/room', '/desktop/room']) {
    assert.equal(serve(request(url, hostHeader), undefined, host), false, url);
  }
  for (const pairs of [[['Host', '127.0.0.1:51429']], [...hostHeader, ['Host', host]],
    [...hostHeader, ['Origin', 'null']], [...hostHeader, ['Cookie', '']], [...hostHeader, ['Expect', '100-continue']]]) {
    assert.equal(serve(request('/browser', pairs), undefined, host), false, pairs.at(-1)[0]);
  }
  for (const url of ['/game', '/room', '/browser/room', '/desktop/room', '/a/../browser', '/browser?x=1']) {
    assert.throws(() => pairedPlayerAssets({ [url]: assets['/browser'] }), TypeError);
  }
});

test('caller-supplied index HTML and hash fields cannot grant inline permission', () => {
  const script = 'test()', style = 'body {color:red}';
  const serve = pairedPlayerAssets({ '/index.html': {
    contentType: 'text/html; charset=utf-8', body: `<style>${style}</style><script>${script}</script>`,
    script: `'sha256-${sha256(script, 'base64')}'`, style: `'sha256-${sha256(style, 'base64')}'`, csp: "'unsafe-inline' 'unsafe-eval'",
  } });
  assert.equal(servedAsset(serve, '/index.html').headers['Content-Security-Policy'], genericCsp);
});

test('Web artifact opt-in rejects nonlocal paths and an unreviewed same-size manifest without exposing local paths', async t => {
  const directory = await tempBuild(t);
  await assert.rejects(verifiedBeaconAssets('//beacon-invalid/share'), /trusted local path/);
  await assert.rejects(verifiedBeaconAssets(`${directory}/..`), /trusted local path/);
  await assert.rejects(verifiedBeaconAssets(directory), { message: 'Cannot read the local Beacon build.' });
  await writeFile(join(directory, 'manifest.json'), Buffer.alloc(11994, 0x20));
  await assert.rejects(verifiedBeaconAssets(directory), { message: 'Unreviewed Beacon build manifest.' });
});

const buildDirectory = process.env.BAGLE_BEACON_BUILD_DIRECTORY;
test('exact local Web export serves the reviewed bytes and hashes only on its document', { skip: !buildDirectory }, async t => {
  const { assets, files, totalBytes } = await verifiedBeaconAssets(buildDirectory);
  const expected = {
    'index.apple-touch-icon.png': 'image/png',
    'index.audio.position.worklet.js': 'text/javascript; charset=utf-8',
    'index.audio.worklet.js': 'text/javascript; charset=utf-8',
    'index.html': 'text/html; charset=utf-8',
    'index.icon.png': 'image/png',
    'index.js': 'text/javascript; charset=utf-8',
    'index.pck': 'application/octet-stream',
    'index.png': 'image/png',
    'index.wasm': 'application/wasm',
  };
  assert.deepEqual(Object.keys(assets).sort(), Object.keys(expected).map(file => `/${file}`).sort());
  assets['/index.html'].body.fill(0);
  assets['/index.js'].body.fill(0);

  const serve = pairedPlayerAssets(assets);
  const html = servedAsset(serve, '/index.html').body.toString().replace(/\r\n?/g, '\n');
  const scriptHash = sha256(/<script>([\s\S]*?)<\/script>/.exec(html)[1], 'base64');
  const styleHash = sha256(/<style>([\s\S]*?)<\/style>/.exec(html)[1], 'base64');
  const documentCsp = genericCsp.replace("'wasm-unsafe-eval';", `'wasm-unsafe-eval' 'sha256-${scriptHash}';`)
    .replace("style-src 'self';", `style-src 'self' 'sha256-${styleHash}';`);
  let servedBytes = 0;
  for (const [file, mime] of Object.entries(expected)) {
    const response = servedAsset(serve, `/${file}`, [['Host', host], ['Origin', origin]]);
    assert.equal(response.headers['Content-Type'], mime, file);
    assert.equal(response.headers['Content-Security-Policy'], file === 'index.html' ? documentCsp : genericCsp, file);
    assert.equal(response.headers['Content-Length'], response.body.length, file);
    assert.equal(sha256(response.body), files[file].sha256, file);
    servedBytes += response.body.length;
  }
  assert.equal(servedBytes, totalBytes);

  // Even byte-for-byte identical generic assets do not inherit a verified map's CSP.
  const copy = pairedPlayerAssets({ '/index.html': assets['/index.html'] });
  assert.equal(servedAsset(copy, '/index.html').headers['Content-Security-Policy'], genericCsp);
  for (const path of ['/', '/index.html?', '/web/index.html', '/manifest.json', '/Beacon.exe']) {
    assert.equal(serve(request(path, [['Host', host]]), undefined, host), false, path);
  }

  const directory = await tempBuild(t);
  const web = join(directory, 'web');
  await copyFile(join(buildDirectory, 'manifest.json'), join(directory, 'manifest.json'));
  await mkdir(web);
  for (const file of Object.keys(files)) await writeFile(join(web, file), '');
  await writeFile(join(web, 'extra.js'), '');
  await assert.rejects(verifiedBeaconAssets(directory), /unexpected Beacon Web export inventory/i);
  await rm(join(web, 'extra.js'));
  await assert.rejects(verifiedBeaconAssets(directory), /Beacon Web asset size mismatch/);
  // Keep only the expected lengths. No export is evaluated and no genuine bytes
  // are needed beyond the pinned manifest to exercise content rejection.
  for (const [file, { bytes }] of Object.entries(files)) await truncate(join(web, file), bytes);
  await assert.rejects(verifiedBeaconAssets(directory), /Beacon Web asset digest mismatch/);
});

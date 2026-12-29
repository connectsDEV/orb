import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { offlineFixture } from './fixture.mjs';
import { playerConsent } from './index.mjs';

// Test-only entry point. The process, isolated origin and virtual authenticator
// are discarded together. No credential persists and no transaction is signed.
if (!process.send) throw new Error('Use a trusted private test driver with IPC and an isolated virtual authenticator.');
const page = readFileSync(new URL('consent.html', import.meta.url));
const script = readFileSync(new URL('consent-browser.mjs', import.meta.url));
const holder = randomBytes(32).toString('base64url');
const ticket = randomBytes(32).toString('base64url');
const f = offlineFixture();
const book = f.open();
const roles = f.actors;
const intent = f.intent(book, { nonce: '1' });
let now = Date.now();
let gate, phase = 'new', origin;

function handle(path, input) {
  if (path === '/enroll' && phase === 'new') {
    // Enrollment is local test setup, not a claim of remote attestation or identity.
    gate = playerConsent({ origin, credentialId: input.id, publicKey: input.publicKey, userHandle: holder,
      clock: () => now }, request => book.consent(roles.player, request));
    phase = 'negative';
    return { challenge: gate.challenge(intent) };
  }
  if (path === '/controls' && phase === 'negative') {
    // Change the amount and issue a new challenge. The old response must not authorize it.
    gate.challenge(f.intent(book, { nonce: '2', amount: '21' }));
    assert.throws(() => gate.confirm(input), /Invalid or expired/);
    phase = 'expired';
    return { challenge: gate.challenge(intent) };
  }
  if (path === '/expired' && phase === 'expired') {
    now += 60_000;
    assert.throws(() => gate.confirm(input), /Invalid or expired/);
    assert.throws(() => book.reserve(roles.operator, intent), /consent/);
    phase = 'ready';
    return { challenge: gate.challenge(intent) };
  }
  if (path === '/consent' && phase === 'ready') {
    phase = 'complete';
    const binding = gate.confirm(input);
    assert.throws(() => gate.confirm(input), /Invalid or expired/);
    assert.throws(() => book.reserve(roles.operator, intent), /limited fee approval/);
    book.approveFee(roles.feePayer, intent);
    assert.throws(() => book.reserve(roles.operator, intent), /transaction-source approval/);
    book.approveTransaction(roles.transactionSigner, intent);
    assert.equal(book.reserve(roles.operator, intent).binding, binding);
    book.withdraw(roles.player);
    assert.throws(() => book.authorize(roles.signer, intent), /stopped|withdrawn/i);
    assert.equal(book.snapshot(roles.auditor).issued, '0');
    return { status: 'Consent verified once. Changed intent, expiry and replay refused. Separate fee and source approval required. Withdrawal blocked dispatch. Nothing spent.' };
  }
  throw new Error('Unexpected test phase.');
}

const server = createServer(async (req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
  if (req.headers.host !== new URL(origin).host) return res.writeHead(403).end();
  if (req.method === 'GET' && req.url === '/') return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page);
  if (req.method === 'GET' && req.url === '/consent-browser.mjs') return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(script);
  if (req.method !== 'POST' || req.headers.origin !== origin || req.headers['x-fixture'] !== ticket ||
      req.headers['content-type'] !== 'application/json') return res.writeHead(403).end();
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 16_384) throw new Error('Oversized request.');
      chunks.push(chunk);
    }
    const data = JSON.parse(Buffer.concat(chunks).toString());
    const result = req.url === '/setup' && phase === 'new'
      ? { holder, challenge: randomBytes(32).toString('base64url'), intent } : handle(req.url, data);
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
  } catch (error) {
    console.error(`Refused ${phase} step (${error.name}).`);
    res.writeHead(400).end();
  }
});
server.listen(0, '127.0.0.1', () => {
  origin = `http://localhost:${server.address().port}`;
  // Only the trusted test driver receives the single-use process capability.
  process.send({ origin, ticket });
});
process.once('disconnect', () => {
  gate?.cancel();
  server.close();
  server.closeAllConnections();
  book.close();
});

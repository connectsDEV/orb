import assert from 'node:assert/strict';
import { once } from 'node:events';
import { copyFile, mkdtemp, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { openIdentity } from '../../identity/index.mjs';
import { createRoomHost, listenLoopback } from '../../room/node.mjs';
import { openSeason } from '../../season/index.mjs';
import { CLAIM, SOURCE_NETWORK, openAchievement } from '../index.mjs';
import { MAX_STATUS_MS, portableConsentScope } from './contract.mjs';
import { openPortableDestination, openPortableStatusImport, openPortableVerifier } from './destination.mjs';
import { openPortableSource, openPortableSourceAudit } from './source.mjs';

const epoch = Date.UTC(2027, 0, 4);
const utc = seconds => new Date(epoch + seconds * 1000).toISOString();
const content = { version: 'winter.v1', buildId: 'relay-local', gameId: 'relay', definitionVersion: 'relay/1',
  pointsPerUnit: 3, maxUnits: 1 };
const seasonId = 'winter';
const eventId = 'relay.final';
const otherEvent = 'relay.heats';
const nullSchema = { type: 'null' };
const code = value => ({ code: value });

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'bagle-portable-'));
  let at = epoch;
  const clock = () => at;
  const sourcePath = join(directory, 'stellar-source.sqlite');
  const identity = openIdentity({ storePath: sourcePath, clock });
  const { projectId, administrator } = identity.host.createProject({ progressKeys: [], itemIds: [] });
  const admin = identity.host.openStaffSession(projectId, administrator.credential).sessionToken;
  function delegate(role) {
    const { credential } = identity.host.grantRole(projectId, admin, role);
    return identity.host.openStaffSession(projectId, credential);
  }
  const jobs = delegate('operator');
  const issuer = delegate('achievement-issuer');
  const verifier = delegate('achievement-verifier');
  const operator = delegate('achievement-operator');
  const roles = { issuerId: issuer.staffId, verifierId: verifier.staffId, operatorId: operator.staffId };
  openAchievement({ identity, network: SOURCE_NETWORK }).configure(projectId, admin, roles);
  const player = identity.players.createGuest(projectId);
  const other = identity.players.createGuest(projectId);
  const pending = new Map();
  const applied = new Set();
  const roomHost = createRoomHost({ clock, games: [{ projectId, ...content, maxInputAgeMs: 100,
    schemas: { public: { type: 'integer' }, private: nullSchema, choice: { const: 'pass' }, input: nullSchema, events: {} },
    async exchange({ scope }) {
      return ({ version, op, messageId, data }) => {
        const scored = applied.has(scope.roomId);
        const proposal = pending.get(scope.roomId);
        let result;
        switch (op) {
          case 'membership': result = { accepted: true }; break;
          case 'advance': result = { events: [] }; break;
          case 'project': result = { public: scored ? 1 : 0, private: null,
            choices: data.authority && !scored ? ['pass'] : [], decisionId: data.authority ? 'baton' : null,
            deadlineMs: data.authority ? epoch + 10_000 : null }; break;
          case 'submit':
            assert.equal(data.choice, 'pass');
            assert.equal(proposal, undefined);
            pending.set(scope.roomId, data.submissionId);
            result = { status: 'proposed' };
            break;
          case 'lookup': result = { status: data.submissionId !== proposal ? 'unknown' : scored ? 'applied' : 'proposed' }; break;
          case 'checkpoint': result = { checkpointId: `relay:${data.tick}`, tick: data.tick }; break;
          default: assert.fail(op);
        }
        return { version, scope, messageId, result };
      };
    },
  }] });
  const loopback = await listenLoopback(roomHost);
  const season = openSeason({ identity, roomHost, loopback });
  season.creator.publishContent(projectId, admin, content);
  season.creator.promoteContent(projectId, admin, content.version);
  season.creator.createSeason(projectId, admin, { seasonId, opensAtUtc: utc(0), closesAtUtc: utc(20) });
  for (const event of [eventId, otherEvent]) {
    season.creator.scheduleEvent(projectId, admin, { seasonId, eventId: event, opensAtUtc: utc(1), closesAtUtc: utc(10) });
    season.creator.activateEvent(projectId, admin, event);
  }
  const policy = { projectId, issuer: 'winter-qualification', recipient: 'review-sepolia', seasonId, eventId,
    contentVersion: content.version, buildId: content.buildId, gameId: content.gameId, definitionVersion: content.definitionVersion,
    stellarReset: 'a'.repeat(64), sepoliaEpoch: 'b'.repeat(64) };
  const options = { identity, sourcePath, bindingPath: join(directory, 'source-bindings.sqlite'), policy, roles, clock };
  const destinationOptions = { storePath: join(directory, 'sepolia-destination.sqlite'),
    journalId: '553efdee-5980-4a94-bc8f-27ac8274e1b5', policy };
  const source = openPortableSource({ ...options, create: true });
  const audit = openPortableSourceAudit(options);
  let destination = openPortableDestination({ ...destinationOptions, clock, create: true });
  let importer = openPortableStatusImport({ ...destinationOptions, clock });
  let readback = openPortableVerifier({ ...destinationOptions, clock });
  let sourceClosed = false;
  function stopSource() {
    if (sourceClosed) return;
    sourceClosed = true;
    audit.close();
    source.close();
    identity.host.close();
  }
  t.after(async () => {
    readback?.close();
    importer?.close();
    destination?.close();
    await loopback.close();
    await roomHost.shutdown();
    stopSource();
    await rm(directory, { recursive: true, force: true });
  });

  async function score(event, guest) {
    at = epoch + 2000;
    const match = await season.matches.create(projectId, jobs.sessionToken, event);
    const { client, reply } = await season.matches.join(match.scope, guest.sessionToken);
    const { result: offer } = await match.client.request('offer', {
      seatId: 'runner', memberId: reply.result.memberId, expiresAtMs: at + 1000,
    });
    const { result: authority } = await client.request('claim', { offerId: offer.offerId });
    const { result: projection } = await client.request('snapshot', {});
    const { result: { submissionId } } = await client.request('action', {
      ...authority, revision: projection.revision, key: 'pass', choice: 'pass',
    });
    applied.add(match.scope.roomId);
    assert.equal((await roomHost.acknowledge(match.scope, submissionId, 'applied')).status, 'applied');
    assert.deepEqual(season.matches.recordScore(match.scope, submissionId, 1), { status: 'recorded', points: 3 });
  }
  function finish() {
    at = epoch + 10_000;
    for (const event of [eventId, otherEvent]) season.operator.completeEvent(projectId, jobs.sessionToken, event);
  }
  const request = { scope: portableConsentScope(policy), expiresAtMs: epoch + 60_000 };
  function issue(guest = player) {
    return source.issue(issuer.sessionToken, source.consent(guest.sessionToken, request));
  }
  function cut(credential) { return audit.read(credential.credentialId); }
  async function reopen(archive) {
    readback?.close();
    importer?.close();
    destination?.close();
    readback = importer = destination = undefined;
    if (archive) await copyFile(archive, destinationOptions.storePath);
    destination = openPortableDestination({ ...destinationOptions, clock });
    importer = openPortableStatusImport({ ...destinationOptions, clock });
    readback = openPortableVerifier({ ...destinationOptions, clock });
  }
  return { directory, sourcePath, source, audit, score, finish, player, other, issuer, jobs, request, issue, cut, reopen,
    destinationOptions, options, clock, stopSource, advance: ms => { at += ms; },
    publish: evidence => importer.publish(evidence), get destination() { return destination; }, get readback() { return readback; } };
}

test('only exact completed event scoring and explicit portable consent lead to independently read credit', async t => {
  const f = await fixture(t);
  await f.score(eventId, f.player);
  assert.throws(() => f.issue(), code('not_earned'));
  await f.score(otherEvent, f.other);
  f.finish();
  assert.throws(() => f.issue(f.other), code('not_earned'));
  const { request } = f;
  assert.throws(() => f.source.consent(f.player.sessionToken, { ...request, scope: { ...request.scope, targetNetwork: 'mainnet' } }),
    code('wrong_scope'));
  assert.throws(() => f.source.consent(f.player.sessionToken, { ...request, expiresAtMs: f.clock() + 300_001 }), code('expired'));
  const id = f.source.consent(f.player.sessionToken, request);
  assert.throws(() => f.audit.read(id), code('unissued'));
  assert.throws(() => f.source.issue(f.jobs.sessionToken, id), code('forbidden'));
  const credential = f.source.issue(f.issuer.sessionToken, id);
  assert.equal(credential.claim, CLAIM);
  assert.equal(credential.sourceNetwork, 'stellar:testnet');
  assert.equal(credential.targetNetwork, 'eip155:11155111');
  const evidence = f.cut(credential);
  assert.equal(evidence.cut.consent, 'active');
  assert.equal(evidence.cut.issuance, 'active');
  assert.ok(!JSON.stringify(evidence).includes(f.player.participantId));
  for (const name of ['evidenceId', 'participantId', 'score', 'seat', 'grantId', 'issuerId']) {
    assert.ok(!Object.hasOwn(credential, name), name);
  }
  assert.deepEqual(f.readback.verify(credential, credential.subject), { status: 'unknown_status' });
  assert.throws(() => f.destination.accept(credential, credential.subject), code('unknown_status'));
  assert.throws(() => f.destination.accept({ ...credential, cut: evidence.cut }, credential.subject), code('malformed'));
  f.publish(evidence);
  f.stopSource();
  await rename(f.sourcePath, `${f.sourcePath}.offline`);
  assert.deepEqual(f.readback.verify(credential, credential.subject), { status: 'eligible' });
  assert.deepEqual(f.readback.readCredit(credential, credential.subject), { status: 'not_credited' });
  const credit = f.destination.accept(credential, credential.subject);
  assert.deepEqual(f.readback.readCredit(credential, credential.subject), {
    status: 'credited', creditId: credit.creditId, creditedAtMs: f.clock(),
  });
});

test('a pinned scope, authenticated subject, bound status and current cut are required', async t => {
  const f = await fixture(t);
  await f.score(eventId, f.player);
  f.finish();
  const credential = f.issue();
  const original = f.cut(credential);
  f.publish(original);
  const substitutions = { schemaVersion: 2, claim: 'rewards', eventId: otherEvent, contentVersion: 'winter.v2',
    buildId: 'another-build', gameId: 'another-game', definitionVersion: 'relay/2', issuer: 'substitute', recipient: 'another-verifier',
    sourceNetwork: 'stellar:mainnet', targetNetwork: 'eip155:1', stellarReset: 'c'.repeat(64), sepoliaEpoch: 'd'.repeat(64) };
  for (const [name, value] of Object.entries(substitutions)) {
    assert.throws(() => f.destination.accept({ ...credential, [name]: value }, credential.subject), code('wrong_scope'), name);
  }
  const stranger = 'e'.repeat(64);
  assert.throws(() => f.destination.accept(credential, stranger), code('wrong_subject'));
  assert.throws(() => f.destination.accept({ ...credential, subject: stranger }, stranger), code('unknown_status'));
  const second = f.issue();
  assert.equal(second.subject, credential.subject);
  const alternate = { ...f.options.policy, recipient: 'other-destination' };
  const otherSource = openPortableSource({ ...f.options, policy: alternate,
    bindingPath: join(f.directory, 'other-bindings.sqlite'), create: true });
  try {
    const grant = otherSource.consent(f.player.sessionToken, { ...f.request, scope: portableConsentScope(alternate) });
    assert.notEqual(otherSource.issue(f.issuer.sessionToken, grant).subject, credential.subject);
  } finally {
    otherSource.close();
  }
  assert.throws(() => f.publish({ credential: second, cut: original.cut }), code('wrong_status'));
  f.advance(MAX_STATUS_MS);
  assert.throws(() => f.destination.accept(credential, credential.subject), code('stale_status'));
  f.publish(f.cut(credential));
  f.advance(30_000);
  assert.throws(() => f.destination.accept(credential, credential.subject), code('expired'));
  f.advance(-1);
  assert.throws(() => f.destination.accept(credential, credential.subject), code('invalid_clock'));
});

test('withdrawal and issuer revocation arrive through distinct checks and old cuts cannot revive either', async t => {
  const f = await fixture(t);
  await f.score(eventId, f.player);
  f.finish();
  const first = f.issue();
  const active = f.cut(first);
  f.publish(active);
  f.source.withdraw(f.player.sessionToken, first.credentialId);
  f.advance(1);
  const withdrawal = f.cut(first);
  assert.equal(withdrawal.cut.consent, 'withdrawn');
  assert.equal(withdrawal.cut.issuance, 'active');
  f.publish(withdrawal);
  assert.throws(() => f.publish(active), code('old_cut'));
  assert.throws(() => f.destination.accept(first, first.subject), code('withdrawn'));
  const second = f.issue();
  const third = f.issue();
  f.advance(1);
  f.publish(f.cut(second));
  f.source.revoke(f.issuer.sessionToken, third.credentialId);
  f.advance(1);
  const revocation = f.cut(third);
  assert.equal(revocation.cut.consent, 'active');
  assert.equal(revocation.cut.issuance, 'revoked');
  f.publish(revocation);
  await f.reopen();
  assert.throws(() => f.destination.accept(second, second.subject), code('revoked'));
  assert.throws(() => f.destination.accept(third, third.subject), code('revoked'));
  assert.deepEqual(f.readback.readCredit(third, third.subject), { status: 'not_credited' });
});

test('simultaneous presentations yield one effect, and restoring the ordinary store does not roll back the journal', async t => {
  const f = await fixture(t);
  await f.score(eventId, f.player);
  f.finish();
  const first = f.issue();
  const second = f.issue();
  const archive = join(f.directory, 'before-credit.sqlite');
  await copyFile(f.destinationOptions.storePath, archive);
  f.publish(f.cut(first));
  f.advance(1);
  f.publish(f.cut(second));
  const gate = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
  const start = new Int32Array(gate);
  assert.throws(() => f.destination.accept(first, first.subject), code('stale_status'));
  const workers = [second, second].map(credential => new Worker(new URL('./race-worker.mjs', import.meta.url), {
    workerData: { options: f.destinationOptions, at: f.clock(), credential, subject: credential.subject, gate },
  }));
  let results;
  try {
    await Promise.all(workers.map(worker => once(worker, 'message')));
    const replies = Promise.all(workers.map(worker => once(worker, 'message')));
    const exits = Promise.all(workers.map(worker => once(worker, 'exit')));
    Atomics.store(start, 0, 1);
    Atomics.notify(start, 0);
    results = (await replies).map(([result]) => result);
    await exits;
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
  assert.deepEqual(results.map(result => result.status).sort(), ['already_credited', 'credited']);
  const { creditId } = results.find(result => result.status === 'credited');
  await f.reopen(archive);
  assert.deepEqual(f.readback.readCredit(second, second.subject), { status: 'credited', creditId, creditedAtMs: f.clock() });
  assert.deepEqual(f.readback.readCredit(first, first.subject), { status: 'not_credited' });
  for (const credential of [first, second]) {
    assert.throws(() => f.destination.accept(credential, credential.subject), code('already_credited'));
  }
  await copyFile(f.destinationOptions.storePath, join(f.directory, 'orphan.sqlite'));
  assert.throws(() => openPortableDestination({ ...f.destinationOptions, storePath: join(f.directory, 'orphan.sqlite') }),
    code('unsafe_restore'));
});

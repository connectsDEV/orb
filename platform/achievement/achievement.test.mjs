import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Worker } from 'node:worker_threads';
import { openIdentity } from '../identity/index.mjs';
import { createRoomHost, listenLoopback } from '../room/node.mjs';
import { openSeason } from '../season/index.mjs';
import { CLAIM, SOURCE_NETWORK, TARGET_NETWORK, openAchievement } from './index.mjs';

const epoch = Date.UTC(2027, 0, 4);
const utc = seconds => new Date(epoch + seconds * 1000).toISOString();
const projectFields = { progressKeys: [], itemIds: [] };
const content = { version: 'winter.v1', buildId: 'relay-local', gameId: 'relay', definitionVersion: 'relay/1',
  pointsPerUnit: 3, maxUnits: 1 };
const seasonId = 'winter';
const eventId = 'relay.final';
const otherEvent = 'relay.heats';
const nullSchema = { type: 'null' };

// Authoritative test game: one baton pass per room, applied only after the game commits it.
function relay({ scope }) {
  let pending;
  let scored = false;
  return {
    commit() { scored = true; },
    exchange({ version, op, messageId, data }) {
      let result;
      switch (op) {
        case 'membership': result = { accepted: true }; break;
        case 'advance': result = { events: [] }; break;
        case 'project': result = { public: scored ? 1 : 0, private: null,
          choices: data.authority && !scored ? ['pass'] : [],
          decisionId: data.authority ? 'baton' : null, deadlineMs: data.authority ? epoch + 10_000 : null }; break;
        case 'submit':
          assert.equal(data.choice, 'pass');
          assert.equal(pending, undefined);
          pending = data.submissionId;
          result = { status: 'proposed' };
          break;
        case 'lookup': result = { status: data.submissionId !== pending ? 'unknown' : scored ? 'applied' : 'proposed' }; break;
        case 'checkpoint': result = { checkpointId: `relay:${data.tick}`, tick: data.tick }; break;
        default: assert.fail(op);
      }
      return { version, scope, messageId, result };
    },
  };
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'bagle-achievement-'));
  const storePath = join(directory, 'project.sqlite');
  let at = epoch;
  const clock = () => at;
  let identity = openIdentity({ storePath, clock });
  const { projectId, administrator } = identity.host.createProject(projectFields);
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
  const games = new Map();
  const roomHost = createRoomHost({ clock, games: [{ projectId, ...content, maxInputAgeMs: 100,
    schemas: { public: { type: 'integer' }, private: nullSchema, choice: { const: 'pass' }, input: nullSchema, events: {} },
    async exchange(input) {
      const game = relay(input);
      games.set(input.scope.roomId, game);
      return game.exchange;
    },
  }] });
  const loopback = await listenLoopback(roomHost);
  t.after(async () => {
    await loopback.close();
    await roomHost.shutdown();
    identity?.host.close();
    await rm(directory, { recursive: true, force: true });
  });
  const season = openSeason({ identity, roomHost, loopback });
  const { creator } = season;
  creator.publishContent(projectId, admin, content);
  creator.promoteContent(projectId, admin, content.version);
  creator.createSeason(projectId, admin, { seasonId, opensAtUtc: utc(0), closesAtUtc: utc(20) });
  for (const event of [eventId, otherEvent]) {
    creator.scheduleEvent(projectId, admin, { seasonId, eventId: event, opensAtUtc: utc(1), closesAtUtc: utc(10) });
    creator.activateEvent(projectId, admin, event);
  }
  const open = network => openAchievement({ identity, network });
  const setup = open(SOURCE_NETWORK);
  setup.configure(projectId, admin, roles);
  const player = identity.players.createGuest(projectId);
  const other = identity.players.createGuest(projectId);
  const request = { projectId, seasonId, eventId, contentVersion: content.version, buildId: content.buildId,
    gameId: content.gameId, definitionVersion: content.definitionVersion, ...roles, schemaVersion: 1, claim: CLAIM,
    sourceNetwork: SOURCE_NETWORK, targetNetwork: TARGET_NETWORK, expiresAtMs: epoch + 60_000 };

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
    games.get(match.scope.roomId).commit();
    assert.equal((await roomHost.acknowledge(match.scope, submissionId, 'applied')).status, 'applied');
    assert.deepEqual(season.matches.recordScore(match.scope, submissionId, 1), { status: 'recorded', points: 3 });
  }

  function finish() {
    at = epoch + 10_000;
    for (const event of [eventId, otherEvent]) season.operator.completeEvent(projectId, jobs.sessionToken, event);
  }
  async function restart(archive) {
    identity.host.close();
    identity = undefined;
    if (archive) await copyFile(archive, storePath);
    identity = openIdentity({ storePath, clock });
  }
  function issue() {
    const source = open(SOURCE_NETWORK);
    return source.issue(issuer.sessionToken, source.consent(player.sessionToken, request));
  }
  return { directory, storePath, clock, score, finish, open, restart, issue, player, other, issuer, verifier, operator, admin, delegate,
    jobs, season, request, projectId, get identity() { return identity; }, advance: value => { at = value; } };
}

const code = value => ({ code: value });

test('only scored participation in the exact completed event can be issued and independently credited', async t => {
  const f = await fixture(t);
  const source = f.open(SOURCE_NETWORK);
  const target = f.open(TARGET_NETWORK);
  const { issuerId, verifierId, operatorId } = f.request;
  assert.throws(() => source.configure(f.projectId, f.admin, { issuerId, verifierId, operatorId: verifierId }), code('malformed'));
  assert.throws(() => source.configure(f.projectId, f.admin, { issuerId, verifierId, operatorId: f.jobs.staffId }), code('forbidden'));
  const outsider = f.delegate('achievement-operator');
  assert.throws(() => source.configure(f.projectId, f.admin, { issuerId, verifierId, operatorId: outsider.staffId }), code('conflict'));
  await f.score(eventId, f.player);
  assert.throws(() => source.consent(f.player.sessionToken, f.request), code('not_earned'));
  await f.score(otherEvent, f.other);
  f.finish();
  assert.deepEqual(f.season.players.readStats(f.projectId, f.other.sessionToken, seasonId), { score: 3, confirmedActions: 1 });
  assert.throws(() => source.consent(f.other.sessionToken, f.request), code('not_earned'));
  assert.throws(() => source.consent(f.player.sessionToken, { ...f.request, contentVersion: 'winter.v2' }), code('not_earned'));
  assert.throws(() => source.consent(f.player.sessionToken, { ...f.request, issuerId: f.jobs.staffId }), code('forbidden'));

  const consent = source.consent(f.player.sessionToken, f.request);
  assert.throws(() => target.reserve(f.verifier.sessionToken, consent), code('unissued'));
  assert.throws(() => source.issue(f.jobs.sessionToken, consent), code('forbidden'));
  assert.throws(() => source.issue(f.player.sessionToken, consent), code('forbidden'));
  const claim = source.issue(f.issuer.sessionToken, consent);
  const foreign = f.identity.host.createProject(projectFields).projectId;
  for (const altered of [ { projectId: foreign }, { subjectId: f.other.participantId }, { issuerId: f.jobs.staffId },
    { eventId: otherEvent }, { contentVersion: 'winter.v2' }, { evidenceId: 'a'.repeat(64) },
    { expiresAtMs: claim.expiresAtMs + 1000 } ]) {
    assert.throws(() => target.reserve(f.verifier.sessionToken, { ...claim, ...altered }), code('forbidden'));
  }
  for (const altered of [ { claim: 'seat' }, { sourceNetwork: TARGET_NETWORK }, { schemaVersion: 2 }, { funds: 1 },
    { seat: 'runner' }, { admin: true }, { privateState: true } ]) {
    assert.throws(() => target.reserve(f.verifier.sessionToken, { ...claim, ...altered }), code('malformed'));
  }
  assert.throws(() => target.reserve(f.issuer.sessionToken, claim), code('forbidden'));
  assert.throws(() => target.credit(f.operator.sessionToken, claim), code('not_reserved'));
  assert.deepEqual(target.reserve(f.verifier.sessionToken, claim), { status: 'reserved' });
  assert.throws(() => target.credit(f.verifier.sessionToken, claim), code('forbidden'));
  assert.deepEqual(target.credit(f.operator.sessionToken, claim), { status: 'credited' });
  assert.deepEqual(f.identity.players.readPlayer(f.projectId, f.player.sessionToken), { revision: 0, progress: {}, inventory: {} });
});

async function race(f, operation, sessionToken, claims) {
  const gate = new Int32Array(new SharedArrayBuffer(4));
  const ready = [];
  const done = claims.map(claim => {
    const worker = new Worker(new URL('./race-worker.mjs', import.meta.url), { workerData: {
      storePath: f.storePath, now: f.clock(), gate, operation, sessionToken, claim,
    } });
    const entered = Promise.withResolvers();
    ready.push(entered.promise);
    return new Promise((resolve, reject) => {
      worker.on('message', value => { if (value === 'ready') entered.resolve(); else resolve(value); });
      worker.once('error', error => { entered.reject(error); reject(error); });
      worker.once('exit', exit => {
        if (exit !== 0) {
          const error = new Error(`Race worker exited with ${exit}`);
          entered.reject(error);
          reject(error);
        }
      });
    });
  });
  return (await Promise.all([
    Promise.all(ready).finally(() => { Atomics.store(gate, 0, 1); Atomics.notify(gate, 0); }), Promise.all(done),
  ]))[1];
}

test('separate adapters racing two approved grants produce only one credit, even after restart and restoration', async t => {
  const f = await fixture(t);
  await f.score(eventId, f.player);
  f.finish();
  const claims = [f.issue(), f.issue()];
  const archive = join(f.directory, 'before-reservation.sqlite');
  await f.identity.host.backup(archive);
  const attempts = await race(f, 'reserve', f.verifier.sessionToken, claims);
  assert.deepEqual(attempts.toSorted(), ['already_reserved', 'reserved']);
  const winner = claims[attempts.indexOf('reserved')];
  const loser = claims[attempts.indexOf('already_reserved')];
  await f.restart();
  assert.throws(() => f.open(TARGET_NETWORK).credit(f.operator.sessionToken, loser), code('already_reserved'));
  assert.deepEqual((await race(f, 'credit', f.operator.sessionToken, [winner, winner])).toSorted(), ['already_credited', 'credited']);
  await f.restart(archive);
  const target = f.open(TARGET_NETWORK);
  assert.throws(() => target.reserve(f.verifier.sessionToken, loser), code('already_credited'));
  assert.deepEqual(target.credit(f.operator.sessionToken, winner), { status: 'already_credited' });
});

test('achievement staff cannot create season matches or complete the event they verify', async t => {
  const f = await fixture(t);
  const actors = [f.issuer, f.verifier, f.operator];
  f.advance(epoch + 2000);
  for (const { sessionToken } of actors) {
    await assert.rejects(f.season.matches.create(f.projectId, sessionToken, eventId), code('forbidden'));
  }
  await f.score(eventId, f.player);
  f.advance(epoch + 10_000);
  for (const { sessionToken } of actors) {
    assert.throws(() => f.season.operator.completeEvent(f.projectId, sessionToken, eventId), code('forbidden'));
  }
  f.finish();
  assert.deepEqual(f.open(TARGET_NETWORK).reserve(f.verifier.sessionToken, f.issue()), { status: 'reserved' });
});

test('the first issuance time fences reserve and credit, even after retry and archive restore', async t => {
  const f = await fixture(t);
  await f.score(eventId, f.player);
  f.finish();
  let source = f.open(SOURCE_NETWORK);
  const consent = source.consent(f.player.sessionToken, f.request);
  const archive = join(f.directory, 'before-issue.sqlite');
  await f.identity.host.backup(archive);
  f.advance(epoch + 9000);
  assert.throws(() => source.issue(f.issuer.sessionToken, consent), code('not_yet_consented'));
  f.advance(epoch + 12_000);
  const issued = source.issue(f.issuer.sessionToken, consent);
  f.advance(epoch + 14_000);
  source.issue(f.issuer.sessionToken, consent);

  await f.restart(archive);
  source = f.open(SOURCE_NETWORK);
  const target = f.open(TARGET_NETWORK);
  f.advance(epoch + 11_000);
  assert.throws(() => source.issue(f.issuer.sessionToken, consent), code('not_yet_issued'));
  assert.throws(() => target.reserve(f.verifier.sessionToken, issued), code('not_yet_issued'));
  f.advance(epoch + 12_000);
  assert.deepEqual(target.reserve(f.verifier.sessionToken, issued), { status: 'reserved' });
  f.advance(epoch + 11_000);
  assert.throws(() => target.credit(f.operator.sessionToken, issued), code('not_yet_issued'));
  f.advance(epoch + 12_000);
  assert.deepEqual(target.credit(f.operator.sessionToken, issued), { status: 'credited' });
});

for (const [duty, stopToken] of [
  ['project administrator', f => f.admin],
  ['pinned credit operator', f => f.operator.sessionToken],
]) {
  test(`${duty} can Stop pending credit across restoration`, async t => {
    const f = await fixture(t);
    await f.score(eventId, f.player);
    f.finish();
    const first = f.issue();
    const second = f.issue();
    const outsider = f.delegate('achievement-operator');
    const source = f.open(SOURCE_NETWORK);
    const archive = join(f.directory, 'before-stop.sqlite');
    await f.identity.host.backup(archive);
    f.open(TARGET_NETWORK).reserve(f.verifier.sessionToken, first);
    for (const actor of [f.issuer, f.verifier, f.jobs, outsider]) {
      assert.throws(() => source.stop(f.projectId, actor.sessionToken), code('forbidden'));
    }
    source.stop(f.projectId, stopToken(f));
    await f.restart(archive);
    const target = f.open(TARGET_NETWORK);
    assert.throws(() => target.credit(f.operator.sessionToken, first), code('stopped'));
    assert.throws(() => target.reserve(f.verifier.sessionToken, second), code('stopped'));
  });
}

test('withdrawal, expiry and deleted subjects refuse pending credit', async t => {
  const f = await fixture(t);
  await f.score(eventId, f.player);
  await f.score(otherEvent, f.other);
  f.finish();
  let source = f.open(SOURCE_NETWORK);
  const archive = join(f.directory, 'before-withdrawal.sqlite');
  const claim = f.issue();
  const otherConsent = source.consent(f.other.sessionToken, { ...f.request, eventId: otherEvent });
  const otherClaim = source.issue(f.issuer.sessionToken, otherConsent);
  await f.identity.host.backup(archive);
  f.open(TARGET_NETWORK).reserve(f.verifier.sessionToken, claim);
  assert.throws(() => source.withdraw(f.other.sessionToken, claim), code('forbidden'));
  source.withdraw(f.player.sessionToken, claim);
  await f.restart(archive);
  source = f.open(SOURCE_NETWORK);
  const target = f.open(TARGET_NETWORK);
  assert.throws(() => target.credit(f.operator.sessionToken, claim), code('revoked'));
  target.reserve(f.verifier.sessionToken, otherClaim);
  f.advance(otherClaim.expiresAtMs);
  assert.throws(() => target.credit(f.operator.sessionToken, otherClaim), code('expired'));
  f.identity.players.deleteGuest(f.projectId, f.other.sessionToken, 'delete-guest');
  assert.throws(() => source.revokeEvidence(f.projectId, f.issuer.sessionToken, otherClaim.evidenceId), code('forbidden'));
  await assert.rejects(f.restart(archive), code('unsafe_restore'));
});

test('revoking only issued evidence bars a reserved claim and another approved grant across restoration', async t => {
  const f = await fixture(t);
  await f.score(eventId, f.player);
  f.finish();
  const first = f.issue();
  const second = f.issue();
  const source = f.open(SOURCE_NETWORK);
  const target = f.open(TARGET_NETWORK);
  assert.deepEqual(target.reserve(f.verifier.sessionToken, first), { status: 'reserved' });
  assert.throws(() => target.reserve(f.verifier.sessionToken, second), code('already_reserved'));
  const archive = join(f.directory, 'before-evidence-revocation.sqlite');
  await f.identity.host.backup(archive);
  assert.throws(() => source.revokeEvidence(f.projectId, f.operator.sessionToken, first.evidenceId), code('forbidden'));
  source.revokeEvidence(f.projectId, f.issuer.sessionToken, first.evidenceId);
  assert.throws(() => target.credit(f.operator.sessionToken, first), code('evidence_revoked'));
  await f.restart(archive);
  const restoredTarget = f.open(TARGET_NETWORK);
  assert.throws(() => restoredTarget.credit(f.operator.sessionToken, first), code('evidence_revoked'));
  assert.throws(() => restoredTarget.reserve(f.verifier.sessionToken, second), code('evidence_revoked'));
  assert.throws(() => f.open(SOURCE_NETWORK).consent(f.player.sessionToken, f.request), code('evidence_revoked'));
});

test('withdrawing a pinned issuer role between reserve and credit denies a previously approved claim', async t => {
  const f = await fixture(t);
  await f.score(eventId, f.player);
  f.finish();
  const claim = f.issue();
  f.open(TARGET_NETWORK).reserve(f.verifier.sessionToken, claim);
  f.identity.host.revokeRole(f.projectId, f.admin, f.issuer.staffId);
  await f.restart();
  assert.throws(() => f.open(TARGET_NETWORK).credit(f.operator.sessionToken, claim), code('forbidden'));
});

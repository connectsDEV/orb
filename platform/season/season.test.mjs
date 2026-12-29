import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openIdentity } from '../identity/index.mjs';
import { createRoomHost, listenLoopback } from '../room/node.mjs';
import { openSeason } from './index.mjs';

const at = n => new Date(Date.UTC(2027, 0, 4, 0, 0, n)).toISOString();
const notAllowed = { code: 'forbidden' };
const projectData = { progressKeys: ['level'], itemIds: ['crest', 'banner'] };
const selection = { gameId: 'steps', definitionVersion: 'typed/1' };
const buildId = 'steps-local';
const nullSchema = { type: 'null' };
const schemas = { public: { type: 'integer', minimum: 0 }, private: nullSchema,
  choice: { const: 'step' }, input: nullSchema, events: {} };
const v1 = { ...selection, buildId, version: 'spring.v1', pointsPerUnit: 3, maxUnits: 2, configuration: { marker: 'blue' } };
const v2 = { ...v1, version: 'spring.v2', pointsPerUnit: 5, configuration: { marker: 'gold' } };
const spring = { seasonId: 'spring', opensAtUtc: at(0), closesAtUtc: at(20) };
const summer = { seasonId: 'summer', opensAtUtc: at(20), closesAtUtc: at(40) };
const opening = { eventId: 'opening.day', seasonId: 'spring', opensAtUtc: at(2), closesAtUtc: at(12),
  reward: { itemId: 'crest', quantity: 1, minimumScore: 6 } };
const summerEvent = { eventId: 'summer', seasonId: 'summer', opensAtUtc: at(20), closesAtUtc: at(30) };

async function fixture(t, initializeGame) {
  const directory = await mkdtemp(join(tmpdir(), 'bagle-season-'));
  const storePath = join(directory, 'project.sqlite');
  let time = Date.parse(at(0));
  const clock = () => time;
  let identity = openIdentity({ storePath, clock });
  const { projectId, administrator } = identity.host.createProject(projectData);
  const admin = identity.host.openStaffSession(projectId, administrator.credential);
  const operator = identity.host.grantRole(projectId, admin.sessionToken, 'operator');
  const jobs = identity.host.openStaffSession(projectId, operator.credential);
  const project = { projectId, buildId };
  const games = new Map();
  const roomHost = createRoomHost({ clock, games: [{ ...project, ...selection, maxInputAgeMs: 100, schemas,
    async exchange({ scope }) {
      const initialScore = initializeGame ? await initializeGame(scope, season.matches) : 0;
      const actions = new Map();
      const leases = new Map();
      const deadline = clock() + 20_000;
      let total = 0;
      games.set(scope.roomId, {
        commit(submissionId, outcome) {
          const action = actions.get(submissionId);
          assert.equal(action.status, 'proposed');
          if (outcome === 'applied') {
            assert.equal(leases.get(action.seatId), action.generation);
            assert.ok(clock() < deadline);
            total++;
          }
          action.status = outcome;
        },
      });
      return ({ version, op, messageId, data }) => {
        let result;
        switch (op) {
          case 'membership': {
            if (data.change === 'claim') leases.set(data.authority.seatId, data.authority.generation);
            if (data.change === 'revoke') leases.delete(data.authority.seatId);
            result = { accepted: true };
            break;
          }
          case 'advance': result = { events: [] }; break;
          case 'project': {
            const authority = data.authority;
            result = { public: initialScore + total, private: null, choices: authority && total === 0 ? ['step'] : [],
              decisionId: authority ? 'turn-one' : null, deadlineMs: authority ? deadline : null };
            break;
          }
          case 'submit': {
            assert.ok(!actions.has(data.submissionId), 'the original room action was dispatched only once');
            assert.equal(leases.get(data.seatId), data.generation);
            actions.set(data.submissionId, { ...data, status: 'proposed' });
            result = { status: 'proposed' };
            break;
          }
          case 'lookup': result = { status: actions.get(data.submissionId)?.status ?? 'unknown' }; break;
          case 'checkpoint': result = { checkpointId: `${scope.roomId}:${data.tick}`, tick: data.tick }; break;
          default: assert.fail(op);
        }
        return { version, scope, messageId, result };
      };
    },
  }] });
  const loopback = await listenLoopback(roomHost);
  let season = openSeason({ identity, roomHost, loopback });
  t.after(async () => {
    await loopback.close();
    await roomHost.shutdown();
    identity?.host.close();
    await rm(directory, { recursive: true, force: true });
  });

  function configure() {
    const creator = season.creator;
    creator.publishContent(projectId, admin.sessionToken, v1);
    creator.promoteContent(projectId, admin.sessionToken, v1.version);
    creator.createSeason(projectId, admin.sessionToken, spring);
    return creator.scheduleEvent(projectId, admin.sessionToken, opening);
  }

  function returning(guest) {
    const handoff = identity.players.prepareRecoveryCode(projectId, guest.recoveryCode, 'recover-guest');
    return { ...identity.players.recoverGuest(projectId, guest.recoveryCode, 'recover-guest', handoff.recoveryCode),
      recoveryCode: handoff.recoveryCode };
  }

  async function propose(match, guest, key = 'step') {
    const { client, reply } = await season.matches.join(match.scope, guest.sessionToken);
    const seatId = 'runner';
    const { result: offer } = await match.client.request('offer', { seatId, memberId: reply.result.memberId, expiresAtMs: clock() + 1000 });
    const { result: authority } = await client.request('claim', { offerId: offer.offerId });
    const { result: projection } = await client.request('snapshot', {});
    const action = { ...authority, revision: projection.revision, key, choice: 'step' };
    const { result: proposal } = await client.request('action', action);
    return { client, proposal, action };
  }

  async function commit(scope, submissionId, status = 'applied') {
    games.get(scope.roomId).commit(submissionId, status);
    const result = await roomHost.acknowledge(scope, submissionId, status);
    assert.equal(result.status, status);
  }

  async function restore(archive) {
    identity?.host.close();
    identity = undefined;
    if (archive) await copyFile(archive, storePath);
    identity = openIdentity({ storePath, clock });
    season = openSeason({ identity, roomHost, loopback });
  }

  return { directory, storePath, roomHost, projectId, admin: admin.sessionToken, jobs: jobs.sessionToken, configure, returning, propose, commit, restore,
    time: seconds => { time = Date.parse(at(seconds)); }, get identity() { return identity; }, get season() { return season; } };
}

test('concurrent room factories read their own content pins before the first advance', async t => {
  const firstEntered = Promise.withResolvers();
  const releaseFirst = Promise.withResolvers();
  const f = await fixture(t, async (scope, matches) => {
    const pin = matches.readContent(scope);
    if (pin.version === v1.version) {
      assert.throws(() => matches.readContent({ ...scope, buildId: 'other' }), notAllowed);
      firstEntered.resolve();
      await releaseFirst.promise;
      assert.deepEqual(matches.readContent(scope), v1);
    } else {
      assert.deepEqual(pin, v2);
    }
    return pin.pointsPerUnit;
  });
  const { projectId: project, admin, jobs, season } = f;
  f.configure();
  season.creator.activateEvent(project, admin, opening.eventId);
  f.time(2);
  const first = season.matches.create(project, jobs, opening.eventId);
  const initial = await Promise.race([firstEntered.promise, first]);
  assert.equal(initial, undefined);
  try {
    season.creator.publishContent(project, admin, v2);
    season.creator.promoteContent(project, admin, v2.version);
    const next = { ...opening, eventId: 'second.day' };
    season.creator.scheduleEvent(project, admin, next);
    season.creator.activateEvent(project, admin, next.eventId);
    const second = await season.matches.create(project, jobs, next.eventId);
    assert.deepEqual(season.matches.readContent(second.scope), v2);
    assert.equal(second.reply.result.public, 5);
  } finally {
    releaseFirst.resolve();
  }
  const match = await first;
  assert.deepEqual(season.matches.readContent(match.scope), v1);
  assert.equal(match.reply.result.public, 3);
});

test('an invalidated room initialization releases its provisional content pin', async t => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = await fixture(t, async (scope, matches) => {
    assert.deepEqual(matches.readContent(scope), v1);
    entered.resolve(scope);
    await release.promise;
    return 3;
  });
  const { projectId: project, admin, jobs, season } = f;
  f.configure();
  season.creator.activateEvent(project, admin, opening.eventId);
  f.time(2);
  const openingRoom = season.matches.create(project, jobs, opening.eventId);
  const scope = await Promise.race([entered.promise, openingRoom]);
  try {
    season.creator.stopEvent(project, admin, opening.eventId);
  } finally {
    release.resolve();
  }
  await assert.rejects(openingRoom, { code: 'closed' });
  assert.throws(() => season.matches.readContent(scope), notAllowed);
  assert.throws(() => f.roomHost.admit(scope, 'runner', Date.parse(at(3))), { code: 'closed' });
});

test('a failed game factory leaves no content pin', async t => {
  let failedScope;
  const f = await fixture(t, (scope, matches) => {
    matches.readContent(scope);
    failedScope = scope;
    throw new Error('game setup failed');
  });
  const { projectId: project, admin, jobs, season } = f;
  f.configure();
  season.creator.activateEvent(project, admin, opening.eventId);
  f.time(2);
  await assert.rejects(season.matches.create(project, jobs, opening.eventId), { code: 'unavailable' });
  assert.throws(() => season.matches.readContent(failedScope), notAllowed);
  assert.throws(() => f.roomHost.admit(failedScope, 'runner', Date.parse(at(3))), notAllowed);
});

test('a private season pins content across rooms and counts an applied action once across guest return and room reconnect', async t => {
  const f = await fixture(t);
  const { projectId: project, admin, jobs, season, identity } = f;
  const guest = identity.players.createGuest(project);
  const peer = identity.players.createGuest(project);
  assert.equal(f.configure().status, 'scheduled');
  assert.equal(season.creator.activateEvent(project, admin, opening.eventId).status, 'activated');
  await assert.rejects(season.matches.create(project, jobs, opening.eventId), { code: 'closed' });
  assert.equal(identity.host.saveProgress(project, guest.sessionToken, 0, { level: 4 }), 1);
  f.time(2);
  const match = await season.matches.create(project, jobs, opening.eventId);
  season.creator.publishContent(project, admin, v2);
  season.creator.promoteContent(project, admin, v2.version);
  const nextRoom = await season.matches.create(project, jobs, opening.eventId);
  assert.deepEqual(match.content, v1);
  assert.deepEqual(season.matches.readContent(nextRoom.scope), v1);
  const original = await f.propose(match, guest);
  const { submissionId } = original.proposal;
  assert.throws(() => season.matches.recordScore(match.scope, submissionId, 2), { code: 'pending_effect' });
  await f.commit(match.scope, submissionId);
  assert.deepEqual(season.matches.recordScore(match.scope, submissionId, 2), { status: 'recorded', points: 6 });
  const { memberId, cursor } = original.client;
  await original.client.disconnect();
  await assert.rejects(season.matches.resume(match.scope, peer.sessionToken, memberId, cursor), notAllowed);
  const returned = f.returning(guest);
  await assert.rejects(season.matches.resume(match.scope, guest.sessionToken, memberId, cursor), notAllowed);
  const resumed = await season.matches.resume(match.scope, returned.sessionToken, memberId, cursor);
  const { result: replayed } = await resumed.client.request('action', original.action);
  assert.deepEqual(replayed, { submissionId, status: 'applied' });
  assert.deepEqual(season.matches.recordScore(match.scope, replayed.submissionId, 2), { status: 'duplicate', points: 6 });
  assert.throws(() => season.matches.recordScore(match.scope, submissionId, 1), { code: 'conflict' });
  assert.throws(() => season.matches.recordScore(nextRoom.scope, submissionId, 2), { code: 'pending_effect' });
  assert.throws(() => season.matches.recordScore({ ...match.scope, buildId: 'other' }, submissionId, 2), notAllowed);

  const peerAction = await f.propose(nextRoom, peer);
  await f.commit(nextRoom.scope, peerAction.proposal.submissionId);
  assert.throws(() => season.matches.recordScore(nextRoom.scope, peerAction.proposal.submissionId, 3), { code: 'malformed' });
  assert.deepEqual(season.matches.recordScore(nextRoom.scope, peerAction.proposal.submissionId, 1), { status: 'recorded', points: 3 });
  assert.throws(() => identity.host.saveProgress(project, returned.sessionToken, 0, { level: 100 }), { code: 'stale' });
  assert.deepEqual(identity.players.readPlayer(project, returned.sessionToken), { revision: 1, progress: { level: 4 }, inventory: {} });
  assert.deepEqual(season.players.readStats(project, returned.sessionToken, spring.seasonId), { score: 6, confirmedActions: 1 });
  assert.deepEqual(season.players.leaderboard(project, returned.sessionToken, spring.seasonId), [
    { participantId: guest.participantId, score: 6, rank: 1 }, { participantId: peer.participantId, score: 3, rank: 2 },
  ]);
  season.creator.createGroup(project, admin, 'sparrows');
  season.creator.setGroupMembership(project, admin, 'sparrows', peer.participantId, true);
  assert.throws(() => season.players.leaderboard(project, returned.sessionToken, spring.seasonId, { groupId: 'sparrows' }), notAllowed);
  assert.deepEqual(season.players.groups(project, peer.sessionToken), ['sparrows']);
  assert.deepEqual(season.players.leaderboard(project, peer.sessionToken, spring.seasonId, { groupId: 'sparrows' }), [
    { participantId: peer.participantId, score: 3, rank: 1 },
  ]);
  season.creator.setGroupMembership(project, admin, 'sparrows', peer.participantId, false);
  assert.deepEqual(season.players.groups(project, peer.sessionToken), []);
  identity.players.deleteGuest(project, returned.sessionToken, 'delete-guest');
  assert.deepEqual(season.players.leaderboard(project, peer.sessionToken, spring.seasonId), [
    { participantId: peer.participantId, score: 3, rank: 1 },
  ]);
});

test('a completed event and independent creator grant survive restart and backup restore without replaying effects', async t => {
  const f = await fixture(t);
  const { projectId: project, admin, jobs } = f;
  const { host, players } = f.identity;
  const guest = players.createGuest(project);
  const stranger = players.createGuest(project);
  const other = host.createProject(projectData);
  const foreign = players.createGuest(other.projectId);
  const grant = { participantId: guest.participantId, grantId: `welcome:${guest.participantId}`, itemId: 'banner', quantity: 2 };
  assert.throws(() => host.grantCreatorInventory(project, jobs, grant), notAllowed);
  assert.throws(() => host.grantCreatorInventory(other.projectId, admin, grant), notAllowed);
  assert.throws(() => host.grantCreatorInventory(project, admin, { ...grant, participantId: foreign.participantId }), notAllowed);
  assert.deepEqual(host.grantCreatorInventory(project, admin, grant), { status: 'granted', revision: 1 });
  assert.equal(host.saveProgress(project, guest.sessionToken, 1, { level: 8 }), 2);
  assert.throws(() => host.savePlayer(project, guest.sessionToken, 2, { progress: { level: 0 }, inventory: {} }), notAllowed);
  assert.throws(() => host.grantCreatorInventory(project, admin, { ...grant, quantity: 1 }), { code: 'conflict' });
  f.configure();
  f.season.creator.activateEvent(project, admin, opening.eventId);
  f.time(2);
  const match = await f.season.matches.create(project, jobs, opening.eventId);
  const { proposal } = await f.propose(match, guest);
  await f.commit(match.scope, proposal.submissionId);
  f.season.matches.recordScore(match.scope, proposal.submissionId, 2);
  assert.throws(() => f.season.operator.grantEventReward(project, jobs, opening.eventId, guest.participantId), { code: 'unavailable' });
  assert.throws(() => f.season.operator.completeEvent(project, jobs, opening.eventId), { code: 'unavailable' });
  f.time(12);
  assert.equal(f.season.creator.inspectEvent(project, admin, opening.eventId).status, 'ended');
  assert.throws(() => f.season.operator.completeEvent(project, admin, opening.eventId), notAllowed);
  assert.equal(f.season.operator.completeEvent(project, jobs, opening.eventId).status, 'completed');
  assert.throws(() => f.season.operator.grantEventReward(project, jobs, opening.eventId, stranger.participantId), notAllowed);
  assert.deepEqual(f.season.operator.grantEventReward(project, jobs, opening.eventId, guest.participantId), { status: 'granted', revision: 3 });
  const backup = join(f.directory, 'archive.sqlite');
  await host.backup(backup);
  await assert.rejects(host.backup(backup), { code: 'EEXIST' });
  await f.restore();
  assert.deepEqual(f.season.operator.grantEventReward(project, jobs, opening.eventId, guest.participantId), { status: 'duplicate', revision: 3 });
  assert.equal(f.identity.host.saveProgress(project, guest.sessionToken, 3, { level: 9 }), 4);
  await f.restore(backup);
  const returned = f.returning(guest);
  assert.deepEqual(f.identity.players.readPlayer(project, returned.sessionToken), {
    revision: 3, progress: { level: 8 }, inventory: { banner: 2, crest: 1 },
  });
  assert.deepEqual(f.identity.host.grantCreatorInventory(project, admin, grant), { status: 'duplicate', revision: 1 });
  assert.deepEqual(f.season.operator.grantEventReward(project, jobs, opening.eventId, guest.participantId), { status: 'duplicate', revision: 3 });
  assert.deepEqual(f.season.matches.recordScore(match.scope, proposal.submissionId, 2), { status: 'duplicate', points: 6 });
  assert.deepEqual(f.season.players.leaderboard(project, returned.sessionToken, spring.seasonId), [
    { participantId: guest.participantId, score: 6, rank: 1 },
  ]);
  assert.equal(f.season.players.readEvent(project, returned.sessionToken, opening.eventId).status, 'completed');
  assert.equal(f.identity.host.inventoryGrant(project, returned.sessionToken, 'season-reward',
    `${opening.eventId}:${guest.participantId}`).revision, 3);
  f.identity.players.deleteGuest(project, returned.sessionToken, 'delete-guest');
  assert.throws(() => f.season.operator.grantEventReward(project, jobs, opening.eventId, guest.participantId), notAllowed);
  assert.throws(() => f.identity.host.grantCreatorInventory(project, admin, { ...grant, participantId: stranger.participantId }),
    { code: 'conflict' });
  assert.deepEqual(f.season.players.leaderboard(project, stranger.sessionToken, spring.seasonId), []);
  const afterDeletion = join(f.directory, 'deleted.sqlite');
  await f.identity.host.backup(afterDeletion);
  for (const path of [afterDeletion, `${f.storePath}.restore`]) {
    assert.equal((await readFile(path)).includes(guest.participantId), false, 'retained data must not contain the deleted ID');
  }
  await assert.rejects(f.restore(backup), { code: 'unsafe_restore' });
  await f.restore(afterDeletion);
  assert.throws(() => f.identity.host.grantCreatorInventory(project, admin, { ...grant, participantId: stranger.participantId }),
    { code: 'conflict' });
});

test('removing a player from a group keeps its leaderboard private after restart and rejects an older backup', async t => {
  const f = await fixture(t);
  const { projectId: project, admin, identity, season } = f;
  const guest = identity.players.createGuest(project);
  const groupId = 'sparrows';
  const seasonId = spring.seasonId;
  f.configure();
  season.creator.createGroup(project, admin, groupId);
  season.creator.setGroupMembership(project, admin, groupId, guest.participantId, true);
  assert.deepEqual(season.players.leaderboard(project, guest.sessionToken, seasonId, { groupId }), []);

  const before = join(f.directory, 'before-removal.sqlite');
  const after = join(f.directory, 'after-removal.sqlite');
  await identity.host.backup(before);
  season.creator.setGroupMembership(project, admin, groupId, guest.participantId, false);
  await identity.host.backup(after);
  season.creator.setGroupMembership(project, admin, groupId, guest.participantId, false);
  await f.restore();
  const assertRemoved = () => {
    assert.deepEqual(f.season.players.groups(project, guest.sessionToken), []);
    assert.throws(() => f.season.players.leaderboard(project, guest.sessionToken, seasonId, { groupId }), notAllowed);
  };
  assertRemoved();
  await assert.rejects(f.restore(before), { code: 'unsafe_restore' });
  await f.restore(after);
  assertRemoved();
});

test('withdrawing a membership missing from the restored view fences a same-fence grant archive', async t => {
  const f = await fixture(t);
  const { projectId: project, admin } = f;
  const guest = f.identity.players.createGuest(project);
  const groupId = 'sparrows';
  f.configure();
  f.season.creator.createGroup(project, admin, groupId);
  const before = join(f.directory, 'before-grant.sqlite');
  const withGrant = join(f.directory, 'with-grant.sqlite');
  const withdrawn = join(f.directory, 'withdrawn.sqlite');
  await f.identity.host.backup(before);
  f.season.creator.setGroupMembership(project, admin, groupId, guest.participantId, true);
  await f.identity.host.backup(withGrant);
  await f.restore(before);
  assert.deepEqual(f.season.players.groups(project, guest.sessionToken), []);
  f.season.creator.setGroupMembership(project, admin, groupId, guest.participantId, false);
  await f.identity.host.backup(withdrawn);
  f.season.creator.setGroupMembership(project, admin, groupId, guest.participantId, false);
  await assert.rejects(f.restore(withGrant), { code: 'unsafe_restore' });
  await f.restore(withdrawn);
  assert.throws(() => f.season.players.leaderboard(project, guest.sessionToken, spring.seasonId, { groupId }), notAllowed);
});

test('UTC cutoffs, rejected outcomes, Stop and rollover fence unrecorded scores and rewards', async t => {
  const f = await fixture(t);
  const { projectId: project, admin, jobs, season, identity } = f;
  const guest = identity.players.createGuest(project);
  const project2 = identity.host.createProject(projectData).projectId;
  assert.throws(() => season.creator.createSeason(project, jobs, spring), notAllowed);
  assert.throws(() => season.creator.createSeason(project2, admin, spring), notAllowed);
  assert.throws(() => season.creator.createSeason(project, admin, { ...spring, opensAtUtc: '2027-01-04T00:00:00+00:00' }), { code: 'malformed' });
  assert.throws(() => season.creator.createSeason(project, admin, { ...spring, opensAtUtc: '2026-02-30T00:00:00Z' }), { code: 'malformed' });
  f.configure();
  assert.throws(() => season.creator.createSeason(project, admin, { ...summer, opensAtUtc: at(19) }), { code: 'conflict' });
  assert.throws(() => season.creator.publishContent(project, admin, { ...v1, pointsPerUnit: 8 }), { code: 'conflict' });
  assert.throws(() => season.creator.scheduleEvent(project, admin, { ...opening, closesAtUtc: at(21) }), { code: 'malformed' });
  season.creator.activateEvent(project, admin, opening.eventId);
  f.time(2);
  const early = await season.matches.create(project, jobs, opening.eventId);
  const accepted = await f.propose(early, guest);
  await f.commit(early.scope, accepted.proposal.submissionId);
  season.matches.recordScore(early.scope, accepted.proposal.submissionId, 1);
  const rejected = await season.matches.create(project, jobs, opening.eventId);
  const declined = await f.propose(rejected, guest);
  await f.commit(rejected.scope, declined.proposal.submissionId, 'rejected');
  assert.throws(() => season.matches.recordScore(rejected.scope, declined.proposal.submissionId, 1), { code: 'rejected' });
  const late = await season.matches.create(project, jobs, opening.eventId);
  const { proposal } = await f.propose(late, guest);
  await f.commit(late.scope, proposal.submissionId);
  f.time(12);
  await assert.rejects(season.matches.join(late.scope, guest.sessionToken), { code: 'closed' });
  assert.throws(() => season.matches.recordScore(late.scope, proposal.submissionId, 1), { code: 'closed' });
  assert.deepEqual(season.players.leaderboard(project, guest.sessionToken, spring.seasonId), [
    { participantId: guest.participantId, score: 3, rank: 1 },
  ]);

  season.creator.createSeason(project, admin, summer);
  season.creator.publishContent(project, admin, v2);
  season.creator.promoteContent(project, admin, v2.version);
  season.creator.scheduleEvent(project, admin, summerEvent);
  season.creator.activateEvent(project, admin, summerEvent.eventId);
  f.time(20);
  const match = await season.matches.create(project, jobs, summerEvent.eventId);
  assert.deepEqual(match.content, v2);
  const summerAction = await f.propose(match, guest);
  await f.commit(match.scope, summerAction.proposal.submissionId);
  assert.deepEqual(season.matches.recordScore(match.scope, summerAction.proposal.submissionId, 1), { status: 'recorded', points: 5 });
  assert.deepEqual(season.players.readStats(project, guest.sessionToken, spring.seasonId), { score: 3, confirmedActions: 1 });
  assert.deepEqual(season.players.readStats(project, guest.sessionToken, summer.seasonId), { score: 5, confirmedActions: 1 });
  const stopped = await season.matches.create(project, jobs, summerEvent.eventId);
  const stoppedAction = await f.propose(stopped, guest);
  await f.commit(stopped.scope, stoppedAction.proposal.submissionId);
  const beforeStop = join(f.directory, 'before-stop.sqlite');
  await identity.host.backup(beforeStop);
  assert.equal(season.creator.stopEvent(project, admin, summerEvent.eventId).status, 'stopped');
  assert.throws(() => season.matches.recordScore(stopped.scope, stoppedAction.proposal.submissionId, 1), { code: 'closed' });
  await assert.rejects(season.matches.create(project, jobs, summerEvent.eventId), { code: 'closed' });
  assert.throws(() => season.creator.activateEvent(project, admin, summerEvent.eventId), { code: 'closed' });
  f.time(30);
  assert.throws(() => season.operator.completeEvent(project, jobs, summerEvent.eventId), { code: 'unavailable' });
  assert.throws(() => season.operator.grantEventReward(project, jobs, summerEvent.eventId, guest.participantId), { code: 'unavailable' });
  await assert.rejects(f.restore(beforeStop), { code: 'unsafe_restore' });
});

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { once } = require('node:events');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { act, action, advance, take, waitUntil, walkTo } = require('./round.cjs');

function school() {
  let now = 100_000;
  const game = vm.createContext({ Date: { now: () => now } });
  for (const file of ['plan.js', 'walk.js', 'chores.js', 'workshop.js',
    'art.js', 'lab.js', 'greenhouse.js', 'library.js', 'music.js', 'bell.js']) {
    const filename = path.resolve(__dirname, '../school', file);
    vm.runInContext(fs.readFileSync(filename, 'utf8'), game, { filename });
  }
  const { Bell, Campus } = game;
  const seat = name => Campus.seats.findIndex(pupil => pupil?.name === name);
  const chimes = Campus.stations.find(({ id }) => id === 'chimes');
  const open = (guestSeat = 1) => Bell.open({ side: 'class', seed: 13, seconds: 150, guestSeat });
  return { open, chimes, seat, setTime: value => { now = value; }, clock: () => now };
}

function firstBell(round) {
  waitUntil(round, 12);
  return take(round, 'ring', 'bell');
}

function reportChimes(round, chimes) {
  walkTo(round, 1450, 1100);
  advance(round, ({ emergency }) => emergency?.station === chimes.id, 35);
  act(round, 'go', { x: chimes.x, y: chimes.y });
  advance(round, view => action(view, 'report', chimes.id));
  return take(round, 'report', chimes.id);
}

const listen = round => act(round, 'speak', { kind: 'pass', target: 0 });
const point = (hearing, target) => ({ type: 'point', hearing, target });
const proposal = ({ id, revision }, target) => ({ hearing: id, revision, target, submissionId: 'proposal' });
const firstSix = [1, 2, 3, 5, 6, 7];

function assertPaused(round, before) {
  const { id } = before.meeting;
  for (const action of [point(id, 0), { type: 'go', x: 10, y: 10 },
    { type: 'ring', station: 'bell' }, { type: 'speak', hearing: id, kind: 'pass', target: 0 },
    { type: 'question', hearing: id, claim: 0 }, { type: 'continue', hearing: id, phase: before.phase }]) {
    assert.ok(round.act(action), `allowed ${action.type} during ${before.phase}`);
  }
  round.tick(500, { x: 1, y: 1 });
  assert.deepEqual(round.view(), before, `${before.phase} must hold discussion, clocks and school state`);
}

function assertBallotsPrivate(view) {
  assert.equal(view.meeting.outcome, null);
  assert.ok(!view.hearings.some(({ id }) => id === view.meeting.id));
  for (const key of ['points', 'baseline', 'submissionId', 'votes', 'counts', 'prankster']) {
    assert.ok(!Object.hasOwn(view.meeting, key), `open hearing disclosed ${key}`);
  }
  assert.ok(Object.isFrozen(view.meeting.lines));
  assert.ok(view.meeting.lines.every(Object.isFrozen));
}

test('the first hearing grants only Rue a one-shot ballot and holds the final ballot through sealing', () => {
  const { open, clock, setTime } = school();
  for (const otherSeat of [0, 2, 4, '1', false]) assert.throws(() => open(otherSeat), { name: 'RangeError' });
  const round = open();
  const other = open();
  assert.equal(round.guestSubmissionId(), null);
  const discussion = firstBell(round).meeting;
  assert.equal(round.tryGuestPoint(proposal(discussion, 0)), false);
  const gate = listen(round);
  const { meeting } = gate;
  const staleRematch = listenAfterBell(other);
  assert.equal(gate.phase, 'guest');
  assert.equal(meeting.chosen, false);
  assert.equal(meeting.id, discussion.id);
  assert.ok(Number.isSafeInteger(meeting.revision) && meeting.revision > discussion.revision);
  assert.equal(meeting.deadlineMs, clock() + 20_000);
  assertBallotsPrivate(gate);
  assertPaused(round, gate);
  assert.equal(round.lockedPoints(meeting.id), null);
  assert.equal(round.openFinalVote(meeting.id), false);

  for (const invalid of [null, proposal(discussion, 0), proposal(staleRematch, 0),
    proposal(meeting, 1), proposal(meeting, '0'), proposal(meeting, 8), proposal(meeting, 2.5),
    { ...proposal(meeting, 0), submissionId: '' }]) {
    assert.equal(round.tryGuestPoint(invalid), false);
    assert.deepEqual(round.view(), gate);
  }
  assert.equal(other.tryGuestPoint(proposal(staleRematch, null)), true, 'an early revocation can keep the bot ballot');
  setTime(meeting.deadlineMs - 1);
  const accepted = proposal(meeting, 0);
  assert.equal(round.tryGuestPoint(accepted), true);
  const sealing = round.view();
  assert.equal(sealing.phase, 'sealing');
  assert.equal(sealing.meeting.lines, meeting.lines);
  assertBallotsPrivate(sealing);
  assertPaused(round, sealing);
  assert.equal(round.lockedPoints(staleRematch.id), null);
  assert.equal(round.openFinalVote(staleRematch.id), false);
  assert.equal(round.guestSubmissionId(staleRematch.id), null);
  assert.equal(round.guestSubmissionId(meeting.id), accepted.submissionId);
  assert.equal(round.tryGuestPoint(accepted), false);
  assert.equal(round.tryGuestPoint({ ...proposal(sealing.meeting, null), submissionId: 'fallback' }), false);
  const points = round.lockedPoints(meeting.id);
  assert.ok(Object.isFrozen(points));
  assert.equal(points.length, 6);
  assert.equal(points[0], 0);
  assert.throws(() => { 'use strict'; points[0] = 7; }, TypeError);

  setTime(meeting.deadlineMs + 5000);
  assert.equal(round.openFinalVote(meeting.id), true);
  assert.equal(round.openFinalVote(meeting.id), false);
  assert.equal(round.lockedPoints(meeting.id), null);
  assert.equal(round.guestSubmissionId(meeting.id), accepted.submissionId);
  assertBallotsPrivate(round.view());
  const tally = act(round, point(meeting.id, 0)).meeting.outcome;
  assert.deepEqual(Array.from(points), firstSix.map(seat => tally.points[seat]));
});

function listenAfterBell(round) {
  firstBell(round);
  return listen(round).meeting;
}

test('deadline rejects a guest point, explicit fallback preserves the local vote, and later hearings stay native', () => {
  const { open, chimes, setTime } = school();
  const native = open(null);
  const nativeMeeting = listenAfterBell(native);
  assert.equal(native.view().phase, 'vote');
  const expected = act(native, point(nativeMeeting.id, 0)).meeting.outcome;
  const round = open();
  const meeting = listenAfterBell(round);
  const gate = round.view();
  setTime(meeting.deadlineMs);
  assertPaused(round, gate);
  assert.equal(round.tryGuestPoint(proposal(meeting, 2)), false);
  assert.equal(round.view().phase, 'guest');
  assert.equal(round.guestSubmissionId(meeting.id), null);
  const fallback = { ...proposal(meeting, null), submissionId: `local-${meeting.id}` };
  assert.equal(round.tryGuestPoint(fallback), true);
  assert.equal(round.guestSubmissionId(meeting.id), fallback.submissionId);
  assert.deepEqual(Array.from(round.lockedPoints(meeting.id)), firstSix.map(seat => expected.points[seat]));
  assert.equal(round.openFinalVote(meeting.id), true);
  assert.deepEqual(act(round, point(meeting.id, 0)).meeting.outcome, expected);
  assert.equal(act(round, 'continue').phase, 'return');
  assert.equal(act(round, 'continue').phase, 'roam');
  assert.equal(round.guestSubmissionId(meeting.id), null);

  waitUntil(round, 26);
  act(round, 'go', { x: chimes.x, y: chimes.y });
  advance(round, view => action(view, 'report', chimes.id), 8);
  const second = take(round, 'report', chimes.id).meeting;
  assert.notEqual(second.id, meeting.id);
  assert.equal(listen(round).phase, 'vote');
  assert.equal(round.tryGuestPoint(fallback), false);
  assert.equal(round.tryGuestPoint(proposal(second, 2)), false);
  assert.equal(round.lockedPoints(second.id), null);
  assert.equal(round.openFinalVote(second.id), false);
  assert.equal(act(round, point(second.id, 0)).phase, 'tally');
});

test('a Chimes guest replacement changes the native tally and its pending ID reconciles without reapplying', async t => {
  const { open, chimes, seat, clock } = school();
  const [jo, kit, rue] = ['Jo', 'Kit', 'Rue'].map(seat);
  const native = open(null);
  reportChimes(native, chimes);
  act(native, 'speak', { kind: 'accuse', target: kit });
  const baseline = act(native, 'point', { target: jo }).meeting.outcome;
  assert.equal(baseline.detention, jo);
  assert.equal(baseline.counts[jo], 4);
  const original = baseline.points[rue];
  const replacement = original === 0 ? jo : 0;

  const round = open();
  reportChimes(round, chimes);
  const gate = act(round, 'speak', { kind: 'accuse', target: kit });
  assert.equal(gate.phase, 'guest');
  const { meeting } = gate;
  const { createKit } = await import('../../../kit/server.mjs');
  const { browserTab } = await import('../../../kit/browser-fixture.mjs');
  const { createRoom, joinSeat } = await import('../../../kit/client.mjs');
  const integration = createKit({ clock });
  const server = http.createServer(async (req, res) => {
    if (!await integration.handle(req, res)) res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await integration.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  browserTab(t, `http://127.0.0.1:${server.address().port}/`);
  const room = await createRoom({ gameId: 'detention', rules: 'plurality-7-v1' });
  const lease = await room.offer({ seat: rue, controller: 'guest' });
  const guest = await joinSeat({ invite: lease.invite });
  const choices = ['skip', 'seat-2', 'seat-3', 'seat-4', 'seat-5', 'seat-6', 'seat-7'];
  const observations = Array.from(meeting.lines, line => line.text);
  const decision = room.decide({ lease, meetingId: String(meeting.id), revision: meeting.revision,
    choices, observations, ttlMs: meeting.deadlineMs - clock() });
  let view;
  for (let attempt = 0; attempt < 20; attempt++) {
    view = await guest.view();
    if (view.choices) break;
  }
  assert.deepEqual(view.choices, choices);
  assert.deepEqual(view.observations, observations);
  assert.equal(view.meetingId, String(meeting.id));
  assert.equal(view.revision, meeting.revision);
  assert.ok(!Object.hasOwn(view, 'points'));
  const { submissionId } = await guest.propose(view, replacement === 0 ? 'skip' : `seat-${replacement}`);
  const received = await decision;
  assert.equal(received.submissionId, submissionId);
  const effect = { hearing: Number(received.meetingId), revision: received.revision, submissionId,
    target: received.choiceId === 'skip' ? 0 : Number(received.choiceId.slice(5)) };
  assert.equal(round.tryGuestPoint(effect), true);
  assert.deepEqual(Array.from(round.lockedPoints(meeting.id)),
    firstSix.map(seat => seat === rue ? replacement : baseline.points[seat]));
  assert.ok(round.act(point(meeting.id, original)), 'cannot resolve before opening the final vote');

  const pending = await room.pending(lease);
  assert.equal(pending.submissionId, round.guestSubmissionId(meeting.id));
  await room.acknowledge(pending.submissionId, true);
  assert.equal((await guest.view()).status, 'accepted');
  assert.equal(round.tryGuestPoint(effect), false);
  assert.equal(round.tryGuestPoint(proposal({ ...meeting, revision: round.view().meeting.revision }, null)), false);
  assert.equal(round.openFinalVote(meeting.id), true);
  const { outcome } = act(round, point(meeting.id, original)).meeting;
  assert.equal(outcome.points[rue], replacement);
  assert.equal(outcome.points[4], original);
  assert.equal(outcome.detention, replacement === 0 ? null : jo);
  assert.equal(outcome.counts[replacement], 4);
  assert.equal(outcome.counts[original], 3);
});

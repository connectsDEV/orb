const assert = require('node:assert/strict');
const test = require('node:test');
const {
  Campus, act, action, advance, choose, open, prepare, project, still, take,
  waitForJob, waitUntil, walkTo,
} = require('./round.cjs');

const you = Campus.you;
const pupilIds = [...Campus.seats].flatMap((seat, id) => seat ? [id] : []);
const seat = (name) => Campus.seats.findIndex((pupil) => pupil?.name === name);
const [jo, bo, dev, kit, rue, paz] = ['Jo', 'Bo', 'Dev', 'Kit', 'Rue', 'Paz'].map(seat);
const palette = Campus.stations.find(({ id }) => id === 'palette');
const chimes = Campus.stations.find(({ id }) => id === 'chimes');
const point = (hearing, target) => ({ type: 'point', hearing, target });
const proceed = (hearing, phase) => ({ type: 'continue', hearing, phase });
const listen = (round) => act(round, 'speak', { kind: 'pass', target: 0 });

function expectParticipation(meeting, bots, human) {
  const participation = meeting.participation;
  assert.deepEqual({ ...participation }, Object.fromEntries(
    pupilIds.map((id) => [id, id === you ? human : bots]),
  ));
  assert.ok(Object.isFrozen(participation));
}

function expectSecret(view) {
  assert.equal(view.meeting.outcome, null);
  assert.equal(view.result, null);
  for (const key of ['votes', 'points', 'counts', 'events', 'prankster']) {
    assert.ok(!Object.hasOwn(view, key), `pupil view exposed ${key}`);
    assert.ok(!Object.hasOwn(view.meeting, key), `open hearing exposed ${key}`);
  }
  assert.ok(!view.hearings.some(({ id }) => id === view.meeting.id), 'open hearing entered the sealed record');
}

function expectTally(tally, target, { counts, detention, leaders, reason }) {
  assert.equal(tally.phase, 'tally');
  assert.equal(tally.result, null, 'the verdict has not revealed roles yet');
  expectParticipation(tally.meeting, true, true);
  const { outcome } = tally.meeting;
  assert.equal(outcome.points[you], target);
  assert.deepEqual(Object.keys(outcome.points).map(Number), pupilIds);
  const counted = Array(Campus.seats.length).fill(0);
  for (const id of pupilIds) {
    const vote = outcome.points[id];
    assert.ok(vote === 0 || (vote !== id && pupilIds.includes(vote)), `invalid sealed ballot from seat ${id}`);
    counted[vote]++;
  }
  assert.deepEqual(counted, counts, 'the seven revealed ballots must support this result');
  assert.deepEqual([...outcome.counts], counts);
  assert.deepEqual([...outcome.leaders], leaders);
  assert.equal(outcome.highest, counts[leaders[0]]);
  assert.equal(outcome.detention, detention);
  assert.match(outcome.reason, reason);
  assert.equal(tally.hearings.at(-1), tally.meeting);
  assert.ok(Object.isFrozen(outcome) && Object.isFrozen(outcome.points) && Object.isFrozen(outcome.counts));
}

function reject(round, ...inputs) {
  const before = round.view();
  for (const input of inputs) {
    assert.ok(round.act(input), `accepted ${JSON.stringify(input)}`);
    assert.deepEqual(round.view(), before, `rejected action changed the pupil view: ${JSON.stringify(input)}`);
  }
}

function reportChimes(round) {
  walkTo(round, 1450, 1100);
  advance(round, ({ emergency }) => emergency?.station === chimes.id, 35);
  act(round, 'go', { x: chimes.x, y: chimes.y });
  advance(round, (view) => action(view, 'report', chimes.id));
  const discussion = take(round, 'report', chimes.id);
  assert.equal(discussion.meeting.caller, you);
  assert.match(discussion.meeting.reason, /Practice dial.*Chimes/);
  assert.ok(discussion.meeting.lines.some(({ target, text }) => target === jo && /I saw Jo turn the practice dial/.test(text)));
  return discussion;
}

function returnToWork(round, tally) {
  const { id, outcome } = tally.meeting;
  const returning = act(round, proceed(id, 'tally'));
  assert.equal(returning.phase, 'return');
  assert.equal(returning.result, null);
  assert.equal(returning.meeting.outcome, outcome);
  reject(round, proceed(id, 'tally'), point(id, 0));
  const resumed = act(round, proceed(id, 'return'));
  assert.equal(resumed.phase, 'roam');
  assert.equal(resumed.meeting, null);
  assert.equal(resumed.result, null);
  assert.equal(resumed.hearings.at(-1).outcome, outcome);
  assert.equal(resumed.elapsed, tally.elapsed);
  assert.equal(resumed.message, outcome.reason);
  return resumed;
}

for (const { label, target, counts, detention, leaders, reason } of [
  {
    label: 'a clean verdict', target: jo, counts: [3, 0, 0, 0, 0, 4, 0, 0],
    detention: jo, leaders: [jo], reason: /^Jo led with 4 .*detention\.$/,
  },
  {
    label: 'a leading Skip', target: 0, counts: [4, 0, 0, 0, 0, 3, 0, 0],
    detention: null, leaders: [0], reason: /^Skip led with 4.*Nobody goes to detention\.$/,
  },
  {
    label: 'a tie including Skip', target: bo, counts: [3, 0, 1, 0, 0, 3, 0, 0],
    detention: null, leaders: [0, jo], reason: /^Tie at 3: Skip \/ Jo.*Nobody goes to detention\.$/,
  },
]) {
  test(`one Chimes hearing can yield ${label} depending on the sealed human ballot`, () => {
    const round = open(13, 'class', 150);
    reportChimes(round);
    act(round, 'speak', { kind: 'accuse', target: kit });
    const tally = act(round, 'point', { target });
    expectTally(tally, target, { counts, detention, leaders, reason });
    if (detention === null) {
      returnToWork(round, tally);
    } else {
      const end = act(round, 'continue');
      assert.equal(end.phase, 'end');
      assert.equal(end.result.winner, 'class');
      assert.equal(end.result.won, true);
      assert.equal(end.result.prankster, jo);
      assert.equal(end.result.detention, jo);
      assert.deepEqual(end.result.points, tally.meeting.outcome.points);
    }
  });
}

test('a later Chimes hearing can tie two pupils without detaining either', () => {
  const round = open(13, 'class', 150);
  waitUntil(round, 12);
  take(round, 'ring', 'bell');
  listen(round);
  const first = act(round, 'point', { target: 0 });
  returnToWork(round, first);

  waitUntil(round, 26);
  act(round, 'go', { x: chimes.x, y: chimes.y });
  advance(round, (view) => action(view, 'report', chimes.id), 8);
  const { meeting } = take(round, 'report', chimes.id);
  assert.equal(meeting.caller, you);
  assert.match(meeting.reason, /Practice dial.*Chimes/);
  const claim = meeting.claims.find((index) => {
    const { seat: source, target, text } = meeting.lines[index];
    return source === paz && target === you && /I saw the raccoon near Chimes.*before I found the mess/.test(text);
  });
  assert.notEqual(claim, undefined);
  act(round, { type: 'question', hearing: meeting.id, claim });
  const ballot = act(round, 'speak', { kind: 'accuse', target: rue });
  expectSecret(ballot);
  expectParticipation(ballot.meeting, true, false);

  const tally = act(round, 'point', { target: 0 });
  expectTally(tally, 0, {
    counts: [1, 0, 0, 0, 3, 3, 0, 0],
    detention: null, leaders: [you, jo], reason: /^Tie at 3: You \/ Jo.*Nobody goes to detention\.$/,
  });
  assert.equal(tally.hearings[0], first.meeting);
  const resumed = returnToWork(round, tally);
  round.tick(0.025, still);
  assert.equal(round.view().phase, 'roam');
  assert.ok(round.view().elapsed > resumed.elapsed);
});

test('identically seeded rounds keep unconfirmed ballots secret and reject each other’s actions', () => {
  const first = open(13, 'class', 150);
  const other = open(13, 'class', 150);
  const discussion = reportChimes(first);
  const twin = reportChimes(other);
  assert.deepEqual(discussion.meeting.lines, twin.meeting.lines, 'same deal, caller and discussion');
  assert.equal(discussion.meeting.time, twin.meeting.time);
  const id = discussion.meeting.id;
  const otherId = twin.meeting.id;
  assert.notEqual(id, otherId);
  expectParticipation(discussion.meeting, false, false);
  expectSecret(discussion);
  reject(first, point(id, jo), { type: 'speak', hearing: otherId, kind: 'pass', target: 0 });

  const ballot = listen(first);
  const otherBallot = listen(other);
  assert.equal(ballot.phase, 'vote');
  assert.deepEqual(ballot.meeting.lines.slice(0, -1), discussion.meeting.lines);
  assert.deepEqual(ballot.clues, discussion.clues);
  expectParticipation(ballot.meeting, true, false);
  expectSecret(ballot);
  expectSecret(otherBallot);
  const lock = point(id, jo);
  reject(first, point(otherId, jo), point(id, you), point(id, -1), point(id, '0'),
    point(id, undefined), { type: 'point', target: 0 }, proceed(id, 'tally'),
    { type: 'speak', hearing: id, kind: 'pass', target: 0 });
  first.tick(10, still);
  expectSecret(first.view());
  expectParticipation(first.view().meeting, true, false);
  assert.equal(first.view().elapsed, ballot.elapsed);
  const sealed = act(first, lock);
  reject(first, lock, point(id, 0), proceed(id, 'return'));
  reject(other, lock, proceed(id, 'tally'));
  expectSecret(other.view());
  const otherSealed = act(other, point(otherId, bo));
  for (const bot of pupilIds.filter((id) => id !== you)) {
    assert.equal(otherSealed.meeting.outcome.points[bot], sealed.meeting.outcome.points[bot], 'human target changed a bot’s sealed vote');
  }
  assert.equal(otherSealed.meeting.outcome.points[you], bo);
  assert.equal(sealed.meeting.outcome.points[you], jo);
});

function ink(round) {
  prepare(round, palette.id);
  choose(round, 'prank');
  return waitForJob(round).effects.find(({ station }) => station === palette.id);
}

test('repair and a new incident lead to a fresh ballot without losing the previous tally', () => {
  const round = open(16, 'prank', 120);
  walkTo(round, palette.x, palette.y);
  const warning = ink(round);
  const active = waitUntil(round, warning.until);
  assert.equal(active.emergency?.station, palette.id);
  const first = take(round, 'report', palette.id).meeting.id;
  listen(round);
  const firstLock = point(first, 0);
  const firstTally = act(round, firstLock);
  expectTally(firstTally, 0, {
    counts: [7, 0, 0, 0, 0, 0, 0, 0], detention: null, leaders: [0], reason: /Skip led with 7/,
  });
  const resumed = returnToWork(round, firstTally);
  reject(round, firstLock, proceed(first, 'return'));

  take(round, 'counter', palette.id);
  assert.equal(project(waitForJob(round), palette.id).ready, true);
  waitUntil(round, resumed.elapsed + resumed.cooldown + 0.05);
  const tell = ink(round);
  waitUntil(round, tell.until);
  const next = advance(round, ({ phase }) => phase === 'meeting', 10);
  const second = next.meeting.id;
  assert.notEqual(second, first);
  assert.notEqual(next.meeting.caller, you);
  assert.match(next.meeting.reason, /Ink stripe.*Palette/);
  expectParticipation(next.meeting, false, false);
  expectSecret(next);
  assert.equal(next.hearings[0], firstTally.meeting);

  const fresh = act(round, 'speak', { kind: 'accuse', target: dev });
  expectSecret(fresh);
  expectParticipation(fresh.meeting, true, false);
  assert.equal(fresh.hearings[0], firstTally.meeting);
  reject(round, firstLock, point(first, dev), proceed(first, 'tally'), proceed(first, 'return'));
  const secondLock = point(second, dev);
  const secondTally = act(round, secondLock);
  expectTally(secondTally, dev, {
    counts: [2, 0, 0, 0, 4, 0, 1, 0], detention: you, leaders: [you], reason: /You led with 4.*detention/,
  });
  assert.equal(secondTally.hearings[0], firstTally.meeting);
  reject(round, firstLock, secondLock, proceed(first, 'tally'));
  const end = act(round, proceed(second, 'tally'));
  assert.equal(end.phase, 'end');
  assert.equal(end.result.prankster, you);
  assert.equal(end.result.detention, you);
  assert.deepEqual(end.hearings, secondTally.hearings);
  reject(round, secondLock, proceed(second, 'tally'));
});

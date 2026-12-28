const assert = require('node:assert/strict');
const test = require('node:test');
const {
  Campus, act, action, advance, choose, open, prepare, project, pupil, still,
  waitForJob, waitUntil, walkTo,
} = require('./round.cjs');

const palette = Campus.stations.find(({ id }) => id === 'palette');
const bell = Campus.stations.find(({ kind }) => kind === 'bell');
const dev = Campus.seats.findIndex((seat) => seat?.name === 'Dev');
const effect = (view) => view.effects.find(({ station }) => station === palette.id);
const position = (view) => view.actors.map(({ id, x, y }) => [id, x, y]);
const rejected = (round, input) => assert.ok(round.act(input), `accepted ${input.type}`);
const listen = (round) => act(round, 'speak', { kind: 'pass', target: 0 });

function paused(round, before) {
  round.tick(5, { x: 1, y: 1 });
  const after = round.view();
  assert.deepEqual(position(after), position(before));
  assert.equal(after.phase, before.phase);
  assert.equal(after.elapsed, before.elapsed);
  assert.equal(after.remaining, before.remaining);
  assert.equal(after.cooldown, before.cooldown);
  assert.equal(after.sabotageWait, before.sabotageWait);
  assert.deepEqual(after.stations, before.stations);
  assert.deepEqual(after.emergency, before.emergency);
  assert.equal(after.meeting, before.meeting);
}

function setPrank(round) {
  prepare(round, palette.id);
  choose(round, 'prank');
  const warning = effect(waitForJob(round));
  assert.equal(warning.stage, 'tell');
  return warning;
}

function inArtRoom(seed = 16) {
  const round = open(seed, 'prank', 120);
  walkTo(round, palette.x, palette.y);
  return round;
}

test('two genuine reports in one round freeze play, seal fresh ballots and retain work and sightings', () => {
  const round = inArtRoom();
  const firstTell = setPrank(round);
  const before = waitUntil(round, firstTell.until);
  const damage = effect(before);
  const report = action(before, 'report', palette.id);
  assert.equal(damage.stage, 'active');
  assert.equal(damage.until, null);
  assert.equal(before.emergency?.station, palette.id);
  const discuss = act(round, report);
  const first = discuss.meeting.id;
  const continueFirst = { type: 'continue', hearing: first, phase: 'tally' };
  const resumeFirst = { type: 'continue', hearing: first, phase: 'return' };
  const pointFirst = { type: 'point', hearing: first, target: 0 };
  assert.equal(discuss.phase, 'meeting');
  assert.equal(discuss.meeting.caller, Campus.you);
  assert.equal(discuss.meeting.reason, `${damage.label} at ${palette.label}.`);
  assert.equal(discuss.meeting.room, palette.room);
  assert.equal(discuss.meeting.time, before.elapsed);
  assert.equal(discuss.hearings.length, 0);
  assert.equal(discuss.meeting.outcome, null);
  rejected(round, report);
  rejected(round, continueFirst);
  paused(round, discuss);

  const ballot = listen(round);
  assert.equal(ballot.phase, 'vote');
  assert.equal(ballot.meeting.outcome, null);
  rejected(round, { type: 'point', hearing: first });
  rejected(round, { type: 'point', target: 0 });
  rejected(round, { type: 'point', hearing: first, target: '0' });
  rejected(round, { type: 'point', hearing: first, target: Campus.you });
  paused(round, ballot);

  const tally = act(round, pointFirst);
  assert.equal(tally.phase, 'tally');
  assert.equal(tally.result, null);
  const [firstRecord] = tally.hearings;
  assert.equal(firstRecord, tally.meeting);
  assert.equal(firstRecord.outcome.detention, null);
  assert.deepEqual([...firstRecord.outcome.leaders], [0]);
  assert.equal(firstRecord.outcome.counts.reduce((sum, count) => sum + count, 0), 7);
  assert.match(firstRecord.outcome.reason, /Skip led.*Nobody goes to detention/);
  assert.equal(firstRecord.points, undefined);
  assert.ok(Object.isFrozen(firstRecord.outcome.counts));
  rejected(round, pointFirst);
  rejected(round, resumeFirst);
  rejected(round, { type: 'continue', hearing: first });
  paused(round, tally);

  const returning = act(round, continueFirst);
  assert.equal(returning.phase, 'return');
  assert.ok(Math.abs(returning.cooldown - 20) < 1e-8);
  rejected(round, continueFirst);
  paused(round, returning);
  const resumed = act(round, resumeFirst);
  assert.equal(resumed.phase, 'roam');
  assert.equal(resumed.meeting, null);
  assert.equal(resumed.hearings, tally.hearings);
  assert.equal(resumed.message, firstRecord.outcome.reason);
  assert.equal(resumed.elapsed, before.elapsed);
  assert.equal(resumed.remaining, before.remaining);
  assert.equal(resumed.sabotageWait, before.sabotageWait);
  assert.equal(resumed.ready, before.ready);
  assert.deepEqual(position(resumed), position(discuss));
  assert.equal(effect(resumed).id, damage.id);
  assert.equal(effect(resumed).until, damage.until);
  assert.deepEqual(resumed.emergency, before.emergency);
  rejected(round, report);
  rejected(round, resumeFirst);

  act(round, action(resumed, 'counter', palette.id));
  const repaired = waitForJob(round);
  assert.equal(project(repaired, palette.id).ready, true);
  assert.equal(effect(repaired), undefined);
  assert.equal(repaired.emergency, null);
  waitUntil(round, resumed.elapsed + resumed.cooldown + 0.05);
  rejected(round, report);
  const warning = setPrank(round);
  const damagedAgain = waitUntil(round, warning.until);
  assert.equal(damagedAgain.emergency?.station, palette.id);
  const secondReport = action(damagedAgain, 'report', palette.id);
  assert.notEqual(secondReport.incident, report.incident);
  rejected(round, report);

  const next = advance(round, ({ phase }) => phase === 'meeting', 10);
  const second = next.meeting.id;
  assert.notEqual(second, first);
  assert.notEqual(next.meeting.caller, discuss.meeting.caller);
  assert.equal(next.meeting.reason, discuss.meeting.reason);
  assert.ok(next.meeting.time > discuss.meeting.time);
  assert.equal(next.hearings[0], firstRecord);
  assert.ok(resumed.clues.every((clue) => next.clues.includes(clue)));
  assert.ok(next.meeting.lines.some(({ text, target }) => target === Campus.you && /I saw the raccoon/.test(text)));
  rejected(round, { type: 'speak', hearing: first, kind: 'pass', target: 0 });
  const fresh = act(round, 'speak', { kind: 'accuse', target: dev });
  assert.equal(fresh.meeting.outcome, null);
  rejected(round, pointFirst);
  const decisive = act(round, 'point', { target: dev });
  assert.equal(decisive.phase, 'tally');
  assert.equal(decisive.result, null);
  assert.equal(decisive.meeting.outcome.detention, Campus.you);
  assert.equal(decisive.hearings[0], firstRecord);
  assert.equal(decisive.hearings[1], decisive.meeting);
  rejected(round, continueFirst);
  paused(round, decisive);
  const ended = act(round, 'continue');
  assert.equal(ended.phase, 'end');
  assert.equal(ended.result.detention, Campus.you);
  assert.equal(ended.result.points[Campus.you], dev);
  assert.equal(ended.hearings, decisive.hearings);
  rejected(round, secondReport);
  rejected(round, { type: 'point', hearing: second, target: dev });
});

test('either a bell or a bot report can win the same call boundary, but never both', () => {
  const ringFirst = open(7, 'class', 120);
  const reportFirst = open(7, 'class', 120);
  let previous;
  while (reportFirst.view().phase === 'roam' && reportFirst.view().elapsed < 65) {
    previous = reportFirst.view();
    reportFirst.tick(0.025, still);
    if (reportFirst.view().phase === 'roam') ringFirst.tick(0.025, still);
  }
  const report = reportFirst.view();
  const ring = action(ringFirst.view(), 'ring', bell.id);
  assert.ok(ring, 'the hall bell must also be legal at this boundary');
  assert.equal(ringFirst.view().elapsed, previous.elapsed);
  assert.equal(report.phase, 'meeting');
  assert.notEqual(report.meeting.caller, Campus.you);
  assert.equal(report.meeting.room, palette.room);
  rejected(reportFirst, ring);
  paused(reportFirst, report);

  const called = act(ringFirst, ring);
  assert.equal(called.phase, 'meeting');
  assert.equal(called.meeting.caller, Campus.you);
  assert.equal(called.meeting.room, bell.room);
  assert.match(called.meeting.reason, /rang the meeting bell/);
  paused(ringFirst, called);
  listen(ringFirst);
  const tally = act(ringFirst, 'point', { target: 0 });
  assert.equal(tally.hearings.length, 1);
  assert.equal(tally.hearings[0].id, called.meeting.id);
});

test('a resumed round can reach its deadline without another meeting', () => {
  const round = open(7, 'class', 12.5);
  const before = waitUntil(round, 12);
  const called = act(round, action(before, 'ring', bell.id));
  paused(round, called);
  listen(round);
  const tally = act(round, 'point', { target: 0 });
  assert.equal(tally.meeting.outcome.detention, null);
  act(round, 'continue');
  const resumed = act(round, 'continue');
  assert.equal(resumed.remaining, before.remaining);
  round.tick(resumed.remaining, still);
  const ended = round.view();
  assert.equal(ended.phase, 'end');
  assert.match(ended.result.reason, /deadline/);
  assert.equal(ended.hearings, tally.hearings);
});

test('preventing or repairing local damage leaves no report to call', () => {
  const prevented = inArtRoom();
  const warning = setPrank(prevented);
  const pending = prevented.view();
  assert.equal(action(pending, 'report', palette.id), undefined);
  act(prevented, action(pending, 'counter', palette.id));
  waitForJob(prevented);
  const safe = waitUntil(prevented, warning.until);
  assert.equal(project(safe, palette.id).damaged, false);
  assert.equal(safe.emergency, null);
  rejected(prevented, { type: 'report', station: palette.id, incident: warning.id });
  assert.equal(prevented.view().meeting, null);

  const repaired = inArtRoom(6);
  const warningAgain = setPrank(repaired);
  const damaged = waitUntil(repaired, warningAgain.until);
  const report = action(damaged, 'report', palette.id);
  assert.equal(effect(damaged).stage, 'active');
  assert.ok(report);
  act(repaired, action(damaged, 'counter', palette.id));
  const restored = waitForJob(repaired);
  assert.equal(project(restored, palette.id).ready, true);
  assert.equal(restored.emergency, null);
  assert.equal(action(restored, 'report', palette.id), undefined);
  rejected(repaired, report);
  assert.equal(repaired.view().meeting, null);
});

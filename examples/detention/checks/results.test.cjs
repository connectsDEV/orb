const assert = require('node:assert/strict');
const test = require('node:test');
const {
  Campus, act, action, advance, choose, open, prepare, project, startWork, still, take,
  waitForJob, waitUntil, walkTo,
} = require('./round.cjs');

const you = Campus.you;
const seat = (name) => Campus.seats.findIndex((pupil) => pupil?.name === name);
const [jo, kit, dev, paz] = ['Jo', 'Kit', 'Dev', 'Paz'].map(seat);
const listen = (round) => act(round, 'speak', { kind: 'pass', target: 0 });
const point = (round, target) => act(round, 'point', { target });

function resume(round, phase = 'roam') {
  const returning = act(round, 'continue');
  assert.equal(returning.phase, 'return');
  assert.equal(returning.result, null);
  const resumed = act(round, 'continue');
  assert.equal(resumed.phase, phase);
  assert.equal(resumed.result, null);
  return resumed;
}

function outcomeFor(result, target) {
  const alternative = result.alternatives.find((entry) => entry.target === target);
  assert.ok(alternative, `point ${target} should be available in the comparison`);
  return { ...alternative };
}

function compareSealedChoices(actual, alternative, target) {
  assert.notEqual(actual.points[you], target);
  assert.deepEqual({ ...alternative.points }, { ...actual.points, [you]: target },
    'replaying a legal point should change only the human ballot');
}

function reportChimes() {
  const round = open(13, 'class', 150);
  const chimes = Campus.stations.find(({ id }) => id === 'chimes');
  waitUntil(round, 26);
  act(round, 'go', { x: chimes.x, y: chimes.y });
  advance(round, (view) => action(view, 'report', chimes.id), 6);
  take(round, 'report', chimes.id);
  return round;
}

function chimesBallot() {
  const round = reportChimes();
  act(round, 'speak', { kind: 'accuse', target: kit });
  return round;
}

function proximityBallot() {
  const round = reportChimes();
  const { meeting } = round.view();
  const claim = meeting.claims.find((index) => {
    const { seat: speaker, target, text } = meeting.lines[index];
    return speaker === paz && target === you && /I saw the raccoon near Chimes.*before I found the mess/.test(text);
  });
  assert.notEqual(claim, undefined);
  act(round, { type: 'question', hearing: meeting.id, claim });
  listen(round);
  return round;
}

test('a correct lead reveals the culprit only after the sealed tally and does not create a personal sighting', () => {
  const round = chimesBallot();
  const ballot = round.view();
  assert.equal(ballot.phase, 'vote');
  assert.equal(ballot.result, null);
  assert.equal(ballot.meeting.outcome, null);
  assert.ok(ballot.meeting.lines.some(({ target, section, text }) =>
    target === jo && section === 'reported' && /I saw Jo turn the practice dial/.test(text)));
  assert.ok(!ballot.clues.some(({ section, text }) =>
    section === 'firsthand' && /^You saw Jo turn the practice dial/.test(text)));

  const tally = point(round, jo);
  assert.equal(tally.phase, 'tally');
  assert.equal(tally.result, null, 'the public tally is not the round reveal');
  assert.equal(tally.meeting.outcome.points[you], jo);
  assert.equal(tally.meeting.outcome.detention, jo);
  assert.equal(tally.meeting.outcome.counts[jo], 4);

  const ended = act(round, 'continue');
  assert.equal(ended.phase, 'end');
  const { result } = ended;
  assert.equal(result.winner, 'class');
  assert.equal(result.won, true);
  assert.equal(result.prankster, jo);
  assert.equal(result.detention, jo);
  assert.match(result.reason, /Jo was sent to detention and was the prankster/);
  assert.deepEqual(result.points, tally.meeting.outcome.points);
  assert.deepEqual(ended.clues, ballot.clues, 'a correct vote gives no new personal evidence');
  assert.ok(result.events.some(({ text }) => text === 'Jo messed up Chimes.'));

  const replay = chimesBallot();
  const skipped = point(replay, 0);
  compareSealedChoices(result, skipped.meeting.outcome, 0);
  assert.deepEqual([...skipped.meeting.outcome.leaders], [0]);
  assert.equal(skipped.meeting.outcome.detention, null);
  assert.deepEqual(outcomeFor(result, 0), { target: 0, detention: null, won: false });
  resume(replay);
});

test('a wrong lead shows who really did it, which legal point changes nothing and which sends the class back to work', () => {
  const round = proximityBallot();
  const { meeting: tally } = point(round, jo);
  const ended = act(round, 'continue');
  assert.equal(ended.phase, 'end');
  const { result, hearings } = ended;
  assert.equal(result.winner, 'prank');
  assert.equal(result.won, false);
  assert.equal(result.detention, you);
  assert.equal(result.prankster, jo);
  assert.match(result.reason, /You were sent to detention, but weren’t the prankster/);
  assert.ok(result.events.some(({ text }) => text === 'Jo messed up Chimes.'));
  assert.deepEqual(result.points, tally.outcome.points);
  assert.deepEqual([...hearings], [tally]);
  assert.equal(tally.outcome.points[you], jo);

  const unchanged = proximityBallot();
  const { meeting: other } = point(unchanged, dev);
  compareSealedChoices(result, other.outcome, dev);
  assert.equal(other.outcome.detention, you);
  assert.equal(act(unchanged, 'continue').result.winner, 'prank');
  assert.deepEqual(outcomeFor(result, dev), { target: dev, detention: you, won: false });

  const different = proximityBallot();
  const { meeting: tied } = point(different, 0);
  compareSealedChoices(result, tied.outcome, 0);
  assert.deepEqual([...tied.outcome.leaders], [0, you]);
  assert.equal(tied.outcome.detention, null);
  assert.deepEqual(outcomeFor(result, 0), { target: 0, detention: null, won: false });
  resume(different);

  const legalTargets = Array.from(Campus.seats.keys()).filter((id) => id !== you);
  assert.deepEqual(Array.from(result.alternatives, ({ target }) => target).sort((a, b) => a - b), legalTargets);
});

test('a resumed hearing stays in history without becoming a vote-driven deadline ending', () => {
  const round = open(7, 'class', 12.5);
  waitUntil(round, 12);
  take(round, 'ring', 'bell');
  listen(round);
  const { meeting: tally } = point(round, 0);
  assert.equal(tally.outcome.points[you], 0);
  assert.equal(tally.outcome.detention, null);
  const resumed = resume(round);
  round.tick(resumed.remaining, still);

  const ended = round.view();
  assert.equal(ended.phase, 'end');
  assert.equal(ended.remaining, 0);
  assert.equal(ended.result.winner, 'prank');
  assert.equal(ended.result.won, false);
  assert.equal(ended.result.prankster, dev);
  assert.match(ended.result.reason, /Open House deadline/);
  assert.equal(ended.result.detention, null);
  assert.equal(ended.result.points, null, 'earlier Skip is not a vote for the ending');
  assert.deepEqual([...ended.result.alternatives], []);
  assert.deepEqual([...ended.hearings], [tally]);
});

test('a committed sign-off cannot beat the ordinary deadline through a reported emergency', () => {
  const round = open(8, 'prank', 22);
  walkTo(round, 164, 292);
  const { job } = prepare(round, 'palette');
  act(round, 'cancel', { job: job.id });
  walkTo(round, 273, 1027);
  prepare(round, 'shelf');
  choose(round, 'prank');
  waitForJob(round);
  walkTo(round, 164, 292);
  startWork(round, 'palette');
  const rolling = choose(round, 'help');
  const called = advance(round, ({ phase }) => phase === 'meeting');
  assert.notEqual(called.meeting.caller, you);
  assert.equal(called.emergency?.station, 'shelf');
  assert.ok(called.elapsed < rolling.job.until);
  listen(round);
  const { meeting: tally } = point(round, 0);
  assert.equal(tally.outcome.detention, null);

  const resumed = resume(round, 'job');
  assert.deepEqual(resumed.emergency, called.emergency);
  assert.equal(resumed.remaining, called.remaining);
  assert.equal(resumed.job.id, rolling.job.id);
  const queued = waitForJob(round);
  assert.ok(queued.elapsed >= rolling.job.until && queued.remaining > 0);
  assert.equal(project(queued, 'palette').ready, false);
  const ended = advance(round, ({ phase }) => phase === 'end', queued.remaining + 0.025);
  assert.equal(ended.remaining, 0);
  assert.deepEqual(ended.emergency, called.emergency);
  assert.equal(project(ended, 'palette').ready, false);
  assert.equal(ended.result.winner, 'prank');
  assert.match(ended.result.reason, /Open House deadline/);
  assert.equal(ended.result.points, null);
  assert.deepEqual([...ended.result.alternatives], []);
  assert.deepEqual([...ended.hearings], [tally]);
});

test('readying all five projects needs no ballot in an untimed round', () => {
  const round = open(15, 'class', 0);
  assert.equal(round.view().remaining, null);
  assert.equal(round.view().result, null);
  const { phase, ready, remaining, result, hearings } = advance(round, ({ phase }) => phase === 'end', 60);
  assert.equal(phase, 'end');
  assert.equal(ready, 5);
  assert.equal(remaining, null);
  assert.equal(result.winner, 'class');
  assert.equal(result.won, true);
  assert.match(result.reason, /All five stations are ready/);
  assert.ok(Campus.seats[result.prankster]);
  assert.equal(result.detention, null);
  assert.equal(result.points, null);
  assert.deepEqual([...result.alternatives], []);
  assert.deepEqual([...hearings], []);
  assert.ok(!result.events.some(({ text }) => /pointed to /.test(text)));
});

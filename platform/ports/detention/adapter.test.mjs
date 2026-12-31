import assert from 'node:assert/strict';
import test from 'node:test';
import { openDetention } from './adapter.mjs';

const pupils = [1, 2, 3, 4, 5, 6, 7];
const deal = { side: 'surprise', seconds: 0, seed: 4 };
const binding = (pupil, generation = 1, epoch = 1, expiresAtMs = 200) =>
  ({ memberId: `pupil-${pupil}`, generation, epoch, expiresAtMs });
const authority = ({ memberId, generation, epoch }) => ({ memberId, generation, epoch });
const ticket = (lease, sequence = 0) => ({ ...authority(lease), sequence });

// The tests drive the adapter boundary, not a reproduction of Bell, Workshop, or the room protocol.
function seam(overrides = {}) {
  let now = 100;
  const handoffs = [], actions = [];
  const room = openDetention({
    ...deal,
    clock: () => now,
    openRound: () => ({
      control: (...change) => handoffs.push(change),
      act(pupil, action) {
        actions.push([pupil, action]);
        return '';
      },
      view: pupil => ({ notebook: [`private-${pupil}`] }),
      tick() {},
      progress() {},
      ...overrides,
    }),
  });
  return { room, handoffs, actions, advance: ms => { now += ms; } };
}

test('two pupils leave five fallback seats; all seven can submit distinct native controls in one step', () => {
  const { room, handoffs, actions } = seam();
  const commands = [
    { type: 'go', x: 887, y: 636, floor: true },
    { type: 'move', x: -1, y: 0 },
    { type: 'work', station: 'flask' },
    { type: 'point', hearing: 3, target: 1 },
    { type: 'speak', hearing: 3, kind: 'pass', target: 0 },
    { type: 'sabotage', system: 'lights', token: '1:6:1' },
    { type: 'press', job: '1:7:3', control: 'chime-square' },
  ];
  for (const pupil of [2, 4]) assert.equal(room.bind(1, pupil, binding(pupil)), true);
  assert.deepEqual(handoffs, [[2, true], [4, true]]);
  assert.equal(room.bind(1, 1, binding(2)), false);
  assert.equal(room.submit(1, 1, ticket(binding(2)), commands[0]), false);
  assert.equal(room.observe(1, 4, authority(binding(2))), null);
  assert.equal(room.observe(1, 1, authority(binding(1))), null);
  for (const pupil of [1, 3, 5, 6, 7]) assert.equal(room.bind(1, pupil, binding(pupil)), true);
  for (const pupil of pupils) {
    assert.equal(room.submit(1, pupil, ticket(binding(pupil)), commands[pupil - 1]), true);
    assert.deepEqual(room.observe(1, pupil, authority(binding(pupil))).notebook, [`private-${pupil}`]);
  }
  commands[0].x = 900;
  const receipts = room.step(0.02);
  assert.deepEqual(actions, pupils.map(pupil => [pupil, pupil === 1 ? { ...commands[0], x: 887 } : commands[pupil - 1]]));
  assert.deepEqual(receipts.map(({ pupil, memberId, refusal }) => [pupil, memberId, refusal]),
    pupils.map(pupil => [pupil, binding(pupil).memberId, '']));
  assert.deepEqual(room.step(0.02), []);
  assert.equal(room.submit(1, 1, ticket(binding(1)), commands[0]), false);
});

test('handback clears a queued chore, fences its generation, and reconnects the same pupil only with new authority', () => {
  const { room, handoffs, actions, advance } = seam();
  const old = binding(2);
  const chore = { type: 'press', job: '1:2:5', control: 'mix' };
  assert.equal(room.bind(1, 2, old), true);
  assert.equal(room.submit(1, 2, ticket(old), chore), true);
  assert.equal(room.revoke(1, 2, authority(binding(4))), false);
  assert.equal(room.revoke(1, 2, authority(old)), true);
  assert.equal(room.bind(1, 2, binding(2, 1, 2)), false);
  assert.deepEqual(room.step(0.02), []);
  assert.equal(room.observe(1, 2, authority(old)), null);

  const next = binding(2, 2);
  assert.equal(room.bind(1, 2, next), true);
  assert.equal(room.submit(1, 2, ticket(old, 1), chore), false);
  assert.equal(room.submit(1, 2, ticket(next), chore), true);
  const resume = binding(2, 2, 2);
  assert.equal(room.bind(1, 2, resume), true);
  assert.equal(room.submit(1, 2, ticket(next, 1), chore), false);
  assert.equal(room.submit(1, 2, ticket(resume), chore), true);
  room.step(0.02);
  assert.equal(room.submit(1, 2, ticket(resume, 1), chore), true);
  advance(100);
  assert.deepEqual(room.step(0.02), []);
  assert.deepEqual(actions, [[2, chore]]);
  assert.deepEqual(handoffs, [[2, true], [2, false], [2, true], [2, false], [2, true], [2, false]]);
  assert.equal(room.bind(1, 2, binding(2, 2, 3, 500)), false);
});

test('invalid action shape, self-targeting and untrusted meeting progression do not reach Bell', () => {
  const received = [];
  const { room } = seam({ act(pupil, command) { received.push([pupil, command]); return 'The station has changed.'; } });
  const rue = binding(1);
  room.bind(1, 1, rue);
  for (const action of [
    { type: 'move', x: Infinity, y: 0 },
    { type: 'work', station: 'palette', pupil: 4 },
    { type: ['work'], station: 'palette' },
    { type: 'point', hearing: 4, target: 1 },
    { type: 'speak', kind: 'ask', hearing: 4, target: 0 },
    { type: 'press', job: {}, control: 'mix' },
    { type: 'continue', hearing: 4, phase: 'tally' },
  ]) assert.equal(room.submit(1, 1, ticket(rue), action), false);
  const action = { type: 'counter', station: 'palette', stage: 'tell', incident: '1:1:5' };
  assert.equal(room.submit(1, 1, ticket(rue), action), true);
  assert.equal(room.step(0.02)[0].refusal, 'The station has changed.');
  assert.deepEqual(received, [[1, action]]);
  assert.equal(room.submit(1, 1, ticket(rue), action), false);
});

test('the host must acknowledge the exact sealed hearing, and rematch fences the previous round', () => {
  let points = null, phase = 'vote';
  const opened = [];
  const { room } = seam({
    phase: () => phase,
    lockedPoints: hearing => hearing === 3 ? points : null,
    openFinalVote(hearing) { opened.push(hearing); points = null; return true; },
  });
  const lease = binding(4);
  room.bind(1, 4, lease);
  assert.equal(room.rematch(1, deal), false);
  assert.equal(room.lockedPoints(1, 3), null);
  assert.equal(room.openFinalVote({ round: 1, hearing: 3 }), false);
  points = Object.freeze([0, 4, 2, 6, 7, 3]);
  assert.equal(room.lockedPoints(2, 3), null);
  assert.equal(room.lockedPoints(1, 9), null);
  const seal = room.lockedPoints(1, 3);
  assert.deepEqual(seal.points, points);
  assert.equal(room.openFinalVote({ ...seal }), false);
  assert.equal(room.openFinalVote(seal), true);
  assert.equal(room.openFinalVote(seal), false);
  assert.deepEqual(opened, [3]);
  phase = 'end';
  assert.equal(room.rematch(1, deal), 2);
  assert.equal(room.submit(1, 4, ticket(lease), { type: 'ring', station: 'bell' }), false);
  assert.equal(room.observe(1, 4, authority(lease)), null);
  assert.equal(room.bind(2, 4, binding(4, 1, 2)), false);
  assert.equal(room.bind(2, 4, binding(4, 2)), true);
});

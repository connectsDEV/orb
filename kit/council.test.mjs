import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGame } from './examples/council/game.mjs';

function proposalFor(game, overrides) {
  const { seat, meetingId, revision } = game.readSeat(1);
  return { seat, meetingId, revision, submissionId: 'candidate-1', generation: 1, deadline: Number.MAX_SAFE_INTEGER,
    choiceId: 'seat-7', ...overrides };
}

test('only public observations and exact legal choices are sent for a guest turn', () => {
  const game = createGame({ meetingId: '17' });
  const { observations, ...scope } = game.readSeat(1);
  assert.deepEqual(scope, {
    seat: 1, meetingId: '17', revision: 1, choices: ['seat-2', 'seat-3', 'seat-4', 'seat-5', 'seat-6', 'seat-7', 'skip'],
  });
  assert.deepEqual(observations, [
    'The council is choosing one delegate for the next term.',
    'Only a seat with more ballots than every other option is appointed. A tie or a leading Skip leaves the seat vacant.',
    'You may vote for another seat or Skip, never for yourself.',
  ]);
  assert.equal(game.readSeat(4), null);
  assert.equal(game.lockedPoints(), null);
  assert.equal(game.result(), null);
});

test('wrong scope, stale, expired and illegal proposals do not consume the guest decision', () => {
  const game = createGame();
  for (const invalid of [
    { seat: 4 }, { meetingId: '2' }, { revision: 0 }, { deadline: 0 },
    { generation: 0 }, { submissionId: '' }, { choiceId: 'seat-1' }, { choiceId: 'seat-8' }, { choiceId: 'seat-05' },
  ]) {
    assert.equal(game.tryApply(proposalFor(game, invalid)), false, JSON.stringify(invalid));
  }
  const proposal = proposalFor(game);
  assert.equal(game.tryApply(proposal), true);
  assert.equal(game.tryApply({ ...proposal, submissionId: 'different', choiceId: 'seat-2' }), false);
  assert.equal(game.usePolicy(), false);
  assert.equal(game.readSeat(1), null);
  assert.deepEqual(game.lockedPoints(), { 1: 7, 2: 5, 3: 2, 5: 2, 6: 7, 7: 0 });
  assert.throws(() => { game.lockedPoints()[1] = 0; }, TypeError);
  assert.equal(game.lockBallot('seat-5'), false);
  assert.equal(game.openFinalVote(), true);
  assert.equal(game.lockedPoints(), null);
  assert.ok(game.readSeat(4).revision > proposal.revision);
  assert.equal(game.lockBallot('seat-4'), false);
  assert.equal(game.lockBallot('seat-7'), true);
  assert.deepEqual(game.result(), { finalChoice: 'seat-7', outcome: 7 });
  assert.equal(game.lockBallot('seat-2'), false);
  assert.equal(game.openFinalVote(), false);
});

test('returning to the local policy rejects late guests and the human can cause a tie', () => {
  const game = createGame();
  const late = proposalFor(game);
  assert.equal(game.openFinalVote(), false);
  assert.equal(game.usePolicy(), true);
  assert.equal(game.tryApply(late), false);
  assert.equal(game.lockedPoints()[1], 5);
  game.openFinalVote();
  assert.equal(game.lockBallot('seat-7'), true);
  assert.deepEqual(game.result(), { finalChoice: 'seat-7', outcome: 0 });
});

test('leading Skip leaves the appointment vacant despite a clear runner-up', () => {
  const game = createGame();
  assert.equal(game.tryApply(proposalFor(game, { choiceId: 'skip' })), true);
  game.openFinalVote();
  assert.equal(game.lockBallot('skip'), true);
  assert.deepEqual(game.result(), { finalChoice: 'skip', outcome: 0 });
});

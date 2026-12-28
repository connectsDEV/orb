import { once } from 'node:events';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRoom, joinSeat } from '@bagle/game-kit/client';
import { demo } from './demo.mjs';
import { createGame, gameId, rules } from './examples/council/game.mjs';
import { available } from './proof.mjs';
import { verifyProof } from './verify.mjs';
 import { browserTab } from './browser-fixture.mjs';

test('Council cannot replace the acknowledged guest ballot at seal or mint another verdict', { skip: !available() }, async t => {
  const { server } = demo();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
   browserTab(t, `http://127.0.0.1:${server.address().port}/`);
   const game = createGame();
  const room = await createRoom({ gameId, rules, mode: 'local' });
  try {
    const lease = await room.offer({ seat: 1, controller: 'guest' });
    const guest = await joinSeat({ invite: new URL(lease.invite).hash });
    const decision = room.decide({ ...game.readSeat(1), lease, ttlMs: 10000 });
     let view = await guest.view();
     if (view.status === 'idle') view = await guest.view();
    await guest.propose(view, 'seat-2');
    const proposal = await decision;
    assert.equal(game.tryApply(proposal), true);
    await room.acknowledge(proposal.submissionId, true);
     await assert.rejects(room.decide({ ...view, lease, meetingId: '2', revision: 2, ttlMs: 5000 }), error => error.status === 409);
    const points = game.lockedPoints();
    const { meetingId } = proposal;
    await assert.rejects(room.seal({ meetingId, points: { ...points, 1: 0 } }), error => error.status === 409);
    const lock = await room.seal({ meetingId, points });
    const receipt = await guest.view();
    assert.equal(receipt.submissionId, proposal.submissionId);
    assert.equal(receipt.commitment, lock.commitments[0]);
    assert.equal(game.openFinalVote(), true);
    game.lockBallot('skip');
    assert.equal(game.result().outcome, 2);
     const proof = await room.prove({ meetingId, ...game.result() });
    assert.equal(proof.publicSignals[2], receipt.commitment);
    assert.equal(await verifyProof({ format: 'bagle/verdict/v1', networkPassphrase: 'local', contractId: 'local',
      gameId, rules, roomId: room.roomId, meetingId, ...proof }), lock.context);
     await assert.rejects(room.prove({ meetingId, finalChoice: 'seat-5', outcome: 2 }), error => error.status === 409);
  } finally { await room.close(); }
});

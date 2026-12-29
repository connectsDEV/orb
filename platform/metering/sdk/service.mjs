import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import test from 'node:test';
import { exercise, first, next, second, interrupted, delta } from '../../service-evidence/exercise.mjs';
import { fingerprint, reconcile } from '../../service-evidence/reconcile.mjs';

// This is a separate, explicit exercise: the default tests never import the SDK or start the host.
const [flag, output, ...extra] = process.argv.slice(2);
if (!import.meta.main || flag !== '--isolated-100' || !output || !isAbsolute(output) || extra.length ||
    !process.permission || process.permission.has('net') ||
    ![process.env.BAGLE_METERING_HOST, process.env.BAGLE_CHANNEL_WASM].every(path => path && isAbsolute(path))) {
  throw new Error('Requires isolated Node permissions, approved local host/Wasm and --isolated-100 <absolute private output directory>.');
}

test('local SDK: interrupted Beacon service, independent effect, stale response, Stop and Wasm settlement', async t => {
  const { Keypair } = await import('@stellar/stellar-sdk');
  const { openHost } = await import('./local-rpc.mjs');
  const { openChannel } = await import('./channel.mjs');
  const key = Keypair.random();
  const host = await openHost(key.rawPublicKey().toString('hex'));
  t.after(() => host.dispose());
  const f = await exercise(t, { pins: host.pins, sponsorId: key.publicKey(),
    connect: options => openChannel({ ...options, key, host }) });
  const { operator, player, sponsor, signer, observer, provider } = f.roles;
  function capture(name) {
    const { report, observations } = f.service.exportEvidence(operator);
    const pin = fingerprint(observations);
    const result = reconcile(report, observations, pin);
    if (name === 'closed') {
      for (const substitute of [
        channel => { channel.deposit.balance = '101'; },
        channel => { channel.handoffs[1].receipt = channel.handoffs[0].receipt; },
        channel => { channel.handoffs[1].previous = '0'; },
        channel => { channel.handoffs[1].binding = channel.handoffs[0].binding; },
        channel => { channel.handoffs.pop(); },
        channel => { channel.close.returned = '60'; },
        channel => { channel.rpcHistory = []; },
      ]) {
        const copy = structuredClone(observations);
        substitute(copy.channel);
        assert.throws(() => reconcile(report, copy, fingerprint(copy)));
      }
    }
    for (const [part, data] of Object.entries({ report, observations })) {
      writeFileSync(join(output, `${name}.${part}.json`), JSON.stringify(data), { flag: 'wx', mode: 0o600, flush: true });
    }
    t.diagnostic(JSON.stringify({ name, observationsSha256: pin, charges: result.charges, game: result.game }));
    return result;
  }
  async function accept(offer, credential) {
    await f.channel.verify(observer, offer, credential);
    f.channel.record(observer, offer);
    f.channel.reconcile(operator, offer);
  }
  assert.equal(f.service.offer(player, first.grantId).maximumLiabilityStroops, '35');
  f.consent(first);
  const one = await f.measure(first);
  const offer = await f.channel.challenge(signer, one);
  const credential = await f.channel.authorize(signer, offer);
  // The operator has lost the reply. The isolated peer still has its original
  // credential; reopen every JS store and use that reply exactly once.
  await f.restart();
  const held = capture('held');
  assert.equal(held.charges.heldStroops, '20');
  assert.equal(held.charges.signedStroops, null);
  assert.equal(held.charges.authorizedStroops, '0');
  await assert.rejects(f.channel.authorize(signer, offer));
  await assert.rejects(f.service.issue(operator, next(one)), /continuation/);
  await accept(offer, credential);
  const two = await f.measure(next(one));
  const continuation = await f.channel.challenge(signer, two);
  const secondCredential = await f.channel.authorize(signer, continuation);
  await assert.rejects(f.channel.verify(observer, continuation, credential), /binding/);
  await accept(continuation, secondCredential);
  assert.throws(() => f.service.observe(provider, two, delta(two)), /issued/);
  await assert.rejects(f.service.deliver(operator, two, 'hold'), /result/);
  assert.equal(await f.service.deliver(operator, two, 'push'), 'unknown');
  const pending = capture('pending');
  assert.equal(pending.game.unknown, 1);
  assert.equal(pending.charges.authorizedStroops, '35');
  await f.restart();
  const { submissionId } = pending.attempts[0].effect;
  f.room.report(submissionId);
  assert.equal(await f.service.reconcileEffect(operator, two), 'accepted');
  await assert.rejects(f.service.deliver(operator, two, 'push'), /claimed/);
  await f.room.next();
  f.consent(second);
  const another = await f.measure(second);
  const last = await f.channel.challenge(signer, another);
  const lastCredential = await f.channel.authorize(signer, last);
  await accept(last, lastCredential);
  await f.room.next();
  assert.equal(await f.service.deliver(operator, another, 'push'), 'rejected');
  assert.deepEqual(f.room.effects(), [[submissionId, 'Left:1']]);
  f.consent(interrupted);
  const unsent = await f.measure(interrupted);
  assert.equal(capture('measured').charges.heldStroops, '7');
  await f.restart();
  f.service.stop(sponsor);
  await f.restart();
  assert.equal(await f.service.deliver(operator, unsent, 'push'), 'late');
  await assert.rejects(f.channel.challenge(signer, unsent), /stopped/i);
  await assert.rejects(f.service.issue(operator, interrupted), /stopped/i);
  assert.equal((await f.room.freePlay()).status, 'applied');
  await assert.rejects(f.channel.close(observer, secondCredential), /binding/);
  const final = await f.channel.close(observer, lastCredential);
  assert.deepEqual(final, { balance: '0', paid: '41', returned: '59', closed: true });
  await f.restart();
  for (const actor of [observer, operator, observer, operator]) f.channel.settlement(actor);
  assert.throws(() => f.channel.settlement(operator), /already/);
  const closed = capture('closed');
  assert.deepEqual(closed.game, { accepted: 1, rejected: 1, unknown: 0, notSubmitted: 1 });
  assert.deepEqual(closed.attempts.flatMap(row => row.increments.map(chunk => chunk.cumulativeStroops)), ['20', '35', '41', null]);
  const { heldStroops, measuredStroops, signedStroops, paidStroops, returnedStroops } = closed.charges;
  assert.deepEqual([heldStroops, measuredStroops, signedStroops, paidStroops, returnedStroops], ['0', '48', '41', '41', '59']);
});

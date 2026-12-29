import assert from 'node:assert/strict';
import test from 'node:test';
import { createTournament, pins, rules, verifyStandings } from '@bagle/tournament';
import { runCompetition } from './consumer.mjs';
import { checkRival } from './rival/policy.test.mjs';

test('the packaged rival meets its author’s seat and strategy cases', async () => {
  checkRival((await import('@bagle/rival-policy')).choose);
});

const accept = grant => grant.id;
const ports = cup => pins.map(pin => cup.invite(pin.author));

async function enter(callbacks = []) {
  const cup = createTournament();
  const entrants = ports(cup);
  const entries = await Promise.all(entrants.map((port, i) => port.register(pins[i], callbacks[i] ?? accept)));
  return { cup, entrants, entries };
}

test('author invitations cannot substitute packages, versions, budgets, rules or old consent', async () => {
  const cup = createTournament();
  const [first, second] = ports(cup);
  assert.throws(() => cup.invite('operator'), /author/);
  for (const pin of [pins[1], { ...pins[0], digest: '0'.repeat(64) }, { ...pins[0], budget: 1 },
    { ...pins[0], reference: 'file:other.mjs' }, { ...pins[0], rules: 'previous' }]) {
    await assert.rejects(first.register(pin, accept), /pin/);
  }
  let previous;
  const entry = await first.register(JSON.parse(JSON.stringify(pins[0])), grant => {
    assert.deepEqual(grant.rules, rules);
    previous = grant.id;
    return grant.id;
  });
  await assert.rejects(second.register(pins[1], () => previous), /consent/);
  await assert.rejects(first.register(pins[0], accept), /registered/);
  await assert.rejects(cup.play([entry, entry]), /entry/);
  assert.throws(() => cup.checkService(entry), /eligible/);
});

test('mirrored rooms finish with confirmed actions and independent joint firsts', async () => {
  const grants = [];
  function consent(grant) {
    assert.equal(this, undefined, 'no host authority via the consent receiver');
    grants.push(grant);
    return grant.id;
  }
  const { cup, entries, entrants } = await enter([consent, consent]);
  const report = await cup.play(entries);
  assert.deepEqual(report.standings, [
    { author: 'GuestPolicy', points: 2, rank: 1 },
    { author: 'RivalAuthor', points: 2, rank: 1 },
  ]);
  assert.deepEqual(verifyStandings(JSON.parse(JSON.stringify(report))), report.standings);
  assert.notEqual(report.legs[0].roomId, report.legs[1].roomId);
  assert.equal(new Set(grants.map(g => g.id)).size, 66); // registrations + pairs + decisions
  for (const [i, leg] of report.legs.entries()) {
    assert.equal(leg.start.position, 4);
    assert.equal(leg.start.L, `${pins[i].author}:1`);
    assert.equal(leg.finish.winner, 'tie');
    assert.equal(leg.effects.length, 30);
    for (const seat of leg.seats) {
      assert.equal(seat.beforePrivate, false);
      assert.equal(seat.afterPrivate, true);
      assert.deepEqual(seat.refused, { illegal: 'illegal_choice', wrongSeat: 'revoked', offer: 'forbidden' });
    }
  }
  for (const corrupt of [
    copy => { copy.standings[0].points++; },
    copy => { copy.legs[0].finish.winner = 'R'; },
    copy => { copy.legs[1].start.position = 5; },
    copy => { copy.legs[1].seats.reverse(); },
    copy => { copy.legs[0].effects[0].choice = 'hold'; },
    copy => { copy.legs[0].effects[1].status = 'proposed'; },
    copy => { copy.legs[0].effects[1].elapsedMs = null; delete copy.qualifications; },
    copy => { copy.legs[0].seats[0].elapsedMs = null; delete copy.qualifications; },
    copy => { copy.legs[0].elapsedMs = null; delete copy.qualifications; },
    copy => { copy.legs[0].effects.splice(0, 2); },
    copy => { copy.legs[0].effects[1].memberId = copy.legs[1].effects[0].memberId; },
    copy => { copy.legs[0].applied[0][0] = copy.legs[1].applied[0][0]; },
    copy => { copy.entries[0].pin.digest = 'other'; },
    copy => { copy.rules.decisionMs++; },
    copy => { copy.qualifications[0].resultsDigest = 'other'; },
  ]) {
    const copy = structuredClone(report);
    corrupt(copy);
    assert.throws(() => verifyStandings(copy), /evidence/);
  }
  await assert.rejects(cup.play(entries), /entry/);
  const [record] = report.qualifications;
  assert.throws(() => cup.checkService(record), /eligible/);
  await assert.rejects(entrants[1].permitService(record), /eligible/);
  for (const changed of [{ ...record, points: 42 }, { ...record, resultsDigest: '0'.repeat(64) },
    { ...record, rules: { ...rules, version: 'other' } }, { ...record, entry: entries[1] }]) {
    await assert.rejects(entrants[0].permitService(changed), /eligible/);
  }
  const permit = await entrants[0].permitService(structuredClone(record));
  assert.equal(cup.checkService(structuredClone(permit)), true);
  const substituted = structuredClone(permit);
  substituted.qualification.entry.pin.digest = pins[1].digest;
  assert.throws(() => cup.checkService(substituted), /eligible/);
  for (const changed of [{ ...permit, id: 'old' }, { ...permit, qualification: report.qualifications[1] },
    { ...permit, scope: 'other' }, { ...permit, spend: 10 }]) {
    assert.throws(() => cup.checkService(changed), /eligible/);
  }
  assert.throws(() => createTournament().checkService(permit), /eligible/);
  cup.dispute(entries[1]);
  assert.throws(() => cup.checkService(permit), /eligible/);
});

test('entries do not travel between hosts; withdrawal and dispute bar play before opening a room', async () => {
  const first = await enter();
  const second = await enter();
  await assert.rejects(first.cup.play(second.entries), /entry/);
  first.entrants[0].revoke();
  second.cup.dispute(second.entries[1]);
  for (const { cup, entries } of [first, second]) await assert.rejects(cup.play(entries), /entry/);
});

test('registration consent is not a seat claim', async () => {
  const { cup, entries } = await enter([grant => grant.entry.registration]);
  await assert.rejects(cup.play(entries), /Pair consent/);
});

for (const [action, index] of [['revoke', 0], ['dispute', 1]]) {
  test(`${action} interrupts another pending pair without waiting for consent or timeout`, { timeout: 3000 }, async t => {
    // Hold the decision clock still: only the withdrawal may end this pending pair.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const pending = Promise.withResolvers();
    const { cup, entries, entrants } = await enter([accept, grant => {
      if (grant.kind !== 'pair') return grant.id;
      pending.resolve();
      return new Promise(() => {});
    }]);
    const playing = cup.play(entries);
    await pending.promise;
    if (action === 'revoke') entrants[index].revoke();
    else cup.dispute(entries[index]);
    await assert.rejects(playing, /Pair interrupted/);
    assert.throws(() => cup.checkService(entries[0]), /eligible/);
  });
}

test('pairing has a deadline even without a stop', { timeout: 3000 }, async () => {
  const { cup, entries } = await enter([grant => grant.kind === 'pair' ? new Promise(() => {}) : grant.id]);
  await assert.rejects(cup.play(entries), /Pair timeout/);
});

test('the package consumer preserves interrupted play and does not seek service', async () => {
  const { report, checked, eligibility } = await runCompetition(grant => {
    assert.notEqual(grant.kind, 'service');
    return grant.kind === 'decision' && grant.seatId === 'L' ? false : grant.id;
  });
  assert.equal(report.legs[0].handoffs[0].reason, 'revoked');
  assert.equal(report.standings, null);
  assert.equal(checked, null);
  assert.deepEqual(eligibility, []);
});

test('a synchronous overrun by the second seat cannot time out the first', async () => {
  const slow = grant => {
    if (grant.kind === 'decision' && grant.turn === 1) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, rules.decisionMs + 5);
    }
    return grant.id;
  };
  const { cup, entries } = await enter([accept, slow]);
  const { legs: [leg] } = await cup.play(entries);
  assert.deepEqual(leg.handoffs.map(h => [h.seatId, h.reason]), [['R', 'timeout']]);
  assert.equal(leg.finish.winner, 'L');
  assert.equal(leg.finish.resolvedTurn, 4);
});

for (const reason of ['revoked', 'timeout']) {
  test(`${reason} displaces only the affected seat; fallback holds from the open turn without qualifying`, async () => {
    const { cup, entries, entrants } = await enter([grant => {
      if (grant.kind === 'decision' && grant.turn === 2) {
        if (reason === 'timeout') return new Promise(() => {});
        entrants[0].revoke();
      }
      return grant.id;
    }]);
    const report = await cup.play(entries);
    const [leg] = report.legs;
    assert.equal(report.standings, null);
    assert.deepEqual(report.qualifications, []);
    assert.equal(report.legs.length, 1);
    assert.equal(leg.finish.winner, 'R');
    assert.equal(leg.finish.resolvedTurn, 6);
    const [handoff] = leg.handoffs;
    assert.equal(handoff.reason, reason);
    assert.equal(handoff.late, 'revoked');
    assert.equal(handoff.formerPrivate, false);
    assert.equal(handoff.afterPrivate, true);
    assert.equal(handoff.generation, 2);
    assert.notEqual(handoff.memberId, leg.seats[0].memberId);
    assert.deepEqual(leg.effects.map(e => [e.revision, e.seatId, e.generation, e.choice]), [
      [1, 'L', 1, 'push'], [1, 'R', 1, 'push'],
      [2, 'L', 2, 'hold'], [2, 'R', 1, 'push'],
      [3, 'L', 2, 'hold'], [3, 'R', 1, 'push'],
      [4, 'L', 2, 'hold'], [4, 'R', 1, 'hold'],
      [5, 'L', 2, 'hold'], [5, 'R', 1, 'push'],
      [6, 'L', 2, 'hold'], [6, 'R', 1, 'push'],
    ]);
    await assert.rejects(entrants[1].permitService(entries[1]), /eligible/);
  });
}

test('a service requires separate current consent and stops on withdrawal', async () => {
  const { cup, entries, entrants } = await enter([grant => grant.kind === 'service' ? false : grant.id]);
  const { qualifications } = await cup.play(entries);
  await assert.rejects(entrants[0].permitService(qualifications[0]), /consent/);
  const granted = await entrants[1].permitService(qualifications[1]);
  entrants[1].revoke();
  assert.throws(() => cup.checkService(granted), /eligible/);
});

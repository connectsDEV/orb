import assert from 'node:assert/strict';
import test from 'node:test';
import { connectKartParty } from './adapter.mjs';

const authority = { memberId: 'operator', generation: 9, epoch: 1 };
const ticket = (sequence, grant = authority) => ({ ...grant, sequence });

function fixture() {
  let now = 100;
  const cpu = { playerId: 'cpu-0', cpu: true, status: 'RACING', power: { item: 'turbo', collections: 4 } };
  const human = { playerId: 'human', status: 'RACING', power: { item: 'turbo', collections: 4 } };
  const race = { raceId: 'practice-1', ended: false, powerUpVersion: 1, drivers: [cpu, human] };
  const session = { race };
  const clock = () => now;
  const tactics = connectKartParty(session, { playerId: cpu.playerId, clock });
  const decisions = [];
  function step(current = cpu, nativeAllows = true) {
    if (!session.cpuItemPolicy(race, current, () => {
      decisions.push(nativeAllows ? 'native use' : 'native refusal');
      if (nativeAllows) current.power.item = null;
      return nativeAllows;
    })) decisions.push('seeded CPU fallback');
  }
  return { cpu, human, race, clock, tactics, step, decisions, at: ms => { now = ms; } };
}

const bind = (tactics, grant = authority) => tactics.bind({ ...grant, expiresAtMs: 200 });
const move = (tactics, decision = 'use') => ({ ...tactics.observe(), decision });

test('a leased item decision reaches native use on the same CPU, once', () => {
  const { tactics, cpu, human, step, decisions } = fixture();
  step();
  assert.ok(bind(tactics));
  const input = move(tactics);
  assert.ok(tactics.submit(ticket(0), input));
  input.decision = 'hold';
  assert.equal(cpu.power.item, 'turbo');
  assert.equal(tactics.submit(ticket(1), move(tactics)), false);
  step();
  assert.equal(cpu.power.item, null);
  assert.equal(human.power.item, 'turbo');
  cpu.power = { item: 'turbo', collections: 5 };
  assert.equal(tactics.submit(ticket(0), move(tactics)), false);
  step();
  assert.deepEqual(decisions, ['seeded CPU fallback', 'native use', 'seeded CPU fallback']);
});

test('a new pickup of the same type invalidates a queued use; a native refusal never double-attempts', () => {
  const { tactics, cpu, step, decisions } = fixture();
  assert.ok(bind(tactics));
  assert.ok(tactics.submit(ticket(0), move(tactics)));
  cpu.power = { item: 'turbo', collections: 5 };
  step();
  assert.equal(cpu.power.item, 'turbo');
  assert.ok(tactics.submit(ticket(1), move(tactics)));
  step(cpu, false);
  assert.equal(cpu.power.item, 'turbo');
  step();
  assert.deepEqual(decisions, ['seeded CPU fallback', 'native refusal', 'seeded CPU fallback']);
});

test('hold covers the current pickup until handback, without carrying into a new epoch or pickup', () => {
  const { tactics, cpu, step, decisions } = fixture();
  assert.ok(bind(tactics));
  assert.ok(tactics.submit(ticket(0), move(tactics, 'hold')));
  step();
  step();
  assert.deepEqual(decisions, []);
  const resumed = { ...authority, epoch: 2 };
  assert.ok(bind(tactics, resumed));
  assert.equal(tactics.submit(ticket(1), move(tactics)), false);
  step();
  assert.ok(tactics.submit(ticket(0, resumed), move(tactics, 'hold')));
  step();
  cpu.power = { item: 'turbo', collections: 5 };
  step();
  assert.ok(tactics.submit(ticket(1, resumed), move(tactics)));
  assert.ok(tactics.revoke(resumed));
  step();
  assert.equal(bind(tactics, { ...resumed, epoch: 3 }), false);
  assert.deepEqual(decisions, Array(3).fill('seeded CPU fallback'));
});

test('expiry at simulation time fences a queued action and resumes native control', () => {
  const { tactics, cpu, at, step, decisions } = fixture();
  assert.ok(bind(tactics));
  assert.ok(tactics.submit(ticket(0), move(tactics, 'hold')));
  step();
  assert.ok(tactics.submit(ticket(1), move(tactics)));
  at(200);
  step();
  assert.equal(tactics.submit(ticket(2), move(tactics)), false);
  assert.equal(cpu.power.item, 'turbo');
  assert.deepEqual(decisions, ['seeded CPU fallback']);
});

test('another racer, race, member, or fabricated item cannot take the CPU policy', () => {
  const { tactics, human, race, clock, step, decisions } = fixture();
  assert.throws(() => connectKartParty({ race }, { playerId: human.playerId, clock }), TypeError);
  assert.ok(bind(tactics));
  assert.equal(tactics.submit(ticket(0, { ...authority, memberId: 'other' }), move(tactics)), false);
  for (const mismatch of [{ playerId: human.playerId }, { raceId: 'other-race' }, { item: 'invented' }, { decision: 'steer' }]) {
    assert.equal(tactics.submit(ticket(0), { ...move(tactics), ...mismatch }), false);
  }
  assert.ok(tactics.submit(ticket(0), move(tactics)));
  step(human);
  step();
  assert.deepEqual(decisions, ['seeded CPU fallback', 'native use']);
});

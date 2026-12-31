import assert from 'node:assert/strict';
import test from 'node:test';
import { createRadarCrew } from './adapter.mjs';

const grant = { memberId: 'operator', generation: 1, epoch: 1, expiresAtMs: 20 };
const authority = { memberId: 'operator', generation: 1, epoch: 1 };
const ticket = (sequence = 0, claims = authority) => ({ ...claims, sequence });

function crew(points = [{ x: 23, depth: 2.25, utility: 'gas' }]) {
  let now = 10;
  const radar = createRadarCrew({ clock: () => now });
  const state = {
    started: true,
    spec: { tools: [1, 2, 3] },
    clock: 37,
    cart: { x: 22, trigger: false, last: { x: 8, points: [{ x: 8, depth: 3 }] } },
    objs: [{ x: 43, kind: 'unearned' }],
  };
  let nativeCalls = 0;
  const scanAtCart = () => {
    nativeCalls++;
    state.clock += 5;
    state.cart.last = { x: state.cart.x, points, time: 0, map: state.objs };
    return 5;
  };
  return {
    ...radar,
    state,
    at: time => { now = time; },
    tick: (tool = 3, scan = scanAtCart) => radar.step(state, tool, scan),
    calls: () => nativeCalls,
  };
}

test('one radar handoff returns only the earned sweep and closes before any replay', () => {
  const points = [{ x: 23, depth: 2.25, utility: 'gas' }];
  const c = crew(points);
  assert.equal(c.bind(grant), true);
  assert.equal(c.submit(ticket(), 'scan'), true);
  assert.equal(c.submit(ticket(1), 'scan'), false);
  c.state.cart.x = 24;
  const receipt = c.tick();
  points[0].depth = 8;
  assert.deepEqual(receipt, {
    ...authority, sequence: 0, stationFt: 24,
    minutesDebited: 5, echoes: [{ stationFt: 23, depthFt: 2.25 }],
  });
  assert.equal(c.submit(ticket(), 'scan'), false);
  assert.equal(c.submit(ticket(2), 'scan'), false);
  assert.equal(c.bind({ ...grant, epoch: 2 }), false);
  assert.equal(c.tick(), undefined);
  assert.equal(c.calls(), 1);
  assert.equal(c.state.clock, 42);
});

test('an empty sweep still costs five minutes and never exposes an earlier echo', () => {
  const c = crew([]);
  assert.equal(c.bind(grant), true);
  assert.equal(c.submit(ticket(), 'scan'), true);
  assert.deepEqual(c.tick(), {
    ...authority, sequence: 0, stationFt: 22, minutesDebited: 5, echoes: [],
  });
  assert.equal(c.tick(), undefined);
  assert.equal(c.calls(), 1);
  assert.equal(c.state.clock, 42);
});

test('the radar command cannot alter equipment, coordinates or authority', () => {
  const c = crew();
  assert.equal(c.submit(ticket(), 'scan'), false);
  assert.equal(c.bind(grant), true);
  assert.equal(c.submit(ticket(0, { ...authority, memberId: 'excavator' }), 'scan'), false);
  assert.equal(c.submit(ticket(0, { ...authority, generation: 2 }), 'scan'), false);
  assert.equal(c.submit(ticket(0, { ...authority, epoch: 2 }), 'scan'), false);
  assert.equal(c.submit(ticket(), 'tool2'), false);
  assert.equal(c.submit(ticket(), { action: 'scan', x: 43 }), false);
  assert.equal(c.tick(), undefined);
  assert.equal(c.calls(), 0);
  assert.equal(c.state.clock, 37);
});

test('live native conditions are checked after admission and a denied sequence is consumed', () => {
  const cases = [
    [1, () => {}],
    [3, s => { s.started = false; }],
    [3, s => { s.done = { ok: true }; }],
    [3, s => { s.spec.tools = [1, 2]; }],
    [3, s => { s.cart = null; }],
    [3, s => { s.cart.trigger = true; }],
  ];
  for (const [tool, change] of cases) {
    const c = crew();
    assert.equal(c.bind(grant), true);
    assert.equal(c.submit(ticket(), 'scan'), true);
    change(c.state);
    assert.equal(c.tick(tool), undefined);
    assert.equal(c.submit(ticket(), 'scan'), false);
    assert.equal(c.tick(), undefined);
    assert.equal(c.calls(), 0);
    assert.equal(c.state.clock, 37);
  }
});

test('a native refusal is not turned into an old-echo receipt or retried under the grant', () => {
  const c = crew();
  assert.equal(c.bind(grant), true);
  assert.equal(c.submit(ticket(), 'scan'), true);
  assert.equal(c.tick(3, () => undefined), undefined);
  assert.equal(c.submit(ticket(1), 'scan'), false);
  assert.equal(c.tick(), undefined);
  assert.equal(c.calls(), 0);
  assert.equal(c.state.clock, 37);
});

test('expiry at commit, revocation and local handback discard queued scans', () => {
  for (const end of [
    c => c.at(20),
    c => assert.equal(c.revoke(authority), true),
    c => assert.equal(c.handBack(), true),
  ]) {
    const c = crew();
    assert.equal(c.bind(grant), true);
    assert.equal(c.submit(ticket(), 'scan'), true);
    end(c);
    assert.equal(c.tick(), undefined);
    assert.equal(c.bind({ ...grant, epoch: 2, expiresAtMs: 30 }), false);
    assert.equal(c.submit(ticket(1), 'scan'), false);
    assert.equal(c.state.clock, 37);
    assert.equal(c.calls(), 0);
  }
});

test('a newer epoch supersedes rather than replays an old carrier’s queued scan', () => {
  const c = crew();
  assert.equal(c.bind(grant), true);
  assert.equal(c.submit(ticket(), 'scan'), true);
  assert.equal(c.bind({ ...grant, epoch: 2 }), true);
  assert.equal(c.tick(), undefined);
  assert.equal(c.revoke(authority), false);
  assert.equal(c.submit(ticket(1), 'scan'), false);
  assert.equal(c.submit(ticket(0, { ...authority, epoch: 2 }), 'scan'), true);
  assert.equal(c.tick().epoch, 2);
  assert.equal(c.calls(), 1);
  assert.equal(c.state.clock, 42);
});

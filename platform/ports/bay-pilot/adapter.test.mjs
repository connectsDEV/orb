import test from 'node:test';
import assert from 'node:assert/strict';
import { createNavigationWatch } from './adapter.mjs';

const grant = { memberId: 'watchkeeper', generation: 1, epoch: 1, expiresAtMs: 10000 };
const ticket = sequence => ({ memberId: grant.memberId, generation: 1, epoch: 1, sequence });
const proposal = (observationId, heading = 86) => ({ kind: 'recommend-course', observationId, heading });

function gate() {
  let now = 0;
  const run = { helm: 2, telegraph: 3 };
  let current = { run, leg: 1, mark: 'Bonita Reach', heading: 92, planned: 84.3 };
  const views = [];
  const watch = createNavigationWatch({ clock: () => now, position: () => current, show: view => views.push(view) });
  return {
    watch, host: watch.host, run, views,
    position(patch) { current = patch ? { ...current, ...patch } : undefined; },
    time(value) { now = value; },
  };
}

test('only the local pilot can adopt a recommendation, without moving the wheel or telegraph', () => {
  const { host, watch, run, views } = gate();
  assert.equal(host.observe(), undefined);
  assert.equal(host.bind(grant), true);
  const { id, leg, mark } = host.observe();
  assert.equal(leg, 1);
  assert.equal(mark, 'Bonita Reach');
  assert.equal(host.recommend(ticket(0), proposal(id)), true);
  assert.equal(watch.accept(id), false);
  assert.deepEqual(views, []);
  assert.deepEqual(watch.step(), { observationId: id, mark, heading: 86, accepted: false });
  assert.equal(watch.accept(id + 1), false);
  assert.equal(watch.accept(id), true);
  assert.deepEqual(views.at(-1), { observationId: id, mark, heading: 86, accepted: true });
  assert.equal(watch.accept(id), false);
  assert.equal(watch.step(), undefined);
  assert.equal(run.helm, 2);
  assert.equal(run.telegraph, 3);
  assert.equal(views.filter(view => view?.accepted).length, 1);
});

test('refuses direct controls, agent acceptance, other authority and out-of-course bearings', () => {
  const { host, watch, views } = gate();
  host.bind(grant);
  const { id } = host.observe();
  assert.equal(host.recommend(ticket(0), { ...proposal(id), kind: 'helm' }), false);
  assert.equal(host.recommend(ticket(0), { ...proposal(id), kind: 'accept' }), false);
  assert.equal(host.recommend(ticket(0), { ...proposal(id), bell: 4 }), false);
  assert.equal(host.recommend(ticket(0), proposal(id, 112)), false);
  assert.equal(host.recommend(ticket(0), proposal(id, Infinity)), false);
  assert.equal(host.recommend({ ...ticket(0), memberId: 'other' }, proposal(id)), false);
  assert.equal(watch.step(), undefined);
  assert.deepEqual(views, []);
  assert.equal(host.recommend(ticket(0), proposal(id)), true);
});

test('a recommendation cannot survive a change of native mark before display or pilot acceptance', () => {
  const { host, watch, position, views } = gate();
  host.bind(grant);
  const { id } = host.observe();
  const mutable = proposal(id);
  assert.equal(host.recommend(ticket(0), mutable), true);
  mutable.heading = 88;
  assert.equal(watch.step().heading, 86);
  position({ leg: 2, mark: 'Golden Gate', planned: 81.3 });
  assert.equal(watch.accept(id), false);
  assert.equal(views.at(-1), undefined);
  const next = host.observe();
  assert.equal(host.recommend(ticket(1), proposal(id)), false);
  assert.equal(host.recommend(ticket(1), proposal(next.id)), true);
  position({ leg: 3, mark: 'Turn for the City' });
  assert.equal(watch.step(), undefined);
  const latest = host.observe();
  assert.equal(host.recommend(ticket(2), proposal(latest.id, 80)), true);
  watch.step();
  assert.equal(watch.accept(id), false);
  assert.equal(watch.accept(next.id), false);
  assert.deepEqual(views.at(-1), { observationId: latest.id, mark: 'Turn for the City', heading: 80, accepted: false });
  assert.equal(watch.accept(latest.id), true);
  assert.equal(views.at(-1).accepted, true);
});

test('a heading snapshot wraps north, but cannot authorize after drift or age', () => {
  const { host, watch, position, time, views } = gate();
  position({ heading: 359, planned: 357 });
  host.bind(grant);
  const first = host.observe();
  assert.equal(host.recommend(ticket(0), proposal(first.id, 2)), true);
  position({ heading: 3 });
  assert.equal(watch.step().heading, 2);
  position({ heading: 7 });
  assert.equal(watch.accept(first.id), false);
  assert.equal(views.at(-1), undefined);
  const fresh = host.observe();
  assert.equal(host.recommend(ticket(1), proposal(fresh.id, 2)), true);
  time(fresh.expiresAtMs);
  assert.equal(watch.step(), undefined);
  assert.equal(host.recommend(ticket(2), proposal(fresh.id, 2)), false);
});

test('rebind, expiry and a fresh ship cannot carry accepted or pending advice across a handback', () => {
  const { host, watch, position, time, views } = gate();
  host.bind(grant);
  const { id } = host.observe();
  assert.equal(host.recommend(ticket(0), proposal(id)), true);
  watch.step();
  assert.equal(watch.accept(id), true);
  assert.equal(host.bind({ ...grant, epoch: 2, expiresAtMs: 9000 }), true);
  assert.equal(views.at(-1), undefined);
  const fresh = host.observe();
  assert.equal(host.recommend(ticket(1), proposal(fresh.id)), false);
  assert.equal(host.recommend({ ...ticket(0), epoch: 2 }, proposal(fresh.id)), true);
  time(9000);
  assert.equal(watch.step(), undefined);
  assert.equal(host.bind({ ...grant, epoch: 3, expiresAtMs: 20000 }), false);
  assert.equal(host.bind({ ...grant, generation: 2, expiresAtMs: 20000 }), true);
  const next = host.observe();
  assert.equal(host.recommend({ ...ticket(0), generation: 2 }, proposal(next.id)), true);
  position({ run: {} });
  assert.equal(watch.step(), undefined);
  assert.equal(host.observe(), undefined);
  assert.equal(host.bind({ ...grant, generation: 2, epoch: 2, expiresAtMs: 20000 }), false);
  assert.equal(views.filter(view => view?.accepted).length, 1);
});

test('replay and withdrawal cannot put unaccepted advice back on the bridge', () => {
  const { host, watch, time, views } = gate();
  host.bind(grant);
  const { id } = host.observe();
  assert.equal(host.recommend(ticket(1), proposal(id)), true);
  assert.equal(watch.step().accepted, false);
  time(8000);
  const fresh = host.observe();
  assert.equal(host.recommend(ticket(1), proposal(fresh.id)), false);
  assert.equal(host.recommend(ticket(2), proposal(fresh.id)), true);
  assert.equal(host.revoke({ memberId: grant.memberId, generation: 1, epoch: 1 }), true);
  assert.equal(watch.step(), undefined);
  assert.equal(watch.accept(fresh.id), false);
  assert.equal(views.at(-1), undefined);
});

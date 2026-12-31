import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createPresortPort } from './adapter.mjs';

const guest = { memberId: 'guest', generation: 1, epoch: 1 };
const agent = { memberId: 'agent', generation: 2, epoch: 1 };
const outline = { itemId: 'item-3', windowId: 'pick-5', itemName: 'Soda can', cat: 'can' };
const answer = (pick, choice) => ({ itemId: pick.itemId, windowId: pick.windowId, choice });
const ticket = (member, sequence) => ({ ...member, sequence });

function conveyor(decide) {
  let now = 100;
  let pick = outline;
  const port = createPresortPort({ seatId: 'conveyor-pick', clock: () => now, readPick: () => pick, decide });
  return {
    port,
    show(next) { pick = next; },
    at(time) { now = time; },
    bind(member) { assert.equal(port.bind({ ...member, expiresAtMs: 110 }), true); },
  };
}

test('offers only the current public item and legal choices to the bound controller', () => {
  const { port, bind, show } = conveyor(() => assert.fail('No native action is due'));
  assert.equal(port.offer(guest), undefined);
  bind(guest);
  assert.equal(port.offer(agent), undefined);
  const offer = port.offer(guest);
  assert.deepEqual(offer, {
    itemId: 'item-3', windowId: 'pick-5', itemName: 'Soda can',
    choices: ['can', 'plastic', 'paper', 'trash', 'battery', 'pass'],
  });
  assert.equal(port.submit(ticket(agent, 0), answer(offer, 'can')), false);
  assert.equal(port.submit(ticket(guest, 0), answer(offer, 'invented-bin')), false);
  assert.equal(port.submit(ticket(guest, 0), answer({ ...offer, itemId: 'item-4' }, 'can')), false);
  show(null);
  assert.equal(port.offer(guest), undefined);
  assert.equal(port.submit(ticket(guest, 0), answer(offer, 'can')), false);
  assert.equal(port.step(), undefined);
});

test('dispatches one immutable choice for the offered window and reports the native outcome', () => {
  const attempted = [];
  const room = conveyor((...choice) => {
    attempted.push(choice);
    room.show(null);
    return 'bounced';
  });
  const { port, bind, show } = room;
  bind(guest);
  assert.equal(port.submit(ticket(guest, 0), answer(outline, 'paper')), false);
  const offer = port.offer(guest);
  const decision = answer(offer, 'paper');
  assert.equal(port.submit(ticket(guest, 0), decision), true);
  decision.choice = 'can';
  assert.equal(port.submit(ticket(guest, 1), answer(offer, 'can')), false);
  assert.deepEqual(port.step(), { itemId: offer.itemId, windowId: offer.windowId, outcome: 'bounced' });
  assert.equal(port.step(), undefined);
  assert.deepEqual(attempted, [[offer.itemId, offer.windowId, 'paper']]);
  show({ ...outline, windowId: 'pick-6' });
  port.offer(guest);
  assert.equal(port.submit(ticket(guest, 1), answer(offer, 'can')), false);
});

test('an old window cannot act on a replacement or the same item after a new outline', () => {
  const room = conveyor(() => assert.fail('A changed native pick must not be acted on'));
  const { port, bind, show } = room;
  bind(guest);
  const offer = port.offer(guest);
  assert.equal(port.submit(ticket(guest, 0), answer(offer, 'can')), true);
  show({ ...outline, itemId: 'item-4' });
  assert.equal(port.step(), undefined);
  show({ ...outline, windowId: 'pick-6' });
  const second = port.offer(guest);
  assert.equal(port.submit(ticket(guest, 1), answer(second, 'pass')), true);
  show({ ...outline, windowId: 'pick-7' });
  assert.equal(port.step(), undefined);
  assert.equal(port.submit(ticket(guest, 2), answer(second, 'pass')), false);
});

test('a new controller can pass after handback without replaying a fenced controller', () => {
  const applied = [];
  const room = conveyor((item, window, choice) => {
    applied.push([item, window, choice]);
    room.show(null);
    return 'passed';
  });
  const { port, bind } = room;
  bind(guest);
  const offer = port.offer(guest);
  assert.equal(port.submit(ticket(guest, 0), answer(offer, 'can')), true);
  assert.equal(port.revoke(guest), true);
  bind(agent);
  assert.equal(port.offer(guest), undefined);
  assert.equal(port.submit(ticket(guest, 1), answer(offer, 'can')), false);
  assert.equal(port.submit(ticket(agent, 0), answer(offer, 'pass')), false);
  assert.equal(port.step(), undefined);
  assert.equal(port.submit(ticket(agent, 0), answer(port.offer(agent), 'pass')), true);
  assert.deepEqual(port.step(), { itemId: offer.itemId, windowId: offer.windowId, outcome: 'passed' });
  assert.deepEqual(applied, [[offer.itemId, offer.windowId, 'pass']]);
});

test('expiry between queuing and the conveyor step prevents even a valid choice', () => {
  const { port, bind, at } = conveyor(() => assert.fail('Expired control must not invoke a native action'));
  bind(guest);
  const offer = port.offer(guest);
  assert.equal(port.submit(ticket(guest, 0), answer(offer, 'can')), true);
  at(110);
  assert.equal(port.step(), undefined);
  assert.equal(port.offer(guest), undefined);
  assert.equal(port.submit(ticket(guest, 1), answer(offer, 'can')), false);
  assert.equal(port.bind({ ...guest, epoch: 2, expiresAtMs: 120 }), false);
});

test('a correct native decision consumes the outline once, even with another sequence', () => {
  const applied = [];
  const room = conveyor((...choice) => {
    applied.push(choice);
    room.show(null);
    return 'sorted';
  });
  const { port, bind } = room;
  bind(guest);
  const offer = port.offer(guest);
  assert.equal(port.submit(ticket(guest, 0), answer(offer, 'can')), true);
  assert.deepEqual(port.step(), { itemId: offer.itemId, windowId: offer.windowId, outcome: 'sorted' });
  assert.equal(port.submit(ticket(guest, 0), answer(offer, 'can')), false);
  assert.equal(port.submit(ticket(guest, 1), answer(offer, 'can')), false);
  assert.equal(port.step(), undefined);
  assert.deepEqual(applied, [[offer.itemId, offer.windowId, 'can']]);
});

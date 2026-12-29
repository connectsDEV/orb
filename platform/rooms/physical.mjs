import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { beacon } from '../room/beacon/definition.mjs';
import { ROOM_VERSION, replyValid } from '../room/protocol.mjs';
import { compareAlarmSample } from './report.mjs';

function physical(url) {
  const socket = new WebSocket(url.replace(/^http:/, 'ws:'));
  let pending, first = true, cursor, serial = 0, lastClose;
  let open;
  const opening = new Promise(resolve => { open = resolve; });
  socket.onopen = () => open(true);
  socket.onclose = event => {
    lastClose = event.code;
    open(false);
    pending?.settle({ closed: lastClose });
  };
  socket.onmessage = event => {
    if (!pending) { socket.close(); return; }
    try { pending.settle(JSON.parse(event.data)); }
    catch { pending.settle({ invalid: true }); }
  };
  return {
    get cursor() { return cursor; },
    get closed() { return socket.readyState === WebSocket.CLOSED; },
    async frame(frame) {
      if (first) {
        first = false;
        const opened = await Promise.race([opening, wait(3000, false, { ref: false })]);
        if (!opened) return { closed: lastClose ?? 1006 };
      }
      if (lastClose !== undefined) return { closed: lastClose };
      assert.equal(socket.readyState, WebSocket.OPEN);
      return new Promise(resolve => {
        const timer = setTimeout(() => pending.settle({ timeout: true }), 3000);
        pending = { settle(value) { clearTimeout(timer); pending = null; resolve(value); } };
        socket.send(JSON.stringify(frame));
      });
    },
    async command(scope, op, data) {
      const id = String(++serial);
      const answer = await this.frame({ id, request: { version: ROOM_VERSION, scope, op, data } });
      assert.equal(answer.id, id);
      const reply = replyValid(answer.messages.at(-1));
      if (reply.epoch) cursor = { epoch: reply.epoch, sequence: reply.sequence };
      return reply;
    },
    async poll() {
      const id = String(++serial);
      const answer = await this.frame({ id, poll: true });
      assert.equal(answer.id, id);
      return answer.messages.map(value => {
        const reply = replyValid(value);
        assert.ifError(reply.error);
        cursor = { epoch: reply.epoch, sequence: reply.sequence };
        return reply.result;
      });
    },
    close() { socket.close(); },
  };
}

export async function exerciseHibernation(control, restart) {
  const { scope } = await control.create();
  const sentinel = randomUUID();
  const provisioned = await control.fixture(scope, 'probe', { sentinel });
  const token = await control.fixture(scope, 'grant', { principal: 'Probe' });
  const admission = await control.admit(scope, 'Probe', 1_700_000_045_000);
  const wires = [];
  const connect = () => { const wire = physical(control.url(scope)); wires.push(wire); return wire; };
  try {
    const old = connect();
    assert.deepEqual(await old.frame({ op: 'authenticate', token }), { op: 'authenticated' });
    const nonce = randomUUID();
    const first = await old.frame({ op: 'probe', nonce });
    assert.deepEqual([first.nonce, first.scope, first.sentinel, first.startup], [nonce, scope, sentinel, provisioned.startup]);
    assert.equal(typeof first.connectionId, 'string');
    const joined = await old.command(scope, 'join', { ...beacon, admission });
    const memberId = joined.result.memberId;
    await control.fixture(scope, 'label', { memberId, label: 'Probe' });
    const { result: offer } = await control.command(scope, 'offer', { seatId: 'L', memberId, expiresAtMs: 1_700_000_003_000 });
    const { result: lease } = await old.command(scope, 'claim', { offerId: offer.offerId });
    const snapshot = await old.command(scope, 'snapshot', {});
    const choice = { ...lease, revision: snapshot.result.revision, key: 'only-once', choice: 'hold' };
    const proposed = await old.command(scope, 'action', choice);
    assert.equal(proposed.result.status, 'proposed');
    const { submissionId } = proposed.result;
    await control.fixture(scope, 'acknowledge', { submissionId });
    await control.fixture(scope, 'advance', { time: 1_700_000_000_001 });
    const other = connect();
    const otherToken = await control.fixture(scope, 'grant', { principal: 'Other' });
    const otherAdmission = await control.admit(scope, 'Other', 1_700_000_045_000);
    assert.deepEqual(await other.frame({ op: 'authenticate', token: otherToken }), { op: 'authenticated' });
    const { result: { memberId: otherId } } = await other.command(scope, 'join', { ...beacon, admission: otherAdmission });
    const { result: otherOffer } = await control.command(scope, 'offer', { seatId: 'R', memberId: otherId, expiresAtMs: 1_700_000_003_000 });
    const before = await old.frame({ op: 'probe', nonce });
    // No PartySocket reconnect, polls, room HTTP or warm-up during the idle interval.
    await wait(12_000);
    const nextNonce = randomUUID();
    const after = await old.frame({ op: 'probe', nonce: nextNonce });
    assert.deepEqual([after.nonce, after.scope, after.sentinel, after.connectionId, after.memberId, after.epoch],
      [nextNonce, scope, sentinel, before.connectionId, memberId, before.epoch]);
    assert.notEqual(after.startup, before.startup, 'Idle alone is not evidence of hibernation');
    const targeted = events => events.filter(event => event.name !== 'projection');
    assert.deepEqual(targeted(await other.poll()), [{ name: 'offer', value: otherOffer }]);
    assert.deepEqual(targeted(await old.poll()), [
      { name: 'outcome', value: { submissionId, status: 'applied' } },
      { name: 'intentRecorded', value: { submissionId, seatId: 'L', turn: 1 } },
    ]);
    assert.deepEqual(targeted(await old.poll()), []);
    assert.deepEqual((await old.command(scope, 'snapshot', {})).result.authority, lease);
    assert.deepEqual((await old.command(scope, 'action', choice)).result, { submissionId, status: 'applied' });

    await Promise.all(Array.from({ length: 30 }, async () => {
      assert.deepEqual(await connect().frame({ op: 'authenticate', token }), { op: 'authenticated' });
    }));
    const refused = await connect().frame({ op: 'authenticate', token });
    assert.equal(refused.closed, 1013, 'Room did not explicitly refuse the excess carrier');
    for (const wire of wires.slice(1)) wire.close();
    const pressureDeadline = performance.now() + 3000;
    while (wires.slice(1).some(wire => !wire.closed) && performance.now() < pressureDeadline) await wait(20);
    assert(wires.slice(1).every(wire => wire.closed), 'Room pressure sockets did not close');

    const restored = connect();
    assert.deepEqual(await restored.frame({ op: 'authenticate', token }), { op: 'authenticated' });
    const afterCursor = old.cursor;
    assert.deepEqual((await restored.command(scope, 'resume', { ...beacon, memberId, after: afterCursor })).result.projection.authority, lease);
    assert.equal((await old.command(scope, 'action', choice)).error, 'forbidden');
    assert.equal((await restored.command(scope, 'input', { ...lease, epoch: afterCursor.epoch, frame: 1, sampleTick: snapshot.tick, value: null })).error, 'stale');
    assert.deepEqual((await restored.command(scope, 'action', choice)).result, { submissionId, status: 'applied' });

    assert.deepEqual(await control.drain(scope), {});
    assert.deepEqual(await control.activate(scope), {});
    const resumed = connect();
    assert.deepEqual(await resumed.frame({ op: 'authenticate', token }), { op: 'authenticated' });
    const recovery = await resumed.command(scope, 'resume', { ...beacon, memberId, after: restored.cursor });
    assert.deepEqual(recovery.result.projection.authority, lease);
    assert.deepEqual((await resumed.command(scope, 'action', choice)).result, { submissionId, status: 'applied' });
    assert.deepEqual(await control.fixture(scope, 'effects'), [[submissionId, 'Probe:1']]);
    if (restart) {
      const prior = await control.fixture(scope, 'probe');
      const cursor = resumed.cursor;
      await restart();
      assert(resumed.closed, 'The previous process connection did not drop');
      const next = await control.fixture(scope, 'probe');
      assert.notEqual(next.startup, prior.startup);
      assert.equal(next.sentinel, sentinel);
      const start = performance.now();
      const replacement = connect();
      assert.deepEqual(await replacement.frame({ op: 'authenticate', token }), { op: 'authenticated' });
      const reply = await replacement.command(scope, 'resume', { ...beacon, memberId, after: cursor });
      assert.deepEqual(reply.result.projection.authority, lease);
      assert(replacement.cursor.epoch > cursor.epoch);
      const resumeMs = performance.now() - start;
      const frame = { ...lease, frame: 1, sampleTick: reply.tick, value: null };
      assert.equal((await replacement.command(scope, 'input', { ...frame, epoch: cursor.epoch })).error, 'stale');
      assert.deepEqual((await replacement.command(scope, 'input', { ...frame, epoch: reply.epoch })).result, {});
      assert.deepEqual((await replacement.command(scope, 'action', choice)).result, { submissionId, status: 'applied' });
      assert.deepEqual(await control.fixture(scope, 'effects'), [[submissionId, 'Probe:1']]);
      return { resumeMs, previousEpoch: cursor.epoch, resumedEpoch: replacement.cursor.epoch, effects: 1 };
    }
  } finally {
    for (const wire of wires) wire.close();
    await control.command(scope, 'close', {});
  }
}

export async function exerciseAlarms(control) {
  const created = await control.create();
  try {
    // No traffic to the room. The fixture records only invocations of onAlarm.
    await wait(3400);
    return compareAlarmSample(await control.fixture(created.scope, 'alarms'), created);
  } finally { await control.command(created.scope, 'close', {}); }
}

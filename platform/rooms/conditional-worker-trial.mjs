import { randomUUID } from 'node:crypto';
import { ROOM_VERSION, canonical, int } from '../room/protocol.mjs';

const scope = { projectId: 'bellwake', buildId: 'bellwake-2', roomId: 'recovery' };
const selection = { gameId: 'bellwake', definitionVersion: '2' };
const graceMs = 15_000;
const ioMs = 2_000;
const trialMs = 30_000;
const pulses = 5;
const request = (op, data = {}) => ({ version: ROOM_VERSION, scope, op, data });
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

function requireThat(condition, label) {
  if (!condition) throw new Error(label);
}

function budget(deadline) {
  const ms = Math.min(ioMs, Math.ceil(deadline - performance.now()));
  requireThat(ms > 0, 'Trial deadline elapsed');
  return ms;
}

function decode(text, label) {
  try { return JSON.parse(text); }
  catch { throw new Error(`${label}: invalid JSON`); }
}

function endpoint({ url, token, playerToken }) {
  let base;
  try { base = new URL(url); }
  catch { throw new Error('Invalid worker endpoint'); }
  requireThat(base.protocol === 'http:' && base.hostname === '127.0.0.1' && base.port &&
    base.pathname === '/' && !base.username && !base.password && !base.search && !base.hash &&
    [token, playerToken].every(value => typeof value === 'string' && value.length > 0 && !/\s/.test(value)),
  'Workers require authenticated IPv4 loopback endpoints');
  const socket = new URL('/play', base);
  socket.protocol = 'ws:';
  return { base, socket, token, playerToken };
}

async function control(worker, op, data, deadline, expected = 200) {
  const status = op === 'status';
  const header = { Authorization: `Bearer ${worker.token}` };
  const signal = AbortSignal.timeout(budget(deadline));
  let response;
  let text;
  try {
    response = await fetch(new URL(status ? '/status' : '/control', worker.base), {
      method: status ? 'GET' : 'POST',
      headers: status ? header : { ...header, 'Content-Type': 'application/json' },
      body: status ? undefined : JSON.stringify({ op, data }),
      signal,
      redirect: 'error',
    });
    if (response.status === 200 && expected === 200) text = await response.text();
    else await response.body?.cancel();
  } catch { throw new Error(`${op}: worker HTTP exchange failed`); }
  requireThat(response.status === expected, `${op}: unexpected worker HTTP status`);
  if (expected === 200) return decode(text, op);
}

function wakeOf(value) {
  requireThat(value && Object.keys(value).length === 1 && (value.wake === null || int(value.wake)), 'Invalid worker wake');
  return value.wake;
}

// Arm listeners before each send. A reply and a close are distinct evidence;
// a socket error or a timeout cannot stand in for either.
function socketStep(socket, expected, deadline, label, send, closeCode) {
  const ms = budget(deadline);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error(`${label}: socket deadline elapsed`)), ms);
    function finish(error, value) {
      clearTimeout(timer);
      socket.removeEventListener('open', opened);
      socket.removeEventListener('message', message);
      socket.removeEventListener('close', closed);
      if (error) reject(error);
      else resolve(value);
    }
    function opened() { finish(); }
    function message(event) {
      if (expected === 'message' && typeof event.data === 'string') finish(null, event.data);
      else finish(new Error(`${label}: unexpected WebSocket reply`));
    }
    function closed(event) {
      if (expected === 'close' && (closeCode === undefined || event.code === closeCode)) finish();
      else finish(new Error(`${label}: unexpected WebSocket closure`));
    }
    if (expected === 'open') socket.addEventListener('open', opened);
    socket.addEventListener('message', message);
    socket.addEventListener('close', closed);
    try { send?.(); }
    catch { finish(new Error(`${label}: WebSocket send failed`)); }
  });
}

async function connect(worker, principal, expiresAtMs, sockets, deadline) {
  budget(deadline);
  let socket;
  try { socket = new WebSocket(worker.socket); }
  catch { throw new Error('WebSocket construction failed'); }
  sockets.push(socket);
  await socketStep(socket, 'open', deadline, 'Connect');
  const ready = await exchange(socket, { token: worker.playerToken, principal, expiresAtMs }, deadline, 'Authenticate');
  requireThat(ready?.ready === true && Object.keys(ready).length === 1, 'Worker did not acknowledge WebSocket authentication');
  return socket;
}

async function exchange(socket, data, deadline, label = data.op) {
  requireThat(socket.readyState === WebSocket.OPEN, `${label}: WebSocket is not open`);
  const text = await socketStep(socket, 'message', deadline, label, () => socket.send(JSON.stringify(data)));
  return decode(text, label);
}

async function closeSocket(socket, deadline, code) {
  if (socket.readyState === WebSocket.CLOSED) return;
  await socketStep(socket, 'close', deadline, 'Release', () => {
    if (socket.readyState < WebSocket.CLOSING) socket.close(1000);
  }, code);
}

function successful(messages, label, empty = false) {
  requireThat(Array.isArray(messages) && (empty || messages.length > 0) &&
    messages.every(message => message && Object.hasOwn(message, 'result') && !Object.hasOwn(message, 'error')),
  `${label}: missing successful Room messages`);
  return messages.at(-1);
}

export async function exerciseWorkers({ leaders, store, expiresAtMs }) {
  requireThat(Array.isArray(leaders) && leaders.length === 2 && leaders.every(Boolean), 'Expected two running workers');
  const [first, next] = leaders.map(endpoint);
  requireThat(first.base.origin !== next.base.origin &&
    new Set([first.token, first.playerToken, next.token, next.playerToken]).size === 4,
  'Workers must have distinct endpoints and tokens');
  requireThat(int(expiresAtMs) && expiresAtMs > Date.now() + trialMs, 'Worker grant does not cover the bounded trial');
  const deadline = performance.now() + trialMs;
  const sockets = [];
  const baseline = store.metrics();
  const writes = () => store.metrics().writes;
  let complete = false;

  try {
    requireThat(baseline.writes === 0, 'Trial object fixture is not fresh');
    const initial = await control(first, 'acquire', {}, deadline);
    requireThat(initial?.acquired === true && writes() === 1, 'Initial acquire did not commit exactly once');
    await control(first, 'create', {}, deadline);
    requireThat(writes() === 2, 'Room creation did not commit exactly once');

    const malformed = new WebSocket(first.socket);
    sockets.push(malformed);
    await socketStep(malformed, 'open', deadline, 'Invalid greeting');
    await socketStep(malformed, 'close', deadline, 'Invalid greeting', () => malformed.send('{'), 1008);
    await control(first, 'status', undefined, deadline);
    requireThat(writes() === 2, 'Invalid greeting disturbed authority');

    const principal = randomUUID();
    const admission = await control(first, 'admit', { principal, expiresAtMs }, deadline);
    requireThat(typeof admission === 'string' && admission.length > 0, 'Missing participant admission');
    const player = await connect(first, principal, expiresAtMs, sockets, deadline);
    const { result: joined } = successful(await exchange(player, request('join', { ...selection, admission }), deadline), 'Join');
    const { memberId } = joined;
    requireThat(typeof memberId === 'string' && memberId.length > 0, 'Missing joined member');
    const offered = await control(first, 'offer', { memberId, seatId: 'amber', expiresAtMs }, deadline);
    const { result: offer } = successful(offered, 'Offer');
    requireThat(typeof offer.offerId === 'string' && offer.offerId.length > 0, 'Missing seat offer');
    const { result: lease } = successful(await exchange(player, request('claim', { offerId: offer.offerId }), deadline), 'Claim');
    requireThat(lease.seatId === 'amber' && int(lease.generation, 1), 'Amber seat was not granted');

    // Keep a separate live carrier on the prior owner; interruption must not be
    // confined to the one socket whose action had an uncertain result.
    const spectator = await connect(first, randomUUID(), expiresAtMs, sockets, deadline);
    const observed = successful(await exchange(player, request('observe'), deadline), 'Observe');
    const { result: projection } = observed;
    const board = projection.public;
    requireThat(board?.turns === 0 && board.chart?.length === 25 && board.ships?.length === 2 &&
      int(projection.revision, 1) && Array.isArray(projection.choices) && projection.deadlineMs === null &&
      canonical(projection.authority) === canonical(lease), 'Initial Bellwake decision was not actionable');
    const origin = board.ships[0];
    const choice = projection.choices.find(({ kind, destination }) => kind === 'sail' && int(destination) && destination < 25 &&
      Math.abs(destination % 5 - origin % 5) + Math.abs(Math.floor(destination / 5) - Math.floor(origin / 5)) === 1);
    requireThat(choice && board.chart[choice.destination] === -1, 'No one-step sail in approved public choices');
    const action = request('action', { ...lease, revision: projection.revision, key: randomUUID(), choice });
    const expectedBoard = canonical({
      chart: board.chart.map((cell, index) => index === choice.destination ? 0 : cell),
      ships: [choice.destination, board.ships[1]],
      turns: 1,
    });

    const idleWake = wakeOf(await control(first, 'status', undefined, deadline));
    requireThat(idleWake !== null && idleWake > Date.now(), 'Room wake was already due before idle pulses');
    const beforePulses = writes();
    for (let i = 0; i < pulses; i++) {
      await wait(2);
      requireThat(wakeOf(await control(first, 'pulse', {}, deadline)) === idleWake, 'Idle pulse changed the durable wake');
    }
    const pulseWrites = writes() - beforePulses;
    requireThat(pulseWrites === 0, 'Idle pulses wrote the conditional object');
    const beforeAction = successful(await exchange(player, request('snapshot'), deadline), 'Pre-cut snapshot');
    const pulseTicks = beforeAction.tick - observed.tick;
    requireThat(int(observed.tick) && int(beforeAction.tick) && pulseTicks >= pulses &&
      canonical(beforeAction.result.public) === canonical(board), 'Pulses did not advance the live clock without changing the board');
    requireThat(Date.now() < expiresAtMs, 'Participant grant expired before cut');

    const beforeCut = writes();
    const cutStartedAt = Date.now();
    const cutStart = performance.now();
    const recoveryDeadline = Math.min(deadline, cutStart + graceMs);
    store.failNext('after');
    await Promise.all([
      socketStep(spectator, 'close', recoveryDeadline, 'Spectator interruption', undefined, 4000),
      socketStep(player, 'close', recoveryDeadline, 'Unacknowledged action', () => player.send(JSON.stringify(action)), 4000),
    ]);
    const interruptionMs = performance.now() - cutStart;
    const cutEndedAt = Date.now();
    const lostAckWrites = writes() - beforeCut;
    requireThat(lostAckWrites === 1, 'Lost acknowledgment did not leave one committed action');

    const takeoverStart = performance.now();
    const successor = await control(next, 'acquire', {}, recoveryDeadline);
    const takeoverMs = performance.now() - takeoverStart;
    const acquired = writes();
    const takeoverWrites = acquired - beforeCut - lostAckWrites;
    requireThat(successor?.acquired === true && takeoverWrites > 0, 'Successor did not acquire the conditional object');
    await control(first, 'status', undefined, recoveryDeadline, 503);
    requireThat(writes() === acquired, 'Superseded worker changed the conditional object');
    const pendingWake = wakeOf(await control(next, 'status', undefined, recoveryDeadline));
    requireThat(pendingWake !== null && pendingWake >= cutStartedAt && pendingWake <= cutEndedAt + 1,
      'Successor did not retain the committed action wake');
    const wakeDelay = pendingWake - Date.now();
    if (wakeDelay > 0) await wait(wakeDelay);
    requireThat(wakeOf(await control(next, 'pulse', {}, recoveryDeadline)) === pendingWake && writes() === acquired,
      'Pulse consumed or postponed the action wake');
    const cleanupWake = wakeOf(await control(next, 'alarm', {}, recoveryDeadline));
    const alarmWrites = writes() - acquired;
    requireThat(cleanupWake !== null && cleanupWake > pendingWake && alarmWrites === 1,
      'Alarm did not settle and consume the action wake exactly once');
    requireThat(wakeOf(await control(next, 'alarm', {}, recoveryDeadline)) === cleanupWake &&
      writes() === acquired + alarmWrites, 'Repeated alarm reprocessed the action wake');

    const restored = await connect(next, principal, expiresAtMs, sockets, recoveryDeadline);
    const after = { epoch: beforeAction.epoch, sequence: beforeAction.sequence };
    requireThat(int(after.epoch, 1) && int(after.sequence, 1), 'Missing pre-cut delivery cursor');
    const resumed = await exchange(restored, request('resume', { ...selection, memberId, after }), recoveryDeadline);
    const resumeReply = successful(resumed, 'Resume');
    const recoveryMs = performance.now() - cutStart;
    const { result: recovered } = resumeReply;
    requireThat(recoveryMs < graceMs && Date.now() < expiresAtMs && recovered.memberId === memberId &&
      resumeReply.epoch > after.epoch && resumeReply.sequence > after.sequence &&
      canonical(recovered.projection.authority) === canonical(lease), 'Amber seat was not resumed within grace');
    requireThat(canonical(recovered.projection.public) === expectedBoard, 'Recovered board is not the exact committed sail');
    const outcomes = resumed.slice(0, -1).filter(({ result }) => result.name === 'outcome');
    requireThat(outcomes.length === 1, 'Resume did not deliver exactly one action outcome');
    const receipt = outcomes[0].result.value;
    requireThat(receipt?.status === 'applied' && typeof receipt.submissionId === 'string' && receipt.submissionId.length > 0,
      'Recovered action outcome was not applied');
    const replay = successful(await exchange(restored, action, deadline), 'Exact action replay');
    requireThat(canonical(replay.result) === canonical(receipt), 'Exact action replay did not return the delivered receipt');
    const polled = await exchange(restored, { op: 'poll' }, deadline);
    successful(polled, 'Poll after replay', true);
    requireThat(polled.every(({ result }) => result.name !== 'outcome'), 'Action outcome was delivered twice');
    const verified = successful(await exchange(restored, request('snapshot'), deadline), 'Post-replay snapshot');
    requireThat(canonical(verified.result.public) === expectedBoard && canonical(verified.result.authority) === canonical(lease),
      'Replay changed the committed board or seat');

    const beforeRelease = writes();
    const releaseStartedAt = Date.now();
    const released = await exchange(restored, { op: 'disconnect' }, deadline);
    const releaseEndedAt = Date.now();
    requireThat(Array.isArray(released) && released.length === 0 && writes() === beforeRelease + 1,
      'Resumed carrier did not durably disconnect');
    await closeSocket(restored, deadline, 1000);
    const releaseWake = wakeOf(await control(next, 'status', undefined, deadline));
    requireThat(releaseWake !== null && releaseWake >= releaseStartedAt + graceMs &&
      releaseWake <= releaseEndedAt + graceMs && writes() === beforeRelease + 1, 'Disconnect did not retain the release grace deadline');
    requireThat(performance.now() < deadline && sockets.every(socket => socket.readyState === WebSocket.CLOSED),
      'Trial did not release all participant sockets within its deadline');

    const measured = store.metrics();
    requireThat(int(measured.writes, 1) && int(measured.reads, 1) && Array.isArray(measured.writeMs) &&
      measured.writeMs.length === measured.writes && measured.writeMs.every(ms => Number.isFinite(ms) && ms >= 0),
    'Invalid object fixture counters or write timings');
    const timings = measured.writeMs.toSorted((a, b) => a - b);
    complete = true;
    return {
      passed: true, interruptionObserved: true, ambiguousOwnerFenced: true, resumedWithinGrace: true,
      wakeRecovered: true, receiptReplayed: true, socketsReleased: true,
      pulses, pulseTicks, pulseWrites, lostAckWrites, takeoverWrites, alarmWrites,
      writes: measured.writes, reads: measured.reads, interruptionMs, takeoverMs, recoveryMs,
      writeP95Ms: timings[Math.ceil(0.95 * timings.length) - 1], maxWriteMs: timings.at(-1),
      turns: verified.result.public.turns, deliveredOutcomes: outcomes.length,
    };
  } finally {
    if (!complete) {
      // Preserve the primary failure while bounding cleanup on every socket
      // already opened by this driver. Never issue a second acquire or action.
      const cleanupDeadline = performance.now() + ioMs;
      await Promise.allSettled(sockets.map(socket => closeSocket(socket, cleanupDeadline)));
    }
  }
}

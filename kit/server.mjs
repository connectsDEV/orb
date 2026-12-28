import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { validateView } from './client.mjs';
import * as prover from './proof.mjs';

const asset = readFileSync(new URL('./client.mjs', import.meta.url));
const prefix = '/bagle/v1/';
const rules = 'plurality-7-v1';
const hex = /^[0-9a-f]{64}$/;
const roomIdPattern = /^[0-9a-f]{32}$/;
const meetingPattern = /^[1-9][0-9]{0,31}$/;
const gamePattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const proofSeats = [1, 2, 3, 5, 6, 7];
const roomIdleMs = 90_000;
const roomLifetimeMs = 30 * 60_000;
const proofLifetimeMs = 10 * 60_000;
const roomLimit = 32;
const meetingsLimit = 128;
const bodyLimit = 400_000; // Bounds the longest escaped legal observation list.
const makeToken = () => randomBytes(32).toString('hex');
const isSeat = (seat) => Number.isInteger(seat) && seat >= 1 && seat <= 7;
const isGeneration = (generation) => Number.isSafeInteger(generation) && generation > 0;
const isMeeting = (meetingId) => typeof meetingId === 'string' && meetingPattern.test(meetingId);
const isRevision = (revision) => Number.isSafeInteger(revision) && revision >= 0;
const isPoint = (seat, choice) => Number.isInteger(choice) && choice >= 0 && choice <= 7 && choice !== seat;
const signerUrl = (offer, key) => typeof offer?.[key] === 'string' ? { [key]: offer[key] } : {};
 const sameScope = (a, b) => a.turn === b.turn && a.meetingId === b.meetingId && a.revision === b.revision && a.deadline === b.deadline;
const olderMeeting = (id, latest) => id.length < latest.length || (id.length === latest.length && id < latest);
const choicePoint = (choiceId) => choiceId === 'skip' ? 0 : Number(choiceId.at(-1));

class RoomError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function requireThat(condition, status, message) {
  if (!condition) throw new RoomError(status, message);
}

async function readBody(req) {
  requireThat(req.headers['content-type']?.split(';', 1)[0].trim() === 'application/json', 400, 'Expected JSON.');
  let body = '';
  let overflow = false;
  req.setEncoding('utf8');
  for await (const chunk of req) {
    if (!overflow && body.length + chunk.length <= bodyLimit) body += chunk;
    else overflow = true;
  }
  requireThat(!overflow, 400, 'Command is too large.');
  let value;
  try {
    value = JSON.parse(body);
  } catch {
    throw new RoomError(400, 'Malformed JSON.');
  }
  requireThat(value && typeof value === 'object' && !Array.isArray(value), 400, 'Expected a command object.');
  return value;
}

function project(lease, fields) {
  return { seat: lease.seat, generation: lease.generation, ...fields };
}

function complete(decision, value) {
  clearTimeout(decision.timer);
  const resolve = decision.resolve;
  decision.resolve = null;
  decision.view = null;
  resolve?.(value);
}

export function createKit({ storePath, checkout, clock = Date.now } = {}) {
  const rooms = new Map();
  const closedRooms = new Set();
  const cleanup = new Set();
  const proofWork = new Set();
  let shutdown;
  let closing = false;

  function discard(handle) {
    const job = Promise.resolve().then(() => prover.discard(handle)).catch(() => {});
    cleanup.add(job);
    void job.then(() => cleanup.delete(job));
    return job;
  }

  function deactivate(room, seat, lease, reason) {
    seat.active = null;
    lease.inactiveReason = reason;
    if (lease.decision?.state === 'waiting') rejectDecision(lease, reason);
    if (lease.token) {
      if (seat.staleToken) room.guests.delete(seat.staleToken);
      seat.staleToken = lease.token;
    }
    if (lease.capability) consumeInvite(room, seat, lease);
  }

  function rejectDecision(lease, reason) {
    const decision = lease.decision;
    decision.state = 'rejected';
    decision.reason = reason;
    complete(decision, null);
  }

   function releaseSeal(seal) {
     seal.abandoned = true;
     if (seal.handle) {
       void discard(seal.handle);
       seal.handle = null;
     }
     if (seal.context && !seal.hash && checkout?.abandonSeal && seal.testnet)
       return trackProof(checkout.abandonSeal({ context: seal.context }));
   }
 
  function closeRoom(room) {
    rooms.delete(room.id);
    closedRooms.add(room.id);
    if (closedRooms.size > 256) closedRooms.delete(closedRooms.values().next().value);
    for (const seat of room.seats.values()) {
      if (seat.active) deactivate(room, seat, seat.active, 'closed');
    }
     for (const seal of room.seals.values()) if (!seal.abandoned) releaseSeal(seal);
    room.pending.clear();
    room.accepted.clear();
    room.seals.clear();
    room.guests.clear();
    room.invites.clear();
    room.spentInvites.clear();
  }

  function live(room, now = clock()) {
    return now - room.seen < roomIdleMs && now - room.born < roomLifetimeMs;
  }

  const sweep = setInterval(() => {
    const now = clock();
    for (const room of rooms.values()) {
      if (!live(room, now)) closeRoom(room);
      else {
        for (const entries of room.accepted.values()) {
          for (const entry of entries.values()) if (now >= entry.expires) entry.point = null;
        }
        for (const seal of room.seals.values()) {
           if (seal.handle && now >= seal.expires) releaseSeal(seal);
        }
      }
    }
  }, 1_000);
  sweep.unref();

  function requireRoom(id) {
    requireThat(typeof id === 'string' && roomIdPattern.test(id), 400, 'Malformed room ID.');
    const room = rooms.get(id);
    if (room && !live(room)) closeRoom(room);
    requireThat(!closedRooms.has(id), 409, 'Room has closed.');
    requireThat(room, 404, 'Room not found.');
    return room;
  }

  function authority(room, token, role) {
    requireThat(token, 401, 'Bearer required.');
    const host = token === room.token;
    const guest = room.guests.get(token);
    requireThat(host || guest, 401, 'Invalid bearer.');
    requireThat(role === 'either' || (host ? role === 'host' : role === 'guest'), 403, 'Wrong bearer scope.');
    if (host) room.seen = clock();
    return guest;
  }

  function ensureGuest(room, lease) {
    requireThat(room.seats.get(lease.seat).active === lease, 409, 'Seat lease is no longer active.');
  }

  function hostSeat(room, { seat, generation }, { active = true } = {}) {
    requireThat(isSeat(seat) && isGeneration(generation), 400, 'Malformed seat scope.');
    const slot = room.seats.get(seat);
    requireThat(slot && (active ? slot.active?.generation === generation : slot.generation === generation),
      409, 'Seat lease is no longer active.');
    return slot;
  }

  function roomMode(mode) {
    requireThat(['free', 'local', 'testnet'].includes(mode), 400, 'Unknown room mode.');
    if (mode !== 'free') requireThat(prover.available(), 409, 'Local proof parameters or prover are unavailable.');
    if (mode === 'testnet') {
      requireThat(checkout?.contractId && checkout.networkPassphrase && typeof checkout.offerSeal === 'function' &&
         typeof checkout.sealHash === 'function' &&
         typeof checkout.offerCertificate === 'function',
        409, 'Testnet certificate checkout is unavailable.');
    }
  }

  function openRoom({ gameId, rules: requestedRules, mode = 'free' }) {
    requireThat(typeof gameId === 'string' && gamePattern.test(gameId) && requestedRules === rules, 400, 'Invalid game or rules ID.');
    roomMode(mode);
    const now = clock();
    for (const room of rooms.values()) if (!live(room, now)) closeRoom(room);
    requireThat(rooms.size < roomLimit, 429, 'All rooms are busy.');
    const room = {
      id: randomBytes(16).toString('hex'), token: makeToken(), gameId, mode,
      seen: now, born: now, seats: new Map(), invites: new Map(), spentInvites: new Set(), guests: new Map(),
      pending: new Map(), accepted: new Map(), seals: new Map(),
    };
    rooms.set(room.id, room);
    return { roomId: room.id, token: room.token };
  }

  function offer(room, { seat, controller }) {
    requireThat(isSeat(seat) && ['policy', 'guest'].includes(controller), 400, 'Invalid seat or controller.');
    requireThat(room.mode === 'free' || seat !== 4, 403, 'Seat 4 must cast the final choice in a proof room.');
    let slot = room.seats.get(seat);
    if (!slot) {
      slot = { generation: 0, active: null, pending: null, last: null, staleToken: null, spentInvite: null, controller: null };
      room.seats.set(seat, slot);
    }
    requireThat(!slot.active && !slot.pending, 409, 'Seat already has a controller or unresolved effect.');
    const lease = { seat, generation: ++slot.generation, controller, decision: null, capability: null, token: null };
    slot.active = lease;
    slot.controller = lease;
    if (controller === 'guest') {
      lease.capability = makeToken();
      room.invites.set(lease.capability, lease);
    }
    return project(lease, { controller, capability: lease.capability });
  }

  function consumeInvite(room, slot, lease) {
    if (slot.spentInvite) room.spentInvites.delete(slot.spentInvite);
    slot.spentInvite = lease.capability;
    room.spentInvites.add(slot.spentInvite);
    room.invites.delete(lease.capability);
    lease.capability = null;
  }

  function join(room, { capability }) {
    requireThat(typeof capability === 'string' && hex.test(capability), 400, 'Malformed invite.');
    requireThat(!room.spentInvites.has(capability), 409, 'Invite is already claimed or no longer active.');
    const lease = room.invites.get(capability);
    requireThat(lease, 401, 'Invalid invite.');
    consumeInvite(room, room.seats.get(lease.seat), lease);
    lease.token = makeToken();
    room.guests.set(lease.token, lease);
    return project(lease, { token: lease.token });
  }

  function startDecision(room, body, res) {
    const { meetingId, revision, choices, observations, ttlMs } = body;
    const slot = hostSeat(room, body);
    const lease = slot.active;
    requireThat(isMeeting(meetingId) && isRevision(revision) && Number.isInteger(ttlMs) && ttlMs >= 1 && ttlMs <= 60_000,
      400, 'Invalid meeting, revision, or decision timeout.');
    try {
      validateView({ seat: lease.seat, choices, observations });
    } catch (error) {
      throw new RoomError(400, error.message);
    }
    requireThat(!slot.pending && !room.seals.has(meetingId), 409, 'Unresolved effect or sealed meeting.');
    const last = slot.last;
     requireThat(room.mode === 'free' || lease.decision?.state !== 'accepted', 409, 'A proof lease covers one accepted ballot.');
     if (last) {
       requireThat(!olderMeeting(meetingId, last.meetingId), 409, 'Stale meeting.');
       if (meetingId === last.meetingId) {
         const freshController = lease.generation !== last.generation;
         const sameView = revision === last.revision && (last.rejected || freshController);
         requireThat(!last.accepted && (sameView || revision > last.revision), 409, 'Stale decision revision.');
       }
     }
    if (room.mode !== 'free' && !room.accepted.has(meetingId)) {
      requireThat(room.accepted.size < meetingsLimit, 429, 'Too many unsealed meetings.');
      room.accepted.set(meetingId, new Map());
    }
    if (lease.decision?.state === 'waiting') rejectDecision(lease, 'superseded');
    const deadline = clock() + ttlMs;
     // Even with the same revision and millisecond deadline, a rejected turn cannot be replayed.
     const turn = (last?.turn ?? 0) + 1;
     const view = project(lease, { meetingId, revision, deadline, turn, choices, observations });
     const decision = { view, meetingId, revision, deadline, turn, state: 'waiting', resolve: null, submissionId: null };
     slot.last = { meetingId, revision, turn, generation: lease.generation, accepted: false, rejected: false };
    lease.decision = decision;
    decision.timer = setTimeout(() => rejectDecision(lease, 'timeout'), ttlMs);
    decision.timer.unref();
    if (lease.controller === 'policy') return { view };
    return new Promise((resolve) => {
      decision.resolve = (value) => {
        res.off('close', disconnected);
        resolve(value);
      };
      function disconnected() {
        if (decision.state === 'waiting') rejectDecision(lease, 'disconnected');
      }
      res.once('close', disconnected);
      if (res.destroyed) disconnected();
    });
  }

  function decisionStatus(room, lease, withView = false) {
    const decision = lease.decision;
    if (!decision) return project(lease, lease.inactiveReason
      ? { status: 'rejected', reason: lease.inactiveReason }
       : { status: 'idle', ...(!withView && lease.controller === 'guest' && { claimed: Boolean(lease.token) }) });
    if (decision.state === 'waiting') {
      if (clock() >= decision.deadline) rejectDecision(lease, 'timeout');
      else if (withView) return decision.view;
      else return project(lease, { status: 'waiting', meetingId: decision.meetingId, revision: decision.revision, deadline: decision.deadline });
    }
    const { meetingId, revision, deadline, submissionId, state: status, reason } = decision;
    const result = project(lease, { meetingId, revision, deadline, status });
    if (submissionId) result.submissionId = submissionId;
    if (reason) result.reason = reason;
    const seal = room.seals.get(meetingId);
    if (status === 'accepted' && seal?.published) {
      result.commitment = seal.commitments[proofSeats.indexOf(lease.seat)];
      result.context = seal.context;
       if (seal.hash) result.sealHash = seal.hash;
    }
    return result;
  }

  function propose(room, body, guest) {
    const { choiceId } = body;
    requireThat(isSeat(body.seat) && isGeneration(body.generation) && isMeeting(body.meetingId) &&
      isRevision(body.revision) && Number.isSafeInteger(body.deadline) && (typeof choiceId === 'string' || (!guest && choiceId === null)),
      400, 'Malformed proposal.');
    if (guest) {
      requireThat(guest.seat === body.seat, 403, 'Wrong seat scope.');
      requireThat(guest.generation === body.generation, 409, 'Stale seat generation.');
      ensureGuest(room, guest);
    }
    const slot = hostSeat(room, body);
    const lease = slot.active;
    requireThat(guest || lease.controller === 'policy', 403, 'Only the guest may propose for this lease.');
    const decision = lease.decision;
    requireThat(decision?.state === 'waiting' && sameScope(decision, body), 409, 'Stale or duplicate decision.');
    if (clock() >= decision.deadline) {
      rejectDecision(lease, 'timeout');
      throw new RoomError(409, 'Decision expired.');
    }
    if (choiceId === null) {
      rejectDecision(lease, 'declined');
      return null;
    }
    requireThat(decision.view.choices.includes(choiceId), 400, 'Choice is not in the observed seat view.');
    const { meetingId, revision, deadline } = decision;
    const submission = project(lease, { submissionId: makeToken(), choiceId, meetingId, revision, deadline });
    decision.submissionId = submission.submissionId;
    decision.state = 'pending';
    slot.pending = submission.submissionId;
    room.pending.set(submission.submissionId, { lease, slot, submission });
    complete(decision, submission);
    return guest ? { status: 'pending', submissionId: submission.submissionId } : submission;
  }

  function acknowledge(room, { submissionId, accepted }) {
    requireThat(typeof submissionId === 'string' && hex.test(submissionId) && typeof accepted === 'boolean', 400, 'Malformed effect acknowledgment.');
    const pending = room.pending.get(submissionId);
    requireThat(pending, 409, 'No unresolved effect for this submission.');
    const { lease, slot, submission } = pending;
    if (accepted && room.mode !== 'free') {
      room.accepted.get(submission.meetingId).set(lease.seat, {
        point: choicePoint(submission.choiceId), expires: clock() + proofLifetimeMs,
      });
    }
    room.pending.delete(submissionId);
    slot.pending = null;
    slot.last.accepted = accepted;
     slot.last.rejected = !accepted;
    lease.decision.state = accepted ? 'accepted' : 'rejected';
    if (!accepted) lease.decision.reason = 'game-rejected';
    return project(lease, { status: lease.decision.state, submissionId });
  }

  function proofScope(room, meetingId) {
    requireThat(room.mode !== 'free', 409, 'Free rooms do not seal or prove.');
    requireThat(isMeeting(meetingId), 400, 'Invalid meeting ID.');
    return { gameId: room.gameId, roomId: room.id, meetingId };
  }

  function ensureRoomOpen(room) {
    requireThat(requireRoom(room.id) === room, 409, 'Room has closed.');
  }

  async function sealMeeting(room, { meetingId, points }) {
    const scope = proofScope(room, meetingId);
    requireThat(points && typeof points === 'object' && !Array.isArray(points) && Object.keys(points).length === proofSeats.length &&
      proofSeats.every((seat) => Object.hasOwn(points, seat) && isPoint(seat, points[seat])), 400, 'Expected six legal first choices.');
    requireThat(!room.seals.has(meetingId), 409, 'This meeting already started sealing.');
    for (const slot of room.seats.values()) {
      requireThat(room.pending.get(slot.pending)?.submission.meetingId !== meetingId, 409, 'A submitted effect is still unknown.');
      const decision = slot.active?.decision;
      if (decision?.meetingId === meetingId && decision.state === 'waiting' && clock() >= decision.deadline) {
        rejectDecision(slot.active, 'timeout');
      }
      requireThat(decision?.meetingId !== meetingId || decision.state !== 'waiting', 409, 'A decision is still open.');
    }
    for (const [seat, accepted] of room.accepted.get(meetingId) ?? []) {
      requireThat(accepted.point !== null && accepted.expires > clock() && accepted.point === points[seat],
        409, 'First choices do not match an available acknowledged choice.');
    }
    requireThat(room.seals.size < meetingsLimit, 429, 'Too many seals.');
    const seal = { handle: null, published: false, expires: clock() + proofLifetimeMs };
    room.seals.set(meetingId, seal);
    room.accepted.delete(meetingId);
    const local = room.mode === 'local';
    let sealed;
    try {
      sealed = await prover.seal({
        ...scope, points, networkPassphrase: local ? 'local' : checkout.networkPassphrase,
        contractId: local ? 'local' : checkout.contractId,
      });
    } catch {
      throw new RoomError(409, 'Could not seal this meeting. No witness was retained.');
    }
    try {
      ensureRoomOpen(room);
      requireThat(!seal.abandoned && clock() < seal.expires, 409, 'This seal expired or was abandoned.');
      seal.handle = sealed.handle;
      const reference = { ...scope, commitments: sealed.commitments, context: sealed.context };
       seal.testnet = !local;
       seal.context = sealed.context;
      const signer = local ? {} : await checkout.offerSeal(reference);
      ensureRoomOpen(room);
      requireThat(!seal.abandoned && clock() < seal.expires, 409, 'This seal expired or was abandoned.');
       seal.commitments = sealed.commitments;
      seal.published = true;
      return { commitments: sealed.commitments, context: sealed.context, ...signerUrl(signer, 'signerUrl') };
    } catch (err) {
      seal.handle = null;
      await discard(sealed.handle);
      throw err;
    }
  }

  async function confirmMeeting(room, { meetingId }) {
    proofScope(room, meetingId);
    requireThat(room.mode === 'testnet', 409, 'This room does not use an on-chain seal.');
    const seal = room.seals.get(meetingId);
    requireThat(seal?.published && seal.handle && clock() < seal.expires, 409, 'The sealed witness is unavailable.');
     const hash = await checkout.sealHash({ context: seal.context });
     ensureRoomOpen(room);
     if (!seal.handle || clock() >= seal.expires || typeof hash !== 'string' || !hex.test(hash)) return { confirmed: false };
     seal.hash = hash;
     return { confirmed: true, hash };
  }

  async function abandonMeeting(room, { meetingId }) {
    proofScope(room, meetingId);
    const seal = room.seals.get(meetingId);
    if (seal) {
      requireThat(!seal.busy, 409, 'This proof is already in progress.');
       await releaseSeal(seal);
    } else {
      requireThat(room.seals.size < meetingsLimit, 429, 'Too many seals.');
      for (const { submission } of room.pending.values()) {
        requireThat(submission.meetingId !== meetingId, 409, 'A submitted effect is still unknown.');
      }
      for (const slot of room.seats.values()) {
        if (slot.active?.decision?.meetingId === meetingId && slot.active.decision.state === 'waiting') {
          rejectDecision(slot.active, 'abandoned');
        }
      }
      room.seals.set(meetingId, { abandoned: true });
    }
    room.accepted.delete(meetingId);
    return { ok: true };
  }

  function trackProof(job) {
    proofWork.add(job);
    const done = () => proofWork.delete(job);
    void job.then(done, done);
    return job;
  }

  async function proveMeeting(room, { meetingId, finalChoice, outcome }) {
    const scope = proofScope(room, meetingId);
    requireThat(typeof finalChoice === 'string' && (finalChoice === 'skip' || /^seat-[1-7]$/.test(finalChoice)) &&
      isPoint(4, choicePoint(finalChoice)) && Number.isInteger(outcome) && outcome >= 0 && outcome <= 7,
      400, 'Invalid final choice or outcome.');
    const seal = room.seals.get(meetingId);
    requireThat(seal?.published && seal.handle && !seal.busy && clock() < seal.expires, 409, 'The sealed witness is unavailable.');
    seal.busy = true;
    try {
      if (room.mode === 'testnet') {
         requireThat(seal.hash && await checkout.sealHash({ context: seal.context }) === seal.hash,
           409, 'The on-chain seal is not confirmed.');
        ensureRoomOpen(room);
        requireThat(seal.handle && clock() < seal.expires, 409, 'The sealed witness expired.');
      }
      const handle = seal.handle;
      seal.handle = null;
      let result;
      try {
        result = await prover.prove({ handle, finalChoice: choicePoint(finalChoice), outcome });
      } catch {
        throw new RoomError(409, 'The witness did not produce a proof for this verdict.');
      } finally {
        await discard(handle);
      }
      ensureRoomOpen(room);
      if (room.mode === 'testnet') {
        const certificate = await checkout.offerCertificate({ ...scope, context: seal.context, ...result });
        ensureRoomOpen(room);
        return { ...result, ...signerUrl(certificate, 'supporterUrl') };
      }
      return result;
    } finally {
      seal.busy = false;
    }
  }

  const routes = new Set(['offer', 'join', 'view', 'decide', 'propose', 'acknowledge', 'pending', 'status', 'revoke',
    'disconnect', 'heartbeat', 'seal', 'confirm-seal', 'prove', 'abandon', 'close']);
  async function command(room, token, route, body, res) {
    if (route === 'join') return join(room, body);
    const role = route === 'view' || route === 'disconnect' ? 'guest' : route === 'propose' ? 'either' : 'host';
    const guest = authority(room, token, role);
    switch (route) {
      case 'offer': return offer(room, body);
      case 'view':
        ensureGuest(room, guest);
        return decisionStatus(room, guest, true);
      case 'decide': return startDecision(room, body, res);
      case 'propose': return propose(room, body, guest);
      case 'acknowledge': return acknowledge(room, body);
      case 'pending': {
        const slot = hostSeat(room, body, { active: false });
        return room.pending.get(slot.pending)?.submission ?? null;
      }
      case 'status': return decisionStatus(room, hostSeat(room, body, { active: false }).controller);
      case 'disconnect': {
        ensureGuest(room, guest);
        deactivate(room, room.seats.get(guest.seat), guest, 'disconnected');
        break;
      }
      case 'revoke': {
        const slot = hostSeat(room, body);
        deactivate(room, slot, slot.active, 'revoked');
        break;
      }
      case 'seal': return trackProof(sealMeeting(room, body));
      case 'confirm-seal': return trackProof(confirmMeeting(room, body));
      case 'prove': return trackProof(proveMeeting(room, body));
      case 'abandon': return trackProof(abandonMeeting(room, body));
      case 'close': closeRoom(room); break;
      case 'heartbeat': break;
    }
    return { ok: true };
  }

  async function handle(req, res) {
    const url = URL.parse(req.url, 'http://127.0.0.1');
    if (!url) return false;
    if (url.pathname !== '/bagle/client.mjs' && !url.pathname.startsWith(prefix)) return false;
    const send = (status, value) => {
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(value));
      }
    };
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
    try {
      const host = req.headers.host;
      const port = req.socket.localPort;
      requireThat(req.url.startsWith('/') && !req.url.startsWith('//') &&
        (host === `127.0.0.1:${port}` || host === `localhost:${port}`) &&
        ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) &&
        (req.headers.origin === undefined || req.headers.origin === `http://${host}`) &&
        !['cross-site', 'same-site'].includes(req.headers['sec-fetch-site']), 403, 'This room is same-origin and loopback only.');
      if (url.pathname === '/bagle/client.mjs') {
        requireThat(req.method === 'GET', 400, 'Expected GET.');
        res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
        res.end(asset);
        return true;
      }
      requireThat(!closing, 409, 'Kit has closed.');
      const route = url.pathname.slice(prefix.length);
      if (route === 'quote' || route === 'submit' || route.startsWith('orders/')) {
        requireThat(typeof checkout?.handle === 'function', 404, 'Checkout is unavailable.');
        if (await checkout.handle(req, res, { storePath })) return true;
        throw new RoomError(404, 'Unknown checkout command.');
      }
      requireThat(route === 'rooms' || routes.has(route), 404, 'Unknown room command.');
      const view = route === 'view';
      requireThat(req.method === (view ? 'GET' : 'POST'), 400, view ? 'Expected GET.' : 'Expected POST.');
      const body = view ? { roomId: url.searchParams.get('roomId') } : await readBody(req);
      requireThat(!closing, 409, 'Kit has closed.');
      if (route === 'rooms') send(201, openRoom(body));
      else {
        const token = req.headers.authorization?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
        const room = requireRoom(body.roomId);
        send(200, await command(room, token, route, body, res));
      }
    } catch (error) {
      if (error instanceof RoomError) send(error.status, { error: error.message });
      else if (!res.headersSent) send(500, { error: 'Kit operation failed.' });
      else res.destroy();
    }
    return true;
  }

  return {
    handle,
    close() {
      return shutdown ??= (async () => {
        closing = true;
        clearInterval(sweep);
        for (const room of rooms.values()) closeRoom(room);
        await Promise.allSettled(proofWork);
        await Promise.all(cleanup);
        await checkout?.close?.();
      })();
    },
  };
}

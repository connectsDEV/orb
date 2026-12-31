import { randomBytes } from 'node:crypto';
import { gameDefinition } from '../room/definition.mjs';
import { Room, envelope, newState } from '../room/room.mjs';
import { RoomError, authorityValid, check, errorCodes, fields, id, int, scopeEqual } from '../room/protocol.mjs';
import { openDurableJournal } from './sqlite.mjs';

export function failure(error, now = Date.now()) {
  const code = error instanceof RoomError && errorCodes.has(error.code) ? error.code : 'unavailable';
  return envelope(now, 0, null, { error: code });
}

export function validGrant(grant, now) {
  return fields(grant, ['role', 'principal', 'expiresAtMs']) &&
    ['host', 'participant', 'game'].includes(grant.role) && /^[A-Za-z0-9_.:-]{1,128}$/.test(grant.principal) &&
    typeof grant.principal === 'string' && int(grant.expiresAtMs) && grant.expiresAtMs > now;
}

export function carrier(saved, scope, now = Date.now()) {
  if (!fields(saved, ['grant', 'memberId', 'epoch', 'authority', 'lastFrame']) ||
    !validGrant(saved.grant, -1) || saved.grant.role !== 'participant' ||
    !(saved.memberId === null ? saved.epoch === 0 : id(saved.memberId) && int(saved.epoch, 1)) ||
    !(saved.authority === null || authorityValid(saved.authority)) || !int(saved.lastFrame, -1)) return null;
  const expired = saved.grant.expiresAtMs <= now;
  return { ...saved, context: saved.grant, scope: saved.memberId ? scope : null, fenced: expired,
    ...(expired && { disconnectedAt: saved.grant.expiresAtMs }) };
}

function graceStart(room, member, at, expiresAtMs) {
  return Math.min(at, member.lastSeen + room.idleMs, expiresAtMs);
}

export class DurableRoom {
  #tail = Promise.resolve();
  #queued = 0;
  #prepared;
  #room;
  #poisoned = false;

  constructor({ scope, storage, openGame, sockets, graceMs, idleMs, exchangeTimeoutMs, maxQueue, onStorageFailure,
    wallClock = Date.now, openJournal = openDurableJournal, conditionalRoom = false }) {
    Object.assign(this, { scope, storage, openGame, sockets, graceMs, idleMs, exchangeTimeoutMs, maxQueue, onStorageFailure,
      wallClock, openJournal, conditionalRoom });
  }

  order(work, limited = true) {
    if (limited && this.#queued >= this.maxQueue) return Promise.reject(new RoomError('unavailable'));
    this.#queued++;
    const job = this.#tail.then(() => {
      check(!this.#poisoned, 'unavailable');
      return work();
    }).finally(() => { this.#queued--; });
    this.#tail = job.catch(() => {});
    return job;
  }

  async open(creating = false, recovered = []) {
    check(!this.#poisoned, 'unavailable');
    if (!this.#prepared) {
      if (!creating && !this.storage.sql.exec("SELECT 1 FROM sqlite_schema WHERE name = 'rooms'").next().value) return null;
      const { definition: game, nextWake, clock = Date.now, control, onAlarm, assertCurrent, needsReconciliation } =
        await this.openGame(this.scope);
      check(typeof nextWake === 'function' && typeof clock === 'function', 'unavailable');
      const definition = gameDefinition(game);
      check(definition.public.projectId === this.scope.projectId && definition.public.buildId === this.scope.buildId, 'unsupported_game');
      const store = this.openJournal(this.storage, () => {
        this.#poisoned = true;
        this.onStorageFailure?.();
      }, assertCurrent);
      this.#prepared = { definition, store, clock, nextWake, control, onAlarm, assertCurrent, needsReconciliation,
        graceMs: this.graceMs, idleMs: this.idleMs, exchangeTimeoutMs: this.exchangeTimeoutMs };
    }
    this.#prepared.assertCurrent?.();
    if (this.#room) return this.#room;
    const { store, definition } = this.#prepared;
    const snapshot = store.load(this.scope);
    if (!snapshot) return null;
    check(snapshot.state.definitionStamp === definition.stamp, 'unsupported_game');
    const room = new Room(snapshot, definition, this.#prepared);
    if (this.conditionalRoom) {
      const takeover = room.nextTime();
      for (const member of room.state.members.values()) if (member.disconnectedAt === null) {
        check(int(member.grantExpiresAtMs), 'unavailable');
        // This owner cannot recover the old carrier. Do not start the grace
        // period before takeover unless the old carrier had already expired.
        member.disconnectedAt = graceStart(room, member, takeover, member.grantExpiresAtMs);
      }
    }
    const links = snapshot.state.draining ? [] : recovered;
    if (!snapshot.state.draining) for (const { link } of this.sockets.values()) if (link?.memberId) links.push(link);
    await room.restore(links);
    this.#room = room;
    return room;
  }

  async start(recovered) { await this.open(false, recovered); await this.schedule(); }

  async create(data) {
    check(!(await this.open(true)), 'conflict');
    const { definition, clock } = this.#prepared;
    check(data.gameId === definition.public.gameId && data.definitionVersion === definition.public.definitionVersion, 'unsupported_game');
    const state = newState(this.scope, definition);
    state.admissions = new Map();
    const time = clock();
    check(int(time), 'unavailable');
    const room = new Room({ state, tick: 0, time }, definition, this.#prepared);
    const result = await room.create();
    this.#room = room;
    await this.schedule();
    return envelope(room.time, room.tick, this.scope, { result });
  }

  async existing() {
    const room = await this.open();
    check(room, 'forbidden');
    return room;
  }

  async admit({ principal, expiresAtMs }) {
    const room = await this.existing();
    check(!room.state.closed, 'closed');
    check(!room.state.draining, 'unavailable');
    const now = room.nextTime();
    check(expiresAtMs > now, 'expired');
    room.expireAdmission(now);
    check(room.admissions.size < 256, 'unavailable');
    const admission = randomBytes(32).toString('base64url');
    room.admissions.set(room.store.fingerprint(admission), { principal, expiresAtMs });
    room.save();
    return admission;
  }

  async command(link, request) {
    const now = this.wallClock();
    check(link.context.expiresAtMs > now && scopeEqual(request.scope, this.scope), 'forbidden');
    const room = await this.existing();
    check(!link.fenced || room.state.closed, 'forbidden');
    if (room.state.draining) check(['acknowledge', 'revoke', 'close'].includes(request.op), 'unavailable');
    if (request.op === 'join') check(room.state.members.size < 256, 'unavailable');
    try {
      if (this.conditionalRoom) this.#expireSockets(room, now);
      const replies = await room.command(link, request);
      if (this.conditionalRoom && (request.op === 'join' || request.op === 'resume') && !replies.at(-1).error) {
        room.state.members.get(link.memberId).grantExpiresAtMs = link.context.expiresAtMs;
        room.save();
      }
      return replies;
    } finally { await this.schedule(); }
  }

  async poll(link) {
    const room = await this.existing();
    const now = this.wallClock();
    check(link.context.expiresAtMs > now, 'forbidden');
    try {
      if (this.conditionalRoom) this.#expireSockets(room, now);
      return await room.poll(link);
    } finally { await this.schedule(); }
  }

  attachment(link) {
    const member = this.#room?.state.members.get(link.memberId);
    const live = this.#room?.members.get(link.memberId);
    if (!member || live?.connection !== link) return null;
    return { grant: link.context, memberId: link.memberId, epoch: member.epoch,
      authority: member.authority, lastFrame: live.lastFrame };
  }

  detach(room, link, expiresAtMs = Infinity) {
    if (!link || room?.members.get(link.memberId)?.connection !== link) return;
    const member = room.state.members.get(link.memberId);
    room.detach(link.memberId, graceStart(room, member, room.nextTime(), expiresAtMs));
  }

  async disconnect(link, expiresAtMs) {
    this.detach(await this.open(), link, expiresAtMs <= this.wallClock() ? expiresAtMs : Infinity);
    await this.schedule();
  }

  async drain(value) {
    const room = await this.existing();
    check(!room.state.closed, 'closed');
    if (value) {
      if (!room.state.draining) {
        room.state.draining = true;
        room.save();
        for (const socket of this.sockets.values()) {
          if (socket.link && room.members.get(socket.link.memberId)?.connection === socket.link) room.detach(socket.link.memberId);
          socket.close(1012, 'Room draining');
        }
      }
      await room.settleClock();
      await room.checkpoint();
    } else if (room.state.draining) {
      await room.settleClock();
      room.state.draining = false;
      room.save();
    }
    await this.schedule();
  }

  async fixture(data) {
    const room = await this.existing();
    check(this.#prepared.control, 'forbidden');
    return this.#prepared.control(data, room);
  }

  #expireSockets(room, now) {
    for (const [id, socket] of this.sockets) if (socket.expiresAtMs <= now) {
      this.detach(room, socket.link, socket.expiresAtMs);
      this.sockets.delete(id);
      socket.close(1008, 'Authorization expired');
    }
  }

  async alarm() {
    const room = await this.open();
    if (!room) return;
    this.#expireSockets(room, this.wallClock());
    await room.settleClock(true);
    await this.#prepared.onAlarm?.({ tick: room.tick, serverTimeMs: room.time }, room);
    await this.schedule(true);
  }

  async schedule(processedAlarm = false) {
    check(!this.#poisoned, 'unavailable');
    const room = this.#room;
    if (!room) return;
    const now = this.wallClock();
    let deadline = Infinity;
    for (const socket of this.sockets.values()) deadline = Math.min(deadline, socket.expiresAtMs);
    if (room.needsCleanup()) deadline = Math.min(deadline, now + 1000);
    // Closed rooms may still owe a terminal lookup, but never a simulation tick.
    if (this.#prepared.needsReconciliation?.()) deadline = Math.min(deadline, now + 1);
    if (!room.state.closed) {
      if (this.#prepared.clock === this.wallClock) {
        for (const member of room.state.members.values()) {
          deadline = Math.min(deadline, member.disconnectedAt === null ? member.lastSeen + room.idleMs : member.disconnectedAt + room.graceMs);
        }
      }
      const wake = await this.#prepared.nextWake({ tick: room.tick, serverTimeMs: room.time });
      check(wake === null || int(wake), 'unavailable');
      if (wake !== null) deadline = Math.min(deadline, wake);
    }
    const alarm = await this.storage.getAlarm();
    // The conditional object owns the wake until its alarm operation runs.
    // Do not keep moving an already-due wake past commands or takeover.
    if (this.conditionalRoom && !processedAlarm && alarm !== null && alarm <= now) return;
    const at = deadline === Infinity ? null : Math.max(now + 1, deadline);
    const { store } = this.#prepared;
    if (store.syncAlarm) {
      // Journal writes and alarm changes share the same owner and failure fence.
      store.syncAlarm(alarm, at);
    } else if (alarm !== at) {
      if (at === null) await this.storage.deleteAlarm();
      else await this.storage.setAlarm(at);
    }
  }
}

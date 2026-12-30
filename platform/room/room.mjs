import { randomUUID } from 'node:crypto';
import {
  ROOM_VERSION, RoomError, authorityEqual, authorityValid, canonical, check, decode,
  errorCodes, fields, id, int, outcomeValid, scopeEqual, statusValid,
} from './protocol.mjs';

const historyLimit = 128;
const binding = (seatId, generation) => ({ seatId, generation });
const selection = ({ gameId, definitionVersion }) => ({ gameId, definitionVersion });
export const guardOf = ({ authority, revision, deadlineMs, private: observation, choices }) =>
  canonical([authority, revision, deadlineMs, observation, choices]);
const sameOffer = (offer, memberId, time) => offer.memberId === memberId && time < offer.expiresAtMs;
const memberState = (principal) => ({ principal, authority: null, epoch: 0, sequence: 0, lastSeen: 0,
  disconnectedAt: null, observed: false, decisions: new Map() });
const runtimeState = () => ({ connection: null, issued: new Map(), frame: null, lastFrame: -1,
  history: [], pending: [], replayFloor: 0, gap: false, projection: null, permissions: null });

export function envelope(time, tick, scope, content) {
  return { version: ROOM_VERSION, ...(scope && { scope }), messageId: randomUUID(), tick, serverTimeMs: time, ...content };
}

export function newState(scope, definition) {
  return { scope, ...selection(definition.public), definitionStamp: definition.stamp,
    closed: false, checkpoint: null, publicRecipient: randomUUID(),
    members: new Map(), seats: new Map(), offers: new Map(), decisions: new Map(), departures: new Map() };
}

export class Room {
  constructor(snapshot, definition, { store, clock, graceMs, idleMs, exchangeTimeoutMs }) {
    Object.assign(this, snapshot);
    this.definition = definition;
    this.store = store;
    this.clock = clock;
    this.graceMs = graceMs;
    this.idleMs = idleMs;
    this.exchangeTimeoutMs = exchangeTimeoutMs;
    this.scope = this.state.scope;
    this.members = new Map();
    this.admissions = this.state.admissions ?? new Map();
    this.pending = new Map(store.pending(this.scope).map(row => [row.seat_id, row.submission_id]));
    this.tail = Promise.resolve();
    this.ready = false;
    this.advanceRequired = false;
    this.exchange = null;
  }

  order(work) {
    const result = this.tail.then(work);
    this.tail = result.catch(() => {});
    return result;
  }

  save() { this.store.save(this); }

  async waitForExchange(work) {
    const cancel = new AbortController();
    let timer;
    try {
      const result = work(cancel.signal);
      if (typeof result?.then !== 'function') return result;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new RoomError('unavailable'));
          // Cancellation is advisory. The durable game fence/journal still owns possible dispatch.
          cancel.abort();
        }, this.exchangeTimeoutMs);
      });
      return await Promise.race([result, deadline]);
    } finally {
      clearTimeout(timer);
    }
  }

  async connectGame() {
    try {
      this.exchange = await this.waitForExchange(signal => this.definition.exchange({
        scope: { ...this.scope }, definition: structuredClone(this.definition.public), clock: this.clock, signal,
      }));
    } catch {
      throw new RoomError('unavailable');
    }
    check(typeof this.exchange === 'function', 'unavailable');
  }

  async call(op, data, messageId = randomUUID()) {
    const req = { version: ROOM_VERSION, scope: this.scope, messageId, op, data };
    let response;
    try {
      response = decode(canonical(await this.waitForExchange(signal => this.exchange(structuredClone(req), signal))));
    } catch {
      throw new RoomError('unavailable');
    }
    check(fields(response, ['version', 'scope', 'messageId', 'result']) &&
      response.version === ROOM_VERSION && scopeEqual(this.scope, response.scope) &&
      fields(response.scope, ['projectId', 'buildId', 'roomId']) && response.messageId === messageId, 'unavailable');
    return response.result;
  }

  async membership(memberId, change, authority, messageId) {
    const result = await this.call('membership', { memberId, change, authority }, messageId);
    check(fields(result, ['accepted']) && typeof result.accepted === 'boolean', 'unavailable');
    return result.accepted;
  }

  async create() {
    await this.connectGame();
    const response = await this.call('advance', { tick: this.tick, serverTimeMs: this.time, frames: [] });
    this.validateEvents(response);
    const projection = await this.project(this.state.publicRecipient, null);
    // Publish the room only once the game can identify a restorable initial cut.
    await this.checkpoint();
    this.ready = true;
    return { ...selection(this.state), public: projection.public };
  }

  async checkpoint() {
    const cut = await this.call('checkpoint', { tick: this.tick });
    check(fields(cut, ['checkpointId', 'tick']) && id(cut.checkpointId) && cut.tick === this.tick, 'unavailable');
    this.state.checkpoint = cut;
    this.save();
    return { ...cut };
  }

  async restore(carriers = []) {
    await this.connectGame();
    check(this.state.checkpoint !== null, 'unavailable');
    const response = await this.call('restore', this.state.checkpoint);
    check(fields(response, ['restored']) && response.restored === true, 'unavailable');
    const active = new Map();
    const now = this.nextTime();
    for (const connection of carriers) {
      const { memberId, epoch, context } = connection;
      const member = this.state.members.get(memberId);
      if (this.state.closed || !member || member.disconnectedAt !== null ||
        member.epoch !== epoch || member.principal !== context.principal || context.role !== 'participant' ||
        !scopeEqual(connection.scope, this.scope) || active.has(memberId)) {
        connection.fenced = true;
        continue;
      }
      active.set(memberId, connection);
    }
    for (const [memberId, member] of this.state.members) {
      const live = runtimeState();
      const carrier = active.get(memberId);
      live.connection = carrier?.disconnectedAt === undefined ? carrier ?? null : null;
      if (live.connection) {
        live.gap = true;
        if (authorityEqual(member.authority, live.connection.authority)) live.lastFrame = live.connection.lastFrame ?? -1;
      } else if (member.disconnectedAt === null) member.disconnectedAt = carrier
        ? Math.min(now, carrier.disconnectedAt, member.lastSeen + this.idleMs) : this.time;
      if (this.store.outbox) live.pending = this.store.outbox.pending(memberId);
      this.members.set(memberId, live);
    }
    this.save();
    await this.cleanDepartures();
    await this.cleanFences();
    for (const row of this.store.pending(this.scope)) {
      // A recoverable cut is not evidence of a particular effect. An unavailable lookup
      // leaves that seat reserved, without making an otherwise restored room unavailable.
      await tolerateUnavailable(async () => {
        const result = await this.lookup(row.submission_id);
        if (outcomeValid(result.status)) this.finish(row.submission_id, result.status);
      });
    }
    await this.settleClock(true);
    this.ready = true;
  }

  expireAdmission(now) {
    for (const [key, admission] of this.admissions) if (now >= admission.expiresAtMs) this.admissions.delete(key);
  }

  nextTime() {
    const observed = this.clock();
    check(int(observed), 'unavailable');
    return Math.max(this.time, observed);
  }

  async settleClock(force = false, fences = true) {
    if (this.state.closed) {
      await this.cleanDepartures();
      await this.cleanFences();
      return;
    }
    const now = this.nextTime();
    for (const [memberId, member] of this.state.members) {
      if (member.disconnectedAt === null && now >= member.lastSeen + this.idleMs) {
        this.detach(memberId, member.lastSeen + this.idleMs);
      }
      if (member.disconnectedAt !== null && now >= member.disconnectedAt + this.graceMs) await this.leave(memberId, false);
    }
    if (fences) await this.cleanFences();
    await this.cleanDepartures();
    if (force || now !== this.time || this.advanceRequired) {
      this.tick++;
      this.time = now;
      this.store.step(this); // Do not reuse an advance tick after possible dispatch.
      const frames = [];
      for (const [memberId, live] of this.members) {
        const sample = live.frame;
        if (sample === null) continue;
        const member = this.state.members.get(memberId);
        if (sample.expiresAtMs <= now || !live.connection || member.lastSeen + this.idleMs <= now ||
          sample.epoch !== member.epoch || !authorityEqual(sample, member.authority)) live.frame = null;
        else frames.push(sample);
      }
      this.advanceRequired = true;
      const result = await this.call('advance', { tick: this.tick, serverTimeMs: now, frames });
      this.validateEvents(result);
      this.advanceRequired = false;
      await this.refresh();
      for (const event of result.events) await this.gameEvent(event);
    }
  }

  validateEvents(value) {
    check(fields(value, ['events']) && Array.isArray(value.events), 'unavailable');
    for (const event of value.events) {
      check(fields(event, ['memberId', 'authority', 'name', 'value']) && id(event.memberId) &&
        (event.authority === null || authorityValid(event.authority)) &&
        this.definition.validate.events.get(event.name)?.(event.value), 'unavailable');
    }
  }

  async project(memberId, member) {
    const authority = member?.authority ?? null;
    const raw = await this.call('project', { memberId, authority, tick: this.tick, serverTimeMs: this.time });
    const validate = this.definition.validate;
    check(fields(raw, ['public', 'private', 'choices', 'deadlineMs', 'decisionId']) && validate.public(raw.public) &&
      (raw.private === null || validate.private(raw.private)) && Array.isArray(raw.choices) &&
      (raw.deadlineMs === null || int(raw.deadlineMs)) && (raw.decisionId === null || id(raw.decisionId)) &&
      (raw.decisionId !== null || (raw.deadlineMs === null && raw.choices.length === 0)), 'unavailable');
    const choiceKeys = new Set();
    for (const choice of raw.choices) {
      check(validate.choice(choice), 'unavailable');
      const key = canonical(choice);
      check(!choiceKeys.has(key), 'unavailable');
      choiceKeys.add(key);
    }
    let revision = 0;
    if (authority !== null && raw.decisionId !== null) {
      revision = this.state.decisions.get(raw.decisionId) ?? 0;
      if (revision === 0) {
        revision = this.state.decisions.size + 1;
        this.state.decisions.set(raw.decisionId, revision);
      }
      const existing = member.decisions.get(revision);
      if (!existing || !authorityEqual(existing, authority)) {
        member.decisions.set(revision, { ...authority, decisionId: raw.decisionId, deadlineMs: raw.deadlineMs });
        this.save();
      } else {
        check(existing.deadlineMs === raw.deadlineMs, 'unavailable');
      }
    }
    const suppressed = authority === null || revision === 0 ||
      (raw.deadlineMs !== null && this.time >= raw.deadlineMs) ||
      this.pending.has(authority.seatId) || this.store.applied(this.scope, authority.seatId, raw.decisionId);
    const projection = { public: raw.public, private: authority === null ? null : raw.private,
      choices: suppressed ? [] : raw.choices, revision, deadlineMs: authority === null ? null : raw.deadlineMs, authority };
    if (member) this.members.get(memberId).permissions = guardOf(projection);
    return projection;
  }

  async refreshMember(memberId, member) {
    const live = this.members.get(memberId);
    if (!member.observed && !live.pending.length) return;
    const value = await this.project(memberId, member);
    const next = canonical(value);
    if (member.observed && live.projection !== next) this.queue(memberId, 'projection', value);
    live.projection = next;
  }

  async refresh() {
    for (const [memberId, member] of this.state.members) await this.refreshMember(memberId, member);
  }

  queue(memberId, name, value) {
    const member = this.state.members.get(memberId);
    if (!member) return;
    const live = this.members.get(memberId);
    // Keep one coalesced projection in addition to the targeted-event budget. Refreshing
    // an observed projection on wake must not consume a slot in the durable outbox.
    let dropped = false;
    if (name === 'projection' || live.pending.length >= historyLimit) {
      const projection = live.pending.findIndex(event => event.name === 'projection');
      if (name === 'projection') {
        if (projection >= 0) live.pending.splice(projection, 1);
      } else if (live.pending.length - Number(projection >= 0) >= historyLimit) {
        live.pending.splice(projection === 0 ? 1 : 0, 1);
        live.gap = dropped = true;
      }
    }
    const event = { name, value, authority: member.authority, guard: live.permissions };
    live.pending.push(event);
    if (!this.store.outbox) return;
    if (dropped) this.store.outbox.drop(memberId);
    if (name !== 'projection') this.store.outbox.append(memberId, event);
  }

  async gameEvent({ memberId, authority, name, value }) {
    const member = this.state.members.get(memberId);
    // Spectators receive only public projections and room-control events.
    if (!member || authority === null || !authorityEqual(member.authority, authority)) return;
    if (!member.observed) await this.project(memberId, member);
    this.queue(memberId, name, value);
    if (this.store.outbox) this.save();
  }

  deliverable(memberId, event) {
    const member = this.state.members.get(memberId);
    if (event.name === 'offer') return this.state.offers.get(event.value.offerId)?.memberId === memberId && this.time < event.value.expiresAtMs;
    if (!authorityEqual(member.authority, event.authority)) return false;
    if (event.name === 'outcome') return true;
    return !!event.guard && event.guard === this.members.get(memberId).permissions;
  }

  discardPrivate(memberId) {
    const live = this.members.get(memberId);
    live.pending = live.pending.filter(event => event.name === 'offer');
    this.store.outbox?.clearPrivate(memberId);
    live.history.length = 0;
    live.replayFloor = this.state.members.get(memberId).sequence;
    live.projection = null;
    live.permissions = null;
    live.frame = null;
    live.lastFrame = -1;
  }

  clearCarrier(memberId) {
    const live = this.members.get(memberId);
    if (live.connection) live.connection.fenced = true;
    live.connection = null;
    live.issued.clear();
    live.frame = null;
    live.lastFrame = -1;
  }

  detach(memberId, now = this.nextTime()) {
    const member = this.state.members.get(memberId);
    if (!member || member.disconnectedAt !== null) return;
    this.clearCarrier(memberId);
    member.disconnectedAt = now;
    this.save();
  }

  attach(connection, memberId) {
    const member = this.state.members.get(memberId);
    this.clearCarrier(memberId);
    member.epoch++;
    member.disconnectedAt = null;
    member.lastSeen = this.time;
    connection.scope = this.scope;
    connection.memberId = memberId;
    this.members.get(memberId).connection = connection;
    this.save();
    return member;
  }

  delivery(memberId, content, event = null) {
    const live = this.members.get(memberId);
    const member = this.state.members.get(memberId);
    const reply = { ...envelope(this.time, this.tick, this.scope, content), sequence: ++member.sequence, epoch: member.epoch };
    live.issued.set(this.tick, this.time);
    for (const [tick, issued] of live.issued) {
      if (issued + this.definition.public.maxInputAgeMs > this.time) break;
      live.issued.delete(tick);
    }
    if (live.history.length === historyLimit) live.history.shift();
    live.history.push({ sequence: reply.sequence, event });
    return reply;
  }

  eventDelivery(memberId, event) {
    return this.delivery(memberId, { result: { name: event.name, value: event.value } }, event);
  }

  catchUp(memberId, after) {
    const member = this.state.members.get(memberId);
    const live = this.members.get(memberId);
    if (after === null) return [];
    check(after.epoch <= member.epoch && after.sequence <= member.sequence, 'stale');
    if (after.epoch !== member.epoch || live.gap || after.sequence < live.replayFloor) return [];
    const missed = live.history.filter(entry => entry.sequence > after.sequence);
    if (missed.length !== member.sequence - after.sequence ||
      missed.some(entry => !entry.event || !this.deliverable(memberId, entry.event))) return [];
    const pending = this.store.outbox ? [] : live.pending.filter(event => event.name !== 'projection');
    if (pending.some(event => !this.deliverable(memberId, event))) return [];
    return [...missed.map(({ event }) => event), ...pending].filter(event => event.name !== 'projection');
  }

  visibleOffers(memberId) {
    return [...this.state.offers.values()].filter(offer => sameOffer(offer, memberId, this.time)).map(offerFields);
  }

  async join(connection, admissionId) {
    const key = this.state.admissions ? this.store.fingerprint(admissionId) : admissionId;
    const admission = this.admissions.get(key);
    check(admission?.principal === connection.context.principal, 'forbidden');
    if (this.time >= admission.expiresAtMs) {
      this.admissions.delete(key);
      if (this.state.admissions) this.save();
      throw new RoomError('expired');
    }
    const memberId = randomUUID();
    this.state.departures.set(memberId, randomUUID());
    this.save();
    let accepted;
    try { accepted = await this.membership(memberId, 'join', null); }
    catch (error) {
      this.admissions.delete(key);
      if (this.state.admissions) this.save();
      throw error;
    }
    if (!accepted) {
      this.state.departures.delete(memberId);
      this.save();
      throw new RoomError('unavailable');
    }
    try {
      const projection = await this.project(memberId, null);
      this.admissions.delete(key);
      this.state.members.set(memberId, memberState(connection.context.principal));
      this.members.set(memberId, runtimeState());
      this.state.departures.delete(memberId);
      this.attach(connection, memberId);
      const live = this.members.get(memberId);
      live.projection = canonical(projection);
      live.permissions = guardOf(projection);
      return { ...selection(this.state), memberId, projection, offers: [] };
    } catch (error) {
      await this.cleanDepartures();
      throw error;
    }
  }

  async resume(connection, { memberId, after }) {
    const member = this.state.members.get(memberId);
    check(member?.principal === connection.context.principal, 'forbidden');
    if (after !== null) check(after.epoch <= member.epoch && after.sequence <= member.sequence, 'stale');
    const projection = await this.project(memberId, member);
    const events = this.catchUp(memberId, after);
    const live = this.members.get(memberId);
    // The durable outbox is unsent work, not old replay history. A gap in the old
    // carrier still permits new deliveries, after checking the current projection.
    if (this.store.outbox) for (const event of live.pending) {
      if (event.name !== 'projection' && this.deliverable(memberId, event)) events.push(event);
    }
    this.attach(connection, memberId);
    live.pending.length = 0;
    this.store.outbox?.clear(memberId);
    live.history.length = 0;
    live.gap = false;
    live.projection = canonical(projection);
    const pushes = events.map(event => this.eventDelivery(memberId, event));
    return { result: { ...selection(this.state), memberId, projection, offers: this.visibleOffers(memberId) }, pushes };
  }

  async cleanDepartures() {
    for (const [memberId, messageId] of this.state.departures) {
      try { await this.membership(memberId, 'leave', null, messageId); }
      catch (error) { if (error.code === 'unavailable') continue; throw error; }
      this.state.departures.delete(memberId);
      this.save();
    }
  }

  async cleanFences() {
    for (const [seatId, seat] of this.state.seats) if (seat.fence) await this.confirmFence(seatId, seat);
  }

  async confirmFence(seatId, seat) {
    const fence = seat.fence;
    try {
      const accepted = await this.membership(fence.memberId, 'revoke', binding(seatId, seat.generation), fence.messageId);
      if (accepted) seat.fence = null;
      else fence.messageId = randomUUID(); // A definitive refusal is not a completed fence.
      this.save();
    } catch (error) {
      if (error.code !== 'unavailable') throw error;
    }
    return seat.fence || this.pending.has(seatId) ? 'draining' : 'vacant';
  }

  removeOffers(seatId, memberId) {
    for (const [offerId, offer] of this.state.offers) {
      if (offer.seatId === seatId || offer.memberId === memberId) this.state.offers.delete(offerId);
    }
  }

  checkOfferRecipient(memberId, sourceMemberId, expiresAtMs) {
    check(memberId !== sourceMemberId && this.state.members.get(memberId)?.authority === null &&
      this.members.get(memberId)?.connection, 'forbidden');
    check(this.time < expiresAtMs, 'expired');
  }

  offer({ seatId, memberId, expiresAtMs }, surrender) {
    const seat = this.state.seats.get(seatId);
    if (surrender) {
      const previous = surrender.offer;
      if (previous) {
        check(previous.memberId === memberId && previous.expiresAtMs === expiresAtMs, 'forbidden');
        const outstanding = this.state.offers.get(previous.offerId);
        check(outstanding, 'revoked');
        this.checkOfferRecipient(memberId, surrender.memberId, expiresAtMs);
        return offerFields(outstanding);
      }
      this.checkOfferRecipient(memberId, surrender.memberId, expiresAtMs);
    } else {
      check(this.state.members.has(memberId), 'unavailable');
      check(this.time < expiresAtMs, 'expired');
    }
    check(!seat?.fence && !this.pending.has(seatId), 'pending_effect');
    check(!seat?.memberId, 'unavailable');
    const offerId = randomUUID();
    const offer = { offerId, seatId, expiresAtMs, memberId };
    this.state.offers.set(offerId, offer);
    if (surrender) {
      surrender.offer = offer;
      // Directed offers are Node-only: persist the receipt before queuing in-memory delivery.
      try {
        this.save();
      } catch (error) {
        this.state.offers.delete(offerId);
        delete surrender.offer;
        throw error;
      }
    }
    const value = offerFields(offer);
    this.queue(memberId, 'offer', value);
    if (!surrender) this.save();
    return value;
  }

  async claim(memberId, offerId) {
    const member = this.state.members.get(memberId);
    check(member.authority === null, 'unavailable');
    const offer = this.state.offers.get(offerId);
    check(offer?.memberId === memberId, 'forbidden');
    check(this.time < offer.expiresAtMs, 'expired');
    const { seatId } = offer;
    const seat = this.state.seats.get(seatId) ?? { generation: 0, memberId: null, fence: null };
    check(!seat.fence && !this.pending.has(seatId), 'pending_effect');
    check(seat.memberId === null, 'unavailable');
    const authority = binding(seatId, ++seat.generation);
    seat.fence = { memberId, messageId: randomUUID() }; // A lost claim reply must be fenced, never inherited.
    // A directed offer belongs to the surrendered generation, even if membership refuses this claim.
    const directedOffer = seat.surrender?.offer;
    if (directedOffer) this.state.offers.delete(directedOffer.offerId);
    this.state.seats.set(seatId, seat);
    this.save();
    const accepted = await this.membership(memberId, 'claim', authority);
    seat.fence = null;
    if (!accepted) {
      this.save();
      throw new RoomError('unavailable');
    }
    seat.memberId = memberId;
    member.authority = authority;
    this.removeOffers(seatId, memberId);
    this.discardPrivate(memberId);
    this.save();
    await tolerateUnavailable(() => this.refresh());
    return authority;
  }

  startRevoke(memberId, authority, persist = true) {
    const seat = this.state.seats.get(authority.seatId);
    const member = this.state.members.get(memberId);
    seat.memberId = null;
    seat.fence = { memberId, messageId: randomUUID() };
    member.authority = null;
    this.removeOffers(authority.seatId, undefined);
    this.discardPrivate(memberId);
    if (persist) this.save();
    return seat;
  }

  async revoke(memberId, { seatId, generation }) {
    let seat = this.state.seats.get(seatId);
    check(seat?.generation === generation, 'revoked');
    if (memberId !== null) check(seat.memberId === memberId, 'revoked');
    if (seat.memberId) seat = this.startRevoke(seat.memberId, binding(seatId, generation));
    await tolerateUnavailable(() => this.settleClock(false, false));
    const status = seat.fence ? await this.confirmFence(seatId, seat) : this.pending.has(seatId) ? 'draining' : 'vacant';
    if (!seat.fence) await tolerateUnavailable(() => this.refresh());
    return { status };
  }

  async leave(memberId, notify = true) {
    const member = this.state.members.get(memberId);
    if (member.authority) this.startRevoke(memberId, member.authority, false);
    this.removeOffers(undefined, memberId);
    this.state.departures.set(memberId, randomUUID());
    this.clearCarrier(memberId);
    this.store.outbox?.clear(memberId);
    this.state.members.delete(memberId);
    this.members.delete(memberId);
    this.save();
    if (notify) {
      await tolerateUnavailable(() => this.settleClock());
      await tolerateUnavailable(() => this.refresh());
    }
    return {};
  }

  held(memberId, data) {
    const member = this.state.members.get(memberId);
    check(member.authority !== null && authorityEqual(member.authority, data), 'revoked');
    return member;
  }

  async action(memberId, data, clockAvailable) {
    const member = this.held(memberId, data);
    const { seatId, generation, revision, key, choice } = data;
    check(this.definition.validate.choice(choice), 'illegal_choice');
    const fingerprint = this.store.fingerprint(canonical([revision, choice]));
    const previous = this.store.byKey(this.scope, { memberId, seatId, generation, key });
    if (previous) {
      check(previous.fingerprint === fingerprint, 'conflict');
      return actionResult(previous.submission_id, previous.status);
    }
    check(clockAvailable, 'unavailable');
    const original = member.decisions.get(revision);
    if (original && authorityEqual(original, data) && original.deadlineMs !== null) check(this.time < original.deadlineMs, 'expired');
    const projection = await this.project(memberId, member);
    check(revision !== 0 && revision === projection.revision, 'stale');
    const decision = member.decisions.get(revision);
    check(decision.deadlineMs === null || this.time < decision.deadlineMs, 'expired');
    check(!this.pending.has(seatId), 'pending_effect');
    check(projection.choices.length > 0, 'already_acted');
    const choiceKey = canonical(choice);
    check(projection.choices.some(item => canonical(item) === choiceKey), 'illegal_choice');
    const submissionId = randomUUID();
    this.store.reserve(this.scope, { submissionId, memberId, seatId, generation, revision,
      decisionId: decision.decisionId, key, fingerprint });
    this.pending.set(seatId, submissionId);
    let result;
    try {
      result = await this.call('submit', { submissionId, memberId, seatId, generation, revision,
        decisionId: decision.decisionId, deadlineMs: decision.deadlineMs, choice });
    } catch (error) {
      if (error.code !== 'unavailable') throw error;
      // Possible dispatch: leave it proposed; never submit it again.
    }
    const response = fields(result, ['status']) && result.status === 'rejected' ? this.finish(submissionId, 'rejected') :
      actionResult(submissionId, 'proposed');
    await tolerateUnavailable(() => this.refreshMember(memberId, member));
    return response;
  }

  input(memberId, data) {
    const member = this.held(memberId, data);
    const live = this.members.get(memberId);
    check(data.epoch === member.epoch && data.frame > live.lastFrame, 'stale');
    const issued = live.issued.get(data.sampleTick);
    check(issued !== undefined && issued <= this.time, 'stale');
    const expiresAtMs = issued + this.definition.public.maxInputAgeMs;
    check(int(expiresAtMs) && this.time < expiresAtMs, 'expired');
    check(this.definition.validate.input(data.value), 'illegal_choice');
    live.frame = { ...data, expiresAtMs };
    live.lastFrame = data.frame;
    return {};
  }

  finish(submissionId, outcome) {
    const row = this.store.byId(this.scope, submissionId);
    check(row, 'forbidden');
    if (row.status !== 'proposed') {
      check(row.status === outcome, 'conflict');
      return actionResult(submissionId, outcome);
    }
    const result = actionResult(submissionId, outcome);
    const member = this.state.members.get(row.member_id);
    const notify = !this.state.closed && member && authorityEqual(member.authority, binding(row.seat_id, row.generation));
    // Workers atomically commits the staged delivery and receipt. Without a
    // durable outbox, publish in memory only after the receipt write succeeds.
    if (notify && this.store.outbox) this.queue(row.member_id, 'outcome', result);
    this.store.settle(submissionId, outcome, this);
    this.pending.delete(row.seat_id);
    if (notify && !this.store.outbox) this.queue(row.member_id, 'outcome', result);
    return result;
  }

  async acknowledge(submissionId, outcome) {
    const result = this.finish(submissionId, outcome);
    if (!this.state.closed) await tolerateUnavailable(() => this.refresh());
    return result;
  }

  async lookup(submissionId) {
    const row = this.store.byId(this.scope, submissionId);
    check(row, 'forbidden');
    if (row.status !== 'proposed') return actionResult(submissionId, row.status);
    const result = await this.call('lookup', { submissionId });
    check(fields(result, ['status']) && (result.status === 'unknown' || statusValid(result.status)), 'unavailable');
    return actionResult(submissionId, outcomeValid(result.status) ? result.status : 'proposed');
  }

  needsCleanup() {
    if (this.state.departures.size !== 0) return true;
    for (const seat of this.state.seats.values()) if (seat.fence) return true;
    return false;
  }

  async close() {
    if (this.state.closed) {
      await this.settleClock();
      return {};
    }
    this.state.closed = true;
    this.state.offers.clear();
    for (const [memberId, member] of this.state.members) {
      if (member.authority) this.startRevoke(memberId, member.authority, false);
      this.clearCarrier(memberId);
      this.store.outbox?.clear(memberId);
    }
    this.state.members.clear();
    this.members.clear();
    this.admissions.clear();
    this.save();
    await this.cleanFences();
    return {};
  }

  async poll(connection, includeProjection = false) {
    const memberId = this.requireConnection(connection);
    await this.settleClock();
    this.requireConnection(connection);
    const member = this.state.members.get(memberId);
    const live = this.members.get(memberId);
    member.lastSeen = this.time;
    const projection = includeProjection || live.pending.length ? await this.project(memberId, member) : null;
    const events = [];
    for (const event of live.pending) {
      if (includeProjection && event.name === 'projection') continue;
      if (this.deliverable(memberId, event)) events.push(this.eventDelivery(memberId, event));
    }
    // This projection is the exact permission cut used to filter this batch.
    if (includeProjection) {
      const cut = this.eventDelivery(memberId, {
        name: 'projection', value: projection, authority: member.authority, guard: live.permissions,
      });
      events.push(cut);
      if (live.gap) {
        live.replayFloor = cut.sequence;
        live.gap = false;
      }
      live.projection = canonical(projection);
    }
    live.pending.length = 0;
    this.store.outbox?.clear(memberId);
    this.save();
    return events;
  }

  requireConnection(connection) {
    const { memberId } = connection;
    check(!connection.fenced && memberId && this.members.get(memberId)?.connection === connection, 'forbidden');
    return memberId;
  }

  async command(connection, { op, data }) {
    const role = connection.context.role;
    let memberId;
    let pushes = [];
    let result;
    try {
      check(this.ready, 'unavailable');
      if (op === 'acknowledge') {
        check(role === 'game', 'forbidden');
        result = await this.acknowledge(data.submissionId, data.outcome);
      } else if (op === 'close') {
        check(role === 'host', 'forbidden');
        result = await this.close();
      } else {
        check(!this.state.closed, 'closed');
        switch (op) {
          case 'join': case 'resume':
            check(role === 'participant' && !connection.scope && !connection.fenced, 'forbidden');
            check(data.gameId === this.state.gameId && data.definitionVersion === this.state.definitionVersion, 'unsupported_game');
            if (op === 'resume') check(this.state.members.get(data.memberId)?.principal === connection.context.principal, 'forbidden');
            await this.settleClock();
            if (op === 'join') result = await this.join(connection, data.admission);
            else ({ result, pushes } = await this.resume(connection, data));
            memberId = connection.memberId;
            break;
          case 'offer':
            check(role === 'host', 'forbidden');
            await this.settleClock();
            result = this.offer(data);
            break;
          case 'revoke':
            if (role !== 'host') memberId = this.requireConnection(connection);
            // Never wait for the game clock or a healthy game channel to invalidate access.
            result = await this.revoke(memberId ?? null, data);
            break;
          case 'leave': {
            memberId = this.requireConnection(connection);
            const reply = this.delivery(memberId, { result: {} });
            await this.leave(memberId);
            return [reply];
          }
          default: {
            memberId = this.requireConnection(connection);
            const clockAvailable = op === 'action'
              ? await tolerateUnavailable(() => this.settleClock())
              : (await this.settleClock(), true);
            this.requireConnection(connection);
            const member = this.state.members.get(memberId);
            member.lastSeen = this.time;
            switch (op) {
              case 'claim': result = await this.claim(memberId, data.offerId); break;
              case 'observe': case 'snapshot': {
                result = await this.project(memberId, member);
                if (op === 'observe') member.observed = true;
                const live = this.members.get(memberId);
                live.projection = canonical(result);
                live.gap = false;
                live.pending = live.pending.filter(event => event.name !== 'projection');
                break;
              }
              case 'action': result = await this.action(memberId, data, clockAvailable); break;
              case 'input': result = this.input(memberId, data); break;
              default: throw new RoomError('forbidden');
            }
          }
        }
      }
    } catch (error) {
      const code = error instanceof RoomError && errorCodes.has(error.code) ? error.code : 'unavailable';
      return [this.reply(memberId, { error: code })];
    }
    return [...pushes, this.reply(memberId, { result })];
  }

  reply(memberId, content) {
    if (memberId && this.members.has(memberId)) {
      const reply = this.delivery(memberId, content);
      this.save();
      return reply;
    }
    return envelope(this.time, this.tick, this.scope, content);
  }
}

const offerFields = ({ offerId, seatId, expiresAtMs }) => ({ offerId, seatId, expiresAtMs });
const actionResult = (submissionId, status) => ({ submissionId, status });

async function tolerateUnavailable(work) {
  try { await work(); return true; }
  catch (error) { if (error.code !== 'unavailable') throw error; return false; }
}

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRoomClient } from '../room/client.mjs';
import { createRoomHost, listenLoopback } from '../room/node.mjs';

const projectId = 'fixture-project', buildId = 'fixture-build';
const game = { gameId: 'sponsor-fixture', definitionVersion: '1' };
const integer = { type: 'integer', minimum: 0, maximum: 1000 };
const enumeration = (...values) => ({ enum: values });
const object = properties => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });
const schemas = {
  public: object({ count: integer }), private: { anyOf: [{ type: 'null' }, enumeration('private-role-fixture')] },
  choice: enumeration('push', 'hold'), input: { type: 'null' }, events: {},
};

export async function fixtureRoom(t, { durable = false, acceptClaim = () => true } = {}) {
  let time = 10_000, turn = 1, count = 0;
  const holders = new Map(), entries = new Map(), responses = new Map();
  const recorded = [];
  const directory = durable ? mkdtempSync(join(tmpdir(), 'bagle-sponsor-room-')) : null;
  const filename = directory ? join(directory, 'room.sqlite') : ':memory:';
  let host, carrier, admin;
  const open = () => createRoomHost({ filename, clock: () => time, games: [{ ...game, projectId, buildId, schemas,
    maxInputAgeMs: 100, exchange: () => ({ version, scope, messageId, op, data }) => {
      if (responses.has(messageId)) return responses.get(messageId);
      let result;
      switch (op) {
        case 'membership': {
          const accepted = data.change !== 'claim' || acceptClaim();
          if (accepted && data.change === 'claim') holders.set(data.authority.seatId, data.memberId);
          if (data.change === 'revoke') holders.delete(data.authority.seatId);
          result = { accepted }; break;
        }
        case 'project': {
          const holder = holders.get(data.authority?.seatId) === data.memberId;
          result = { public: { count }, private: holder ? 'private-role-fixture' : null,
            choices: holder ? ['push', 'hold'] : [], deadlineMs: holder ? 40_000 + (turn - 1) * 100 : null,
            decisionId: holder ? String(turn) : null }; break;
        }
        case 'submit': {
          const current = holders.get(data.seatId) === data.memberId && data.decisionId === String(turn);
          result = { status: current ? 'proposed' : 'rejected' };
          if (current) {
            entries.set(data.submissionId, { status: 'proposed', choice: data.choice });
            recorded.push(data.submissionId);
          }
          break;
        }
        case 'lookup': result = { status: entries.get(data.submissionId)?.status ?? 'unknown' }; break;
        case 'advance': result = { events: [] }; break;
        case 'checkpoint': result = { checkpointId: `checkpoint-${data.tick}`, tick: data.tick }; break;
        case 'restore': result = { restored: true }; break;
        default: throw new Error('Unexpected room fixture operation');
      }
      const response = { version, scope, messageId, result };
      responses.set(messageId, response);
      return response;
    },
  }] });
  async function stop() {
    try { await carrier?.close(); } finally { await host?.shutdown(); }
  }
  t.after(async () => {
    try { await stop(); } finally { if (directory) rmSync(directory, { recursive: true, force: true }); }
  });
  function client(role, principal, scope) {
    return createRoomClient({
      url: carrier.url, token: carrier.credential({ role, principal, projectId, buildId, ...(scope && { scope }) }),
      fetch(url, init) {
        // Synchronous SQLite/ACL work can hold the test event loop past the
        // carrier's keep-alive. Never race reuse of a socket closed while idle.
        const headers = new Headers(init.headers);
        headers.set('Connection', 'close');
        return fetch(url, { ...init, headers });
      },
    });
  }
  async function start() {
    host = open();
    carrier = await listenLoopback(host);
  }
  await start();
  admin = client('host', 'room-admin');
  const { scope } = await admin.request('create', game);
  async function joinParticipant(principal) {
    const player = client('participant', principal);
    const admission = host.admit(scope, principal, time + 30_000);
    const { result: { memberId } } = await player.request('join', { ...game, admission }, scope);
    return { principal, player, memberId };
  }
  async function resume({ principal, memberId }) {
    const player = client('participant', principal);
    const { result } = await player.request('resume', { ...game, memberId, after: null }, scope);
    return { principal, memberId, player, offers: result.offers };
  }
  async function claim(participant, { offerId }) {
    const { result } = await participant.player.request('claim', { offerId }, scope);
    return { ...participant, ...result };
  }
  async function offer(seatId, memberId, expiresAtMs = time + 20_000) {
    const { result } = await admin.request('offer', { seatId, memberId, expiresAtMs }, scope);
    return result;
  }
  async function seat(principal, seatId) {
    const participant = await joinParticipant(principal);
    return claim(participant, await offer(seatId, participant.memberId));
  }
  async function binding({ player, memberId, seatId, generation }) {
    const { result } = await player.request('snapshot', {}, scope);
    return { memberId, seatId, generation, revision: result.revision };
  }
  async function acknowledge(submissionId, status) {
    const entry = entries.get(submissionId);
    if (entry.status !== 'proposed' && entry.status !== status) throw new Error('Conflicting fixture outcome');
    if (entry.status === 'proposed' && status === 'applied' && entry.choice === 'push') count++;
    entry.status = status;
    return host.acknowledge(scope, submissionId, status);
  }
  return { get host() { return host; }, get time() { return time; }, scope,
    join: joinParticipant, seat, offer, claim, resume, binding, acknowledge, recorded,
    revoke: ({ seatId, generation }) => admin.request('revoke', { seatId, generation }, scope),
    async restart() {
      await stop();
      await start();
      await host.restore(scope);
      admin = client('host', 'room-admin', scope);
    },
    async next() { time += 100; turn++; await host.advance(scope); },
  };
}

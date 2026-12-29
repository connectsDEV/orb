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

export async function fixtureRoom(t) {
  let time = 10_000, turn = 1, count = 0;
  const holders = new Map(), entries = new Map(), responses = new Map();
  const recorded = [];
  const host = createRoomHost({ clock: () => time, games: [{ ...game, projectId, buildId, schemas,
    maxInputAgeMs: 100, exchange: () => ({ version, scope, messageId, op, data }) => {
      if (responses.has(messageId)) return responses.get(messageId);
      let result;
      switch (op) {
        case 'membership': {
          if (data.change === 'claim') holders.set(data.authority.seatId, data.memberId);
          if (data.change === 'revoke') holders.delete(data.authority.seatId);
          result = { accepted: true }; break;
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
  const carrier = await listenLoopback(host);
  t.after(async () => { await carrier.close(); await host.shutdown(); });
  function client(role, principal) {
    return createRoomClient({
      url: carrier.url, token: carrier.credential({ role, principal, projectId, buildId }),
      fetch(url, init) {
        // Synchronous SQLite/ACL work can hold the test event loop past the
        // carrier's keep-alive. Never race reuse of a socket closed while idle.
        const headers = new Headers(init.headers);
        headers.set('Connection', 'close');
        return fetch(url, { ...init, headers });
      },
    });
  }
  const admin = client('host', 'room-admin');
  const { scope } = await admin.request('create', game);
  async function seat(principal, seatId) {
    const player = client('participant', principal);
    const admission = host.admit(scope, principal, time + 30_000);
    const joined = await player.request('join', { ...game, admission }, scope);
    const memberId = joined.result.memberId;
    const { result: offer } = await admin.request('offer', { seatId, memberId, expiresAtMs: time + 20_000 }, scope);
    const { result: { generation } } = await player.request('claim', { offerId: offer.offerId }, scope);
    return { player, memberId, seatId, generation };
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
  return { host, scope, seat, binding, acknowledge, recorded,
    revoke: ({ seatId, generation }) => admin.request('revoke', { seatId, generation }, scope),
    async next() { time += 100; turn++; await host.advance(scope); },
  };
}

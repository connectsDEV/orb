import { randomBytes, randomUUID } from 'node:crypto';

export const snapshot = async client => (await client.request('snapshot', {})).result;

export async function post(url, token, data) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(data), redirect: 'error' });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(`Practice request refused: ${result.error}`), { code: result.error });
  return result;
}

// One private loopback match. Retain the clients we create for the lobby so a
// player can delegate their actual seat, not one in a second practice room.
export async function openMatch({ listenLobby, createRoomClient, createRoomHost, listenLoopback,
  beacon, beaconBuild, beaconDefinition, createBeaconGame, openBeaconGameStore }) {
  let time = 10_000, host, carrier, operator, game, session, delayed = false;
  const clock = () => time;
  const participants = [];
  const credentials = new Map();
  const room = {
    createRoomHost(options) { return host = createRoomHost(options); },
    async listenLoopback(host) {
      carrier = await listenLoopback(host);
      return { ...carrier, credential(context) {
        const token = carrier.credential(context);
        credentials.set(token, context);
        return token;
      } };
    },
    createRoomClient(options) {
      const { role, principal } = credentials.get(options.token);
      credentials.delete(options.token);
      const client = createRoomClient(options);
      if (role === 'host') operator = client;
      else participants.push({ principal, client });
      return client;
    },
  };
  const definition = beaconDefinition(({ scope, memberLabel }) => {
    if (game) throw new Error('One match per practice session.');
    game = createBeaconGame({ scope, clock, startMs: time, store: openBeaconGameStore(':memory:'),
      label: id => participants.find(p => p.client.memberId === id)?.controller ?? memberLabel(id) });
    return request => {
      const reply = game.exchange(request, { reportedOnly: delayed });
      if (request.op === 'submit' && reply.result?.status === 'proposed') {
        const { submissionId } = request.data;
        if (delayed && request.data.seatId === 'L') game.commit(submissionId);
        else game.report(submissionId);
      }
      return reply;
    };
  });
  const lobby = await listenLobby({ room, definition, legacyTurns: true, clock, tickMs: 0, seats: [{ id: 'L', team: 'L' }, { id: 'R', team: 'R' }],
    chooseBot: () => 'push', isFinished: board => board.winner !== null });
  const command = (route, data = {}) => post(`${lobby.url}/api/${route}`, session, data);
  async function close() {
    try { await lobby.close(); } finally { game?.stop(); }
  }
  try {
    const entry = await command('create', { name: 'Player', visibility: 'private', attempt: randomBytes(32).toString('base64url') });
    session = entry.session;
    const human = participants.find(p => p.client.memberId === entry.state.you.id);
    human.controller = 'human';
    await command('ready', { ready: true });
    const { state } = await command('start');
    const { scope } = human.client;
    if (scope.roomId !== state.room.id || state.you.seatId !== 'L') throw new Error('Practice seat unavailable.');

    function connect(principal, controller) {
      const token = carrier.credential({ ...beaconBuild, scope, principal, role: 'participant' });
      const client = createRoomClient({ url: carrier.url, token });
      const participant = { principal, controller, client };
      participants.push(participant);
      return participant;
    }
    async function join(controller) {
      const participant = connect(randomUUID(), controller);
      const admission = host.admit(scope, participant.principal, time + 5000);
      await participant.client.request('join', { ...beacon, admission }, scope);
      return participant;
    }
    return { host, scope, human, operator, selection: beacon, clock, connect, join, command, close,
      async authorizeHuman() {
        const response = await fetch(`${lobby.url}/api/state`, { headers: { Authorization: `Bearer ${session}` }, redirect: 'error' });
        const { state } = await response.json();
        if (state?.room?.id === scope.roomId && state.you.id === human.client.memberId && state.you.connected) return human.principal;
      },
      elapse(ms) { time += ms; },
      async nextTurn() {
        time = game.nextWake();
        await host.advance(scope);
        if (await this.authorizeHuman() !== human.principal) throw new Error('Lobby session lost.');
      },
      delayReport() { delayed = true; },
      report(submissionId) { delayed = false; game.report(submissionId); },
      effects: () => game.effects(),
    };
  } catch (error) {
    await close();
    throw error;
  }
}

import { randomBytes, randomUUID } from 'node:crypto';

export const snapshot = async client => (await client.request('snapshot', {})).result;

export async function refused(work, code) {
  try { await work; }
  catch (error) { if (error.code === code) return code; throw error; }
  throw new Error(`Expected refusal: ${code}`);
}

export async function transfer({ host, scope, clock }, from, to, authority) {
  const locator = { ...authority, surrenderId: randomUUID() };
  const recipient = { memberId: to.client.memberId, expiresAtMs: clock() + 5000 };
  await host.surrenderSeat(scope, { ...locator, principal: from.principal, memberId: from.client.memberId, recipient });
  const { offerId } = await host.offerAfterSurrender(scope, { ...locator, ...recipient });
  await to.client.request('claim', { offerId });
}

export async function post(url, token, data) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(data), redirect: 'error' });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(`Practice request refused: ${result.error}`), { code: result.error });
  return result;
}

// Retain the clients the lobby creates so a player can delegate their actual
// seat without opening another game or giving the lobby bearer to an agent.
function practiceRoom({ createRoomClient, createRoomHost, listenLoopback }) {
  let host, carrier, operator;
  const participants = [];
  const credentials = new Map();
  const room = {
    createRoomHost(options) { return host = createRoomHost(options); },
    async listenLoopback(host, options) {
      carrier = await listenLoopback(host, options);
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
  return { room, participants, get host() { return host; }, get operator() { return operator; },
    connect(scope, principal, controller) {
      const token = carrier.credential({ projectId: scope.projectId, buildId: scope.buildId, scope, principal, role: 'participant' });
      const client = createRoomClient({ url: carrier.url, token });
      const participant = { principal, controller, client };
      participants.push(participant);
      return participant;
    },
  };
}

async function privateLobby(listenLobby, transport, { definition, seats, chooseBot, isFinished, legacyTurns, humanLabel }, clock) {
  const { room, participants } = transport;
  const labeledDefinition = {
    ...definition,
    exchange(context) {
      return definition.exchange({ ...context, memberLabel(id) {
        // Delegated Room members are not in Lobby's names. Keep Lobby's
        // display names for its own members unless the legacy run overrides one.
        const controller = participants.find(p => p.client.memberId === id)?.controller;
        return (controller === 'human' ? humanLabel : controller) ?? context.memberLabel(id);
      } });
    },
  };
  const lobby = await listenLobby({ room, definition: labeledDefinition, seats, chooseBot, isFinished, legacyTurns, clock, tickMs: 0 });
  let session;
  const command = (route, data = {}) => post(`${lobby.url}/api/${route}`, session, data);
  async function state() {
    const response = await fetch(`${lobby.url}/api/state`, { headers: { Authorization: `Bearer ${session}` }, redirect: 'error' });
    const { state } = await response.json();
    return state;
  }
  try {
    const entry = await command('create', { name: 'Player', visibility: 'private', attempt: randomBytes(32).toString('base64url') });
    session = entry.session;
    const human = participants.find(p => p.client.memberId === entry.state.you.id);
    human.controller = 'human';
    await command('ready', { ready: true });
    const { state: started } = await command('start');
    const { scope } = human.client;
    const seatId = started.you.seatId;
    if (scope.roomId !== started.room.id || seatId !== seats[0].id) throw new Error('Practice seat unavailable.');

    const { host, operator } = transport;
    const selection = { gameId: definition.gameId, definitionVersion: definition.definitionVersion };
    const connect = (principal, controller) => transport.connect(scope, principal, controller);
    async function join(controller) {
      const participant = connect(randomUUID(), controller);
      const admission = host.admit(scope, participant.principal, clock() + 5000);
      await participant.client.request('join', { ...selection, admission }, scope);
      return participant;
    }
    return { host, scope, human, operator, selection, seatId, clock, connect, join, command, state, close: lobby.close,
      async authorizeHuman() {
        const view = await state();
        if (view?.room?.id === scope.roomId && view.you.id === human.client.memberId && view.you.connected) return human.principal;
      },
    };
  } catch (error) {
    await lobby.close();
    throw error;
  }
}

export async function openGameMatch(kit, { definition, seats, chooseBot, isFinished }) {
  let time = 10_000;
  const lobby = await privateLobby(kit.listenLobby, practiceRoom(kit), { definition, seats, chooseBot, isFinished }, () => time);
  return { ...lobby, elapse(ms) { time += ms; } };
}

// Keep the existing Beacon and synthetic sponsorship transcript separate from the
// author binding, including Beacon's deliberately delayed commit and reporting.
export async function openMatch(kit) {
  const { listenLobby, beaconDefinition, createBeaconGame, openBeaconGameStore } = kit;
  let time = 10_000, game, delayed = false;
  const clock = () => time;
  const transport = practiceRoom(kit);
  const definition = beaconDefinition(({ scope, memberLabel }) => {
    if (game) throw new Error('One match per practice session.');
    game = createBeaconGame({ scope, clock, startMs: time, store: openBeaconGameStore(':memory:'), label: memberLabel });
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
  let lobby;
  try {
    lobby = await privateLobby(listenLobby, transport, {
      definition, legacyTurns: true, humanLabel: 'human', seats: [{ id: 'L', team: 'L' }, { id: 'R', team: 'R' }],
      chooseBot: () => 'push', isFinished: board => board.winner !== null,
    }, clock);
  } catch (error) {
    game?.stop();
    throw error;
  }
  const { host, scope } = lobby;
  return { ...lobby, elapse(ms) { time += ms; },
    async close() {
      try { await lobby.close(); } finally { game.stop(); }
    },
    async nextTurn() {
      time = game.nextWake();
      await host.advance(scope);
      if (await lobby.authorizeHuman() !== lobby.human.principal) throw new Error('Lobby session lost.');
    },
    delayReport() { delayed = true; },
    report(submissionId) { delayed = false; game.report(submissionId); },
    effects: () => game.effects(),
  };
}

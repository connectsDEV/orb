import { createRoomClient } from '/client.mjs';

const element = id => document.getElementById(id);
for (let cell = 0; cell < 9; cell++) {
  const item = document.createElement('li');
  item.textContent = cell;
  element('lane').append(item);
}

let lastBoard, lastProjection;
function render(projection, record = true) {
  lastProjection = projection;
  const { position, turn, L, R, winner } = projection.public;
  for (const [id, value] of Object.entries({ position, turn, L, R, winner: winner ?? '—' })) element(id).textContent = value;
  for (const item of element('lane').children) item.setAttribute('aria-current', String(Number(item.textContent) === position));
  const binding = projection.authority;
  element('authority').textContent = binding ? `${binding.seatId}:${binding.generation}` : 'spectator';
  const intent = projection.private?.intent;
  element('intent').textContent = intent ? `${intent.choice} (${intent.status})` : '—';
  element('choices').textContent = projection.choices.join(', ') || '—';
  const line = `Turn ${turn}, cell ${position} — L: ${L}, R: ${R}${winner ? `; winner: ${winner}` : ''}`;
  if (record && line !== lastBoard) {
    const entry = document.createElement('li');
    entry.textContent = line;
    element('history').append(entry);
    lastBoard = line;
  }
}

function readSurface() {
  const text = id => element(id).textContent;
  return {
    cell: Number(element('lane').querySelector('[aria-current="true"]').textContent),
    position: Number(text('position')), turn: Number(text('turn')), L: text('L'), R: text('R'),
    winner: text('winner') === '—' ? null : text('winner'), authority: text('authority'),
    intent: text('intent'), choices: text('choices'),
  };
}

async function call(path, data) {
  const response = await fetch(path, data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  if (!response.ok) throw new Error(await response.text());
  return response.json();
}

async function run() {
  const clients = new Map();
  let events, pushedSurfaces, main;
  await call('/start', {});
  for (;;) {
    const { id, op, args, peer } = await call('/next');
    let client = clients.get(peer);
    if (op === 'finish') {
      element('status').textContent = args[0];
      return;
    }
    let value, error, surface;
    events = [];
    pushedSurfaces = [];
    try {
      switch (op) {
        case 'case':
          if (element('current-case').textContent === '1' && lastProjection) {
            main = { projection: lastProjection, history: [...element('history').children] };
          }
          clients.clear();
          element('current-case').textContent = args[0];
          element('history').replaceChildren();
          lastBoard = undefined;
          break;
        case 'show-main':
          element('current-case').textContent = '1';
          element('history').replaceChildren(...main.history);
          render(main.projection, false);
          value = element('current-case').textContent;
          surface = readSurface();
          break;
        case 'connect':
          client = createRoomClient({ ...args[0], onEvent(event) {
            events.push(event);
            if (event.result.name === 'projection') {
              render(event.result.value);
              pushedSurfaces.push(readSurface());
            }
          } });
          clients.set(peer, client);
          break;
        case 'request': {
          value = await client.request(...args);
          const projection = value.result.projection ?? (['observe', 'snapshot'].includes(args[0]) ? value.result : null);
          if (projection) {
            render(projection);
            surface = readSurface();
          }
          break;
        }
        case 'poll': value = await client.poll(); break;
        case 'wait-for-drop': {
          const deadline = performance.now() + 5000;
          while (!client.transportClosed && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
          if (!client.transportClosed) throw new Error('Physical room socket did not drop');
          break;
        }
        case 'disconnect':
          await client.disconnect();
          clients.delete(peer);
          break;
        default: throw new Error(`Unknown exercise instruction: ${op}`);
      }
    } catch (cause) { error = { message: cause.message, code: cause.code }; }
    await call('/answer', { id, value, error, surface, events, pushedSurfaces, cursor: client?.cursor });
  }
}

element('run').addEventListener('click', () => {
  element('run').disabled = true;
  element('status').textContent = 'Running…';
  run().catch(() => { element('status').textContent = 'Exercise failed. See the browser host terminal.'; });
});

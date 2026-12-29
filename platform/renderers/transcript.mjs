import { createRoomClient } from '@bagle/room';
import { board, names } from './board.mjs';

const status = document.querySelector('#status');
const history = document.querySelector('#history');
const panels = new Map();
const first = names.indexOf(document.body.dataset.replacement);
for (const [index, peer] of ['Cy', 'Ada', 'Bo', 'Dee'].entries()) {
  const name = names[(first + index) % names.length];
  const panel = document.createElement('section');
  panel.className = 'bagle-panel bagle-stack';
  const title = document.createElement('h2');
  title.textContent = `${peer} · ${name}`;
  const stage = document.createElement('div');
  stage.className = 'bagle-stack';
  panel.append(title, stage);
  document.querySelector('main').append(panel);
  panels.set(peer, board(stage, name));
}

async function call(path, data) {
  const response = await fetch(path, data === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
  });
  if (!response.ok) throw new Error('Exercise host rejected command');
  return response.json();
}

async function run() {
  const clients = new Map();
  const main = new Map();
  let current, last, lastLine;
  async function render(peer, projection) {
    const panel = panels.get(peer);
    panel.show(projection);
    const surface = await panel.read();
    if (current === 1) {
      main.set(peer, projection);
      last = peer;
      if (peer === 'Cy') {
        const { turn, cell, L, R, winner } = surface;
        const line = `Turn ${turn} · cell ${cell} · ${L} / ${R}${winner ? ` · winner ${winner}` : ''}`;
        if (lastLine !== line) {
          const row = document.createElement('li');
          row.textContent = line;
          history.append(row);
          lastLine = line;
        }
      }
    }
    return surface;
  }

  await call('/start', {});
  for (;;) {
    const { id, peer, op, args } = await call('/next');
    if (op === 'finish') {
      status.textContent = args[0];
      return;
    }
    const answer = { id, events: [], pushedSurfaces: [] };
    const participant = clients.get(peer);
    try {
      if (op === 'case') {
        current = args[0];
        clients.clear();
        status.textContent = `Checking case ${current}…`;
      } else if (op === 'show-main') {
        for (const [name, projection] of main) panels.get(name).show(projection);
        answer.surface = await panels.get(last).read();
        answer.value = '1';
      } else if (op === 'connect') {
        const inbox = [];
        const client = createRoomClient({ ...args[0], onEvent: event => inbox.push(event) });
        clients.set(peer, { client, inbox });
      } else {
        const { client, inbox } = participant;
        answer.events = inbox;
        if (op === 'disconnect') {
          await client.disconnect();
          clients.delete(peer);
        } else if (op === 'poll') answer.value = await client.poll();
        else if (op === 'request') answer.value = await client.request(...args);
        else throw new Error('Unsupported exercise command');
        for (const { result } of inbox) {
          if (result.name === 'projection') answer.pushedSurfaces.push(await render(peer, result.value));
        }
        if (op === 'request') {
          const { result } = answer.value;
          const projection = result.projection ?? (['observe', 'snapshot'].includes(args[0]) ? result : null);
          if (projection) answer.surface = await render(peer, projection);
        }
      }
    } catch (error) { answer.error = { code: error.code, message: error.message }; }
    answer.cursor = participant?.client.cursor;
    await call('/answer', answer);
    if (participant) participant.inbox.length = 0;
  }
}

document.querySelector('#run').addEventListener('click', event => {
  event.currentTarget.disabled = true;
  status.textContent = 'Connecting…';
  run().catch(() => { status.textContent = 'Exercise failed. See the local host terminal.'; });
}, { once: true });

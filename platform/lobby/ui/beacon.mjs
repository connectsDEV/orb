import { mountLobby } from './client.mjs';

const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
const side = team => team === 'L' ? 'Left team' : 'Right team';

function mountBeacon(container, submit) {
  container.innerHTML = `
    <div><p class="bagle-eyebrow">The nine-cell lane</p><h3>Beacon board</h3></div>
    <p class="bagle-sub" data-board></p>
    <p class="bagle-sub" data-status role="status" aria-atomic="true"></p>
    <p class="bagle-sub" data-controllers hidden></p>
    <div class="bagle-stack" data-lane hidden>
      <ol class="beacon-lane" aria-label="Beacon lane"></ol>
      <div class="beacon-lane-key bagle-sub" aria-hidden="true"><span>← Left home</span><span>Right home →</span></div>
    </div>
    <div class="bagle-stack" data-input hidden>
      <p class="bagle-sub" data-intent role="status" aria-atomic="true"></p>
      <div class="bagle-line">
        <button class="bagle-primary" type="button" value="push">Push</button>
        <button type="button" value="hold">Hold</button>
      </div>
    </div>`;
  const doc = container.ownerDocument;
  const board = container.querySelector('[data-board]');
  const status = container.querySelector('[data-status]');
  const controllers = container.querySelector('[data-controllers]');
  const lane = container.querySelector('[data-lane]');
  const list = lane.querySelector('ol');
  const input = container.querySelector('[data-input]');
  const intent = input.querySelector('[data-intent]');
  const buttons = input.querySelectorAll('button');
  const mark = doc.createElement('span');
  mark.className = 'beacon-cell-mark';
  mark.setAttribute('aria-hidden', 'true');
  for (let index = 0; index < 9; index++) {
    const cell = doc.createElement('li');
    cell.className = 'beacon-cell';
    const number = doc.createElement('span');
    number.textContent = index;
    cell.append(number);
    list.append(cell);
  }
  let activeTurn;
  let position;
  for (const button of buttons) {
    button.addEventListener('click', () => {
      if (button.getAttribute('aria-disabled') !== 'true' && activeTurn !== undefined) void submit(button.value, activeTurn);
    });
  }
  return view => {
    const snapshot = view?.game?.public;
    const playing = view?.phase === 'playing' && view.you.connected && view.you.role === 'player';
    const spectator = view?.you.role === 'spectator';
    const yours = playing ? view.game?.private : null;
    const delay = view ? (view.spectatorDelayMs / 1000).toLocaleString() : '';
    activeTurn = playing ? snapshot?.turn : undefined;
    lane.hidden = !snapshot;
    controllers.hidden = !snapshot;
    setText(controllers, snapshot ? `Left: ${snapshot.L} · Right: ${snapshot.R}` : '');
    input.hidden = !yours;
    setText(intent, !yours ? '' : yours.intent ? `Your intent: ${yours.intent.choice}. Recorded for this turn.` : 'Choose once per turn. No input counts as Hold.');
    for (const button of buttons) {
      const enabled = yours && view.you.canAct && !view.busy && yours.choices.includes(button.value);
      button.setAttribute('aria-disabled', String(!enabled));
    }
    if (!snapshot) {
      if (position !== undefined) {
        list.children[position].removeAttribute('aria-current');
        mark.remove();
        position = undefined;
      }
      setText(status, '');
      setText(board, !view ? '' : !view.you.connected ? 'Resume to see the board again.' : spectator
        ? `Waiting for the delayed spectator feed (${delay}s behind play).`
        : 'The starting beacon will appear in the middle. Push toward your team’s home; opposing pushes cancel.');
      return;
    }
    const { turn, winner } = snapshot;
    if (position !== snapshot.position) {
      if (position !== undefined) list.children[position].removeAttribute('aria-current');
      position = snapshot.position;
      const cell = list.children[position];
      cell.append(mark);
      cell.setAttribute('aria-current', 'true');
    }
    setText(board, spectator ? `Spectator feed · ${delay}s delay` : 'Each turn lasts up to 3 seconds. Opposing pushes cancel.');
    const result = winner === 'tie' ? ' · Draw' : winner ? ` · ${side(winner)} wins` : '';
    setText(status, `Turn ${turn} of 15 · Beacon at cell ${snapshot.position}${result}`);
  };
}

mountLobby(document.querySelector('[data-beacon-demo]'), { mountGame: mountBeacon, teamLabel: side });

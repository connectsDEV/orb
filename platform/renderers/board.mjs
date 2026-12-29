import { plain } from './plain.mjs';
import { phaser } from './phaser.mjs';
import { three } from './three.mjs';
import { react } from './react.mjs';
import { fromLobby } from './state.mts';

const lanes = { JavaScript: plain, Phaser: phaser, 'Three.js': three, React: react };
export const names = Object.keys(lanes);

// Only the public cell goes to the framework. Keep the seat's private fields
// and input authority in the recipient's instance of the common control panel.
export function board(parent, name) {
  parent.innerHTML = `
    <div class="bagle-line bagle-between"><h3>Cell <span data-field="position"></span></h3>
      <span>Turn <span data-field="turn"></span> / 15</span></div>
    <div class="track" aria-hidden="true"></div>
    <div class="bagle-line bagle-between bagle-sub"><span>L · <span data-field="L"></span></span>
      <span>R · <span data-field="R"></span></span></div>
    <p role="status">Control: <strong data-field="authority"></strong> · Winner: <strong data-field="winner"></strong></p>
    <p class="bagle-sub">Home distance: <span data-field="distance"></span> · Your intent: <span data-field="intent"></span></p>
    <p class="bagle-sub">Choices: <span data-field="choices"></span></p>`;
  const fields = Object.fromEntries([...parent.querySelectorAll('[data-field]')].map(node => [node.dataset.field, node]));
  const lane = lanes[name](parent.querySelector('.track'));
  let previous;
  return {
    show({ public: { position, turn, L, R, winner }, authority, private: observation, choices }) {
      const intent = observation?.intent;
      const values = {
        position, turn, L, R, winner: winner ?? '—', distance: observation?.distanceToHome ?? '—',
        authority: authority ? `${authority.seatId}:${authority.generation}` : 'spectator',
        intent: intent ? `${intent.choice} (${intent.status})` : '—', choices: choices.join(', ') || '—',
      };
      for (const [key, value] of Object.entries(values)) {
        if (fields[key].textContent !== String(value)) fields[key].textContent = value;
      }
      if (position !== previous) lane.place(position);
      previous = position;
    },
    async read() {
      const marker = parent.querySelector('.beacon-cell[aria-current="true"]');
      if (marker) {
        const other = marker.nextElementSibling ?? marker.previousElementSibling;
        const active = getComputedStyle(marker);
        const inactive = getComputedStyle(other);
        if (!marker.checkVisibility() || (active.backgroundColor === inactive.backgroundColor &&
            active.borderTopWidth === inactive.borderTopWidth)) {
          throw new Error('Beacon marker is not visible');
        }
      }
      const text = key => fields[key].textContent;
      return {
        cell: await lane.read(), position: Number(text('position')), turn: Number(text('turn')),
        L: text('L'), R: text('R'), winner: text('winner') === '—' ? null : text('winner'),
        authority: text('authority'), intent: text('intent'), choices: text('choices'),
      };
    },
    destroy() { lane.destroy(); parent.replaceChildren(); },
  };
}

export function mountBeacon(name) {
  return (container, submit, signal) => {
    container.innerHTML = `
      <p class="bagle-eyebrow"></p>
      <p class="bagle-sub">Push toward home or hold. Opposing pushes cancel. Three seconds per turn.</p>
      <div class="bagle-stack" data-board></div>
      <div class="bagle-line" data-controls hidden>
        <button type="button" value="push" class="bagle-primary">Push</button>
        <button type="button" value="hold">Hold</button>
      </div>
      <p role="status" data-event></p>`;
    container.querySelector('.bagle-eyebrow').textContent = name;
    const stage = container.querySelector('[data-board]');
    const controls = container.querySelector('[data-controls]');
    const buttons = controls.querySelectorAll('button');
    const notice = container.querySelector('[data-event]');
    let surface, turn;
    for (const button of buttons) button.addEventListener('click', () => {
      if (!button.disabled && turn !== undefined) void submit(button.value, turn);
    }, { signal });
    signal.addEventListener('abort', () => surface?.destroy(), { once: true });
    return view => {
      const frame = fromLobby(view);
      turn = frame?.projection.public.turn;
      controls.hidden = !frame?.projection.authority;
      for (const button of buttons) button.disabled = !frame?.projection.choices.includes(button.value);
      if (!frame) {
        surface?.destroy();
        surface = undefined;
        notice.textContent = '';
        return;
      }
      surface ??= board(stage, name);
      surface.show(frame.projection);
      const message = frame.recorded === null ? '' : `Private RPC · intentRecorded · turn ${frame.recorded}`;
      if (notice.textContent !== message) notice.textContent = message;
    };
  };
}

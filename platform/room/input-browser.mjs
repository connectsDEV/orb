import { createRoomClient, RoomError } from '@bagle/room';
import { mountInput } from '@bagle/room/input';

const byId = id => document.getElementById(id);
const surface = byId('surface');
const connection = byId('connection');
const unmount = byId('unmount');
const focus = byId('focus');
const movement = byId('movement');
const position = byId('position');
const courier = byId('courier');
const crates = byId('crates');
const attempts = byId('attempts');
const action = byId('action');
const pointerSource = byId('pointer-source');
const emulate = byId('emulate');
const emulatedPad = { axes: [0, 0], buttons: [{ pressed: false }] };
const showVector = (x, z) => `${x.toFixed(2)}, ${z.toFixed(2)}`;

async function play() {
  const response = await fetch('/session', { method: 'POST' });
  if (!response.ok) throw new Error(`Session unavailable (${response.status})`);
  const { url, token, scope, memberId, after, gameId, definitionVersion } = await response.json();
  const peer = createRoomClient({ url, token });
  await peer.request('resume', { memberId, after, gameId, definitionVersion }, scope);

  const controls = new AbortController();
  const options = { signal: controls.signal };
  const touch = { left: byId('left'), right: byId('right'), up: byId('up'), down: byId('down'), interact: byId('interact') };
  const input = mountInput(surface, { touch, readGamepad() {
    if (emulate.checked) return emulatedPad;
    const pad = navigator.getGamepads?.()[0];
    return pad?.connected && pad.mapping === 'standard' ? pad : null;
  } });
  byId('touch').addEventListener('pointerdown', event => { pointerSource.value = event.pointerType; }, options);
  function toggle(id, apply) {
    const button = byId(id);
    button.addEventListener('click', () => {
      const held = button.getAttribute('aria-pressed') !== 'true';
      button.setAttribute('aria-pressed', String(held));
      apply(held);
    }, options);
  }
  toggle('pad-right', held => { emulatedPad.axes[0] = held ? 1 : 0; });
  toggle('pad-up', held => { emulatedPad.axes[1] = held ? -1 : 0; });
  toggle('pad-button', held => { emulatedPad.buttons[0].pressed = held; });

  let frame = 0;
  let attempt = 0;
  let moving = false;
  let mounted = true;
  let ended = false;
  let timer;
  const focused = () => document.hasFocus() && !document.hidden && surface.contains(document.activeElement);
  function dispose() {
    mounted = false;
    input.dispose();
    controls.abort();
    unmount.disabled = true;
    focus.value = 'unmounted';
    movement.value = `${showVector(0, 0)} (length 0.000)`;
  }
  unmount.disabled = false;
  unmount.addEventListener('click', dispose, { once: true });
  window.addEventListener('pagehide', () => {
    ended = true;
    clearTimeout(timer);
    dispose();
    void peer.disconnect().catch(error => console.error(error));
  }, { once: true });
  connection.textContent = 'Joined the local Room.';

  async function pump() {
    try {
      const deliveries = await peer.poll();
      if (ended) return;
      for (const { result } of deliveries) {
        if (result.name === 'outcome') action.value = result.value.status;
      }
      const { epoch, tick, result: { value: projection } } = deliveries.at(-1);
      const { public: state, authority, revision } = projection;
      position.value = showVector(state.x, state.z);
      crates.value = String(state.crates);
      courier.style.left = `${50 + state.x * 7}%`;
      courier.style.top = `${50 + state.z * 7}%`;

      const { x, z, interactions } = input.sample();
      if (mounted) focus.value = focused() ? 'focused' : 'unfocused';
      movement.value = `${showVector(x, z)} (length ${Math.hypot(x, z).toFixed(3)})`;
      const nextMoving = x !== 0 || z !== 0;
      if (moving || nextMoving) {
        try {
          await peer.request('input', { ...authority, epoch, sampleTick: tick, frame: frame++, value: { x, z } });
          moving = nextMoving;
        } catch (error) {
          if (!(error instanceof RoomError) || !['expired', 'stale'].includes(error.code)) throw error;
        }
      }
      for (let edge = 0; edge < interactions && mounted && focused(); edge++) {
        attempts.value = String(++attempt);
        try {
          const { result } = await peer.request('action', { ...authority, revision, key: crypto.randomUUID(), choice: 'collect' });
          action.value = result.status;
        } catch (error) {
          if (!(error instanceof RoomError)) throw error;
          action.value = `refused: ${error.code}`;
        }
      }
      if (!ended) timer = setTimeout(pump, 35);
    } catch (error) {
      if (!ended) {
        dispose();
        connection.textContent = 'Local Room error; see the browser console.';
        console.error(error);
      }
    }
  }
  void pump();
}

play().catch(error => {
  connection.textContent = 'Could not join the local Room; see the browser console.';
  console.error(error);
});

import { mountLobby } from '@bagle/lobby/client';
import { mountGame as react } from './react.mjs';
import { mountGame as three } from './three.mjs';

// Discard Phaser's window-level handlers with their browsing context.
function phaser(container, submit, signal) {
  const frame = document.createElement('iframe');
  frame.title = 'Phaser scene';
  frame.src = '/phaser.html';
  frame.width = '100%';
  frame.height = '285';
  let render, latest;
  frame.addEventListener('load', () => {
    render = frame.contentWindow.lastLight.mountGame(frame.contentDocument.querySelector('main'), submit, signal);
    render(latest);
  }, { once: true, signal });
  signal.addEventListener('abort', () => queueMicrotask(() => frame.remove()), { once: true });
  container.append(frame);
  return view => { latest = view; render?.(view); };
}

const games = new Map([['React', react], ['Phaser', phaser], ['Three.js', three]]);
const container = document.querySelector('#lobby');
const controls = document.createElement('p');
controls.className = 'bagle-lobby bagle-line';
const select = document.createElement('select');
select.setAttribute('aria-label', 'Game renderer');
for (const name of games.keys()) select.add(new Option(name, name));
const button = document.createElement('button');
button.textContent = 'Remount';
controls.append('Renderer ', select, button);
container.before(controls);
let unmount;
function mount() {
  unmount = mountLobby(container, { mountGame: games.get(select.value), draft: unmount?.() });
}
select.addEventListener('change', mount);
button.addEventListener('click', mount);
mount();

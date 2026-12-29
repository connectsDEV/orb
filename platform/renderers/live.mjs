import { mountLobby } from '@bagle/lobby/client';
import { mountBeacon, names } from './board.mjs';

const picker = document.querySelector('select');
const container = document.querySelector('main');
// The element survives module replacement. Dispose its previous owner before adding listeners.
const dispose = Symbol.for('bagle:beacon:dispose');
const previousDraft = container[dispose]?.();
const lifetime = new AbortController();
picker.replaceChildren(...names.map(name => new Option(name, name)));
picker.value = sessionStorage.getItem('beacon:renderer') ?? names[0];
const mount = draft => mountLobby(container, { mountGame: mountBeacon(picker.value), draft });
let unmount = mount(previousDraft);
function remount() {
  sessionStorage.setItem('beacon:renderer', picker.value);
  unmount = mount(unmount());
}
picker.addEventListener('change', remount, { signal: lifetime.signal });
document.querySelector('#remount').addEventListener('click', remount, { signal: lifetime.signal });
container[dispose] = () => {
  lifetime.abort();
  return unmount();
};

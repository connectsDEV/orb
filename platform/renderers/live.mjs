import { mountLobby } from '@bagle/lobby/client';
import { mountBeacon, names } from './board.mjs';

const picker = document.querySelector('select');
const container = document.querySelector('main');
for (const name of names) picker.add(new Option(name, name));
picker.value = sessionStorage.getItem('beacon:renderer') ?? names[0];
let unmount;
function mount() {
  unmount?.();
  sessionStorage.setItem('beacon:renderer', picker.value);
  unmount = mountLobby(container, { mountGame: mountBeacon(picker.value) });
}
picker.addEventListener('change', mount);
document.querySelector('#remount').addEventListener('click', mount);
mount();

import { mountLobby } from './client.mjs';

function mountGame(container, submit, signal) {
  container.innerHTML = `<p class="bagle-eyebrow">Last Light</p>
    <h3 role="status"></h3>
    <div class="bagle-line"><button class="bagle-primary">Take 1</button><button>Take 2</button></div>`;
  const status = container.querySelector('h3');
  const buttons = [...container.querySelectorAll('button')];
  let game;
  buttons.forEach((button, index) => button.addEventListener('click', () => {
    if (!button.disabled) void submit({ choice: { take: index + 1 }, revision: game.revision });
  }, { signal }));
  return view => {
    game = view?.game;
    const board = game?.public;
    const label = !board ? 'Sun plays first.' : board.winner ? `${board.winner} wins!` :
      `${board.lights} ${board.lights === 1 ? 'light' : 'lights'} left · ${board.active} to play`;
    if (status.textContent !== label) status.textContent = label;
    buttons.forEach((button, index) => {
      button.disabled = !view?.you.canAct || view.busy || !game?.choices?.some(choice => choice.take === index + 1);
    });
  };
}

mountLobby(document.querySelector('#lobby'), { mountGame });

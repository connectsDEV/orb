import { CANVAS, Game, Scene } from 'phaser';
import { createSceneBinding } from '@bagle/phaser';

const width = 360;
const height = 160;
const lastLight = 7;
const cellX = cell => 82 + cell * 36;
const colors = { Sun: '#ffc667', Moon: '#a6c9ff', light: '#ffedb9' };
const playerY = { Sun: 50, Moon: 96 };
const texture = kind => `last-light/${kind}`;

function project(board) {
  const entities = new Map();
  const x = cellX(lastLight - board.lights);
  for (const kind of ['Sun', 'Moon']) {
    entities.set(kind, { kind, x, y: playerY[kind], alpha: (board.winner ?? board.active) === kind ? 1 : 0.6 });
  }
  for (let i = 0; i < board.lights; i++) {
    entities.set(i, { kind: 'light', x: 118 + i * 26, y: 133, alpha: 1 });
  }
  return entities;
}

export function mountGame(container, submit, signal) {
  if (signal.aborted) return () => {};
  const root = container.ownerDocument.createElement('div');
  root.innerHTML = `<p class="bagle-eyebrow">Last Light</p>
    <h3 role="status">Waiting for Last Light.</h3>
    <div aria-hidden="true"></div>
    <div class="bagle-line">
      <button type="button" class="bagle-primary" disabled>Take 1</button>
      <button type="button" disabled>Take 2</button>
      <button type="button" disabled>Restart scene</button>
    </div>`;
  container.append(root);
  const status = root.querySelector('h3');
  const stage = status.nextElementSibling;
  const [takeOne, takeTwo, restart] = root.querySelectorAll('button');
  let view, board, game, scene;

  const binding = createSceneBinding({
    signal,
    createSprite(scene, { kind, x, y, alpha }) {
      return scene.add.sprite(x, y, texture(kind)).setAlpha(alpha);
    },
    updateSprite(scene, sprite, { x, alpha }) {
      sprite.setAlpha(alpha);
      scene.tweens.killTweensOf(sprite);
      if (sprite.x !== x) scene.tweens.add({ targets: sprite, x, duration: 240, ease: 'Sine.easeOut' });
    },
  });

  class LastLight extends Scene {
    create() {
      if (signal.aborted) return;
      for (const [kind, color] of Object.entries(colors)) {
        if (this.textures.exists(texture(kind))) continue;
        const radius = kind === 'light' ? 5 : 10;
        const image = this.textures.createCanvas(texture(kind), 2 * radius, 2 * radius);
        const context = image.getContext();
        context.fillStyle = color;
        context.beginPath();
        context.arc(radius, radius, radius, 0, 2 * Math.PI);
        context.fill();
        image.refresh();
      }
      for (const [kind, y] of Object.entries(playerY)) {
        this.add.text(16, y, kind, { fontFamily: 'sans-serif', fontSize: '15px', color: '#ecf2fa' }).setOrigin(0, 0.5);
        this.add.rectangle((cellX(0) + cellX(lastLight)) / 2, y, cellX(lastLight) - cellX(0), 1, 0x7389a3);
        for (let cell = 0; cell <= lastLight; cell++) this.add.circle(cellX(cell), y, 2, 0xa1b4ca);
      }
      this.add.text(16, 133, 'Lights left', { fontFamily: 'sans-serif', fontSize: '14px', color: '#ecf2fa' }).setOrigin(0, 0.5);
      scene = this;
      restart.disabled = !binding.attach(this);
    }
  }

  const canTake = take => !!view?.you?.canAct && !view.busy && view.game?.choices?.some(choice => choice.take === take);
  const take = amount => {
    if (root.isConnected && canTake(amount)) void submit({ choice: { take: amount }, revision: view.game.revision });
  };
  takeOne.addEventListener('click', () => take(1), { signal });
  takeTwo.addEventListener('click', () => take(2), { signal });
  restart.addEventListener('click', () => {
    if (restart.disabled || !root.isConnected) return;
    restart.disabled = true;
    scene.scene.restart();
  }, { signal });
  signal.addEventListener('abort', () => {
    view = board = scene = null;
    game?.destroy(true);
    game = null;
    root.remove();
  }, { once: true });

  queueMicrotask(() => {
    if (signal.aborted) return;
    game = new Game({
      type: CANVAS, width, height, parent: stage, scene: LastLight, backgroundColor: '#172230',
      audio: { noAudio: true }, input: { keyboard: false, mouse: false, touch: false, gamepad: false },
      autoFocus: false, banner: false,
      callbacks: { postBoot(game) { Object.assign(game.canvas.style, { display: 'block', maxWidth: '100%', height: 'auto' }); } },
    });
  });

  return next => {
    if (signal.aborted) return;
    view = next;
    const current = view?.game?.public;
    const label = current ? `${current.lights} lights · ${current.winner ? `${current.winner} wins!` : `${current.active} to play`}` : 'Waiting for Last Light.';
    if (status.textContent !== label) status.textContent = label;
    takeOne.disabled = !canTake(1);
    takeTwo.disabled = !canTake(2);
    if (current?.lights !== board?.lights || current?.active !== board?.active || current?.winner !== board?.winner) {
      board = current;
      binding.render(current ? project(current) : null);
    }
  };
}

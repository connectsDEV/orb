import { bindObjects } from '@bagle/three';
import { BoxGeometry, Mesh, MeshBasicMaterial, OctahedronGeometry, OrthographicCamera, Scene, Vector3 } from 'three';
import { SVGRenderer } from 'three/addons/renderers/SVGRenderer.js';

const choices = [1, 2];
const takeColors = [0x65e6bf, 0xaaa6ff];
const lampX = (index, lights) => (index - (lights - 1) / 2) * 1.2;

export function mountGame(container, submit, signal) {
  if (signal.aborted) return () => {};
  const document = container.ownerDocument;
  const window = document.defaultView;
  const root = document.createElement('div');
  root.innerHTML = `<p class="bagle-eyebrow">Last Light · Three.js</p>
    <h3 role="status">Waiting for the room.</h3>
    <div class="bagle-line"><button type="button" class="bagle-primary" disabled>Take 1</button><button type="button" disabled>Take 2</button></div>`;
  const status = root.querySelector('h3');
  const buttons = root.querySelectorAll('button');
  const scene = new Scene();
  const camera = new OrthographicCamera(-4.8, 4.8, 1.45, -1.45, 0.1, 20);
  camera.position.set(0, 6, 8);
  camera.lookAt(0, 0, 0);
  const renderer = new SVGRenderer();
  renderer.setSize(672, 203);
  renderer.setClearColor(0x172230);
  renderer.domElement.setAttribute('aria-hidden', 'true');
  renderer.domElement.setAttribute('data-three-board', '');
  renderer.domElement.style.width = '100%';
  renderer.domElement.style.height = 'auto';
  status.before(renderer.domElement);
  container.append(root);

  const dispose = mesh => {
    mesh.geometry.dispose();
    mesh.material.dispose();
  };
  const lamps = bindObjects(scene, {
    create: () => new Mesh(new BoxGeometry(0.78, 0.58, 0.78), new MeshBasicMaterial({ color: 0xffc35a })),
    dispose,
    interpolationMs: 320,
  });
  const moveMarkers = bindObjects(scene, {
    create: take => new Mesh(new OctahedronGeometry(0.26), new MeshBasicMaterial({ color: takeColors[take - 1] })),
    dispose,
    interpolationMs: 0,
  });
  const snapshot = new Map();
  function draw() {
    renderer.render(scene, camera);
    // The loopback host blocks inline style attributes. Preserve only the
    // renderer's opaque material colours as SVG presentation attributes.
    for (const path of renderer.domElement.querySelectorAll('path')) {
      const fill = /^fill:(rgb\(\d+,\d+,\d+\));/.exec(path.getAttribute('style'));
      if (fill) path.setAttribute('fill', fill[1]);
      path.removeAttribute('style');
      path.setAttribute('stroke', 'currentColor');
    }
  }
  let frame = null;
  let roomId = null;
  let lights = null;
  const legal = new Set();
  let revision;

  function cancelFrame() {
    if (frame !== null) window.cancelAnimationFrame(frame);
    frame = null;
  }

  function animate(moving) {
    if (!moving) cancelFrame();
    else if (frame === null) frame = window.requestAnimationFrame(step);
  }

  function step() {
    frame = null;
    if (signal.aborted || !root.isConnected) return;
    const moving = lamps.advance(window.performance.now());
    draw();
    animate(moving);
  }

  buttons.forEach((button, index) => {
    const take = choices[index];
    button.addEventListener('click', () => {
      if (!root.isConnected || root.parentNode !== container || button.disabled || !legal.has(take)) return;
      void submit({ choice: { take }, revision });
    }, { signal });
  });

  signal.addEventListener('abort', () => {
    cancelFrame();
    lamps.dispose();
    moveMarkers.dispose();
    renderer.clear();
    root.remove();
  }, { once: true });
  draw();

  return view => {
    if (signal.aborted || root.parentNode !== container) return;
    const game = view?.game;
    const board = game?.public;
    const nextLights = board?.lights ?? null;
    const nextRoom = view?.roomId ?? null;
    let changed = false;
    revision = game?.revision;
    buttons.forEach((button, index) => {
      const take = choices[index];
      const offered = !!board && view.you.canAct && game.choices.some(choice => choice.take === take);
      if (offered !== legal.has(take)) {
        changed = true;
        if (offered) legal.add(take);
        else legal.delete(take);
      }
      button.disabled = !offered || view.busy;
    });
    const label = !board ? 'Waiting for the room.' :
      `${nextLights} ${nextLights === 1 ? 'light' : 'lights'} left · ${board.winner ? `${board.winner} wins!` : `${board.active} to play`}`;
    if (status.textContent !== label) status.textContent = label;

    const roomChanged = roomId !== nextRoom;
    if (roomChanged || lights !== nextLights || changed) {
      const now = window.performance.now();
      if (roomChanged) {
        lamps.update(snapshot, now);
        moveMarkers.update(snapshot, now);
      }
      if (roomChanged || lights !== nextLights) {
        for (let i = 0; i < nextLights; i++) snapshot.set(i, new Vector3(lampX(i, nextLights), 0, 0));
        animate(lamps.update(snapshot, now));
        snapshot.clear();
      }
      // Only this viewer's currently offered moves contribute meshes. Markers
      // snap with the projection and disappear immediately on loss of authority.
      for (const take of choices) {
        if (legal.has(take)) snapshot.set(take, new Vector3(lampX(nextLights - take, nextLights), 0, 1.3));
      }
      moveMarkers.update(snapshot, now);
      snapshot.clear();
      roomId = nextRoom;
      lights = nextLights;
      draw();
    }
  };
}

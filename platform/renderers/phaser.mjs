// Phaser installs document visibility and window focus handlers. Give each game
// its own browsing context and discard that context along with the scene.
export function phaser(parent) {
  const frame = document.createElement('iframe');
  frame.title = 'Phaser Beacon lane';
  frame.src = '/phaser.html';
  let current, scene;
  const loaded = new Promise(resolve => frame.addEventListener('load', () => {
    scene = frame.contentWindow.lane;
    scene.place(current);
    resolve();
  }, { once: true }));
  parent.append(frame);
  return {
    place(cell) { current = cell; scene?.place(cell); },
    async read() { await loaded; return scene.read(); },
    destroy() { scene?.destroy(); frame.remove(); },
  };
}

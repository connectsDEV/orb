import { CANVAS, Core, Game, Scene } from 'phaser';

let position = 4, beacon;
const center = cell => cell * 80 + 40;
class Lane extends Scene {
  create() {
    for (let cell = 0; cell < 9; cell++) {
      this.add.rectangle(center(cell), 64, 72, 82, 0x314960);
      this.add.rectangle(center(cell), 97, 24, 4, 0x9ab2ca);
    }
    beacon = this.add.rectangle(center(position), 58, 36, 36, 0xb9f990).setAngle(45);
  }
}
const game = new Game({
  type: CANVAS, width: 720, height: 128, scene: Lane, backgroundColor: '#172230',
  audio: { noAudio: true }, input: { keyboard: false, mouse: false, touch: false },
  autoFocus: false, banner: false, fps: { target: 30, forceSetTimeOut: true },
});

window.lane = {
  place(cell) { position = cell; beacon?.setX(center(cell)); },
  // Read the drawn diamond, not the requested game coordinate.
  read() {
    return new Promise(resolve => game.events.once(Core.Events.POST_RENDER, () => {
      const pixels = game.canvas.getContext('2d').getImageData(0, 58, 720, 1).data;
      const matches = [];
      for (let cell = 0; cell < 9; cell++) {
        const offset = 4 * center(cell);
        if (pixels[offset] === 185 && pixels[offset + 1] === 249 && pixels[offset + 2] === 144) matches.push(cell);
      }
      resolve(matches.length === 1 ? matches[0] : null);
    }));
  },
  destroy: () => game.destroy(true),
};

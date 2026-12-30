/**
 * Bind a read-only map of stable entity IDs to sprites in one Phaser Scene.
 * `createSprite(scene, entity)` initializes a sprite; `updateSprite(scene,
 * sprite, entity)` updates it in place. Call attach(scene) from create(),
 * including after restart, to replay the latest snapshot into that scene.
 * Pass null to render() to clear the sprites. Abort the signal to dispose.
 * Both methods return false after abort; attach also refuses a second live scene.
 */
export function createSceneBinding({ signal, createSprite, updateSprite }) {
  let attached = null;
  let entities = null;

  function destroySprite(scene, sprite) {
    scene.tweens.killTweensOf(sprite);
    sprite.destroy();
  }

  function paint() {
    const { scene, sprites } = attached;
    for (const [id, sprite] of sprites) {
      if (!entities?.has(id)) {
        sprites.delete(id);
        destroySprite(scene, sprite);
      }
    }
    if (!entities) return;
    for (const [id, entity] of entities) {
      const sprite = sprites.get(id);
      if (sprite) updateSprite(scene, sprite, entity);
      else sprites.set(id, createSprite(scene, entity));
    }
  }

  function detach() {
    const { events } = attached.scene;
    attached = null;
    events.off('shutdown', detach);
    events.off('destroy', detach);
  }

  signal.addEventListener('abort', () => {
    entities = null;
    if (!attached) return;
    const { scene, sprites } = attached;
    detach();
    for (const sprite of sprites.values()) destroySprite(scene, sprite);
  }, { once: true });

  return {
    attach(scene) {
      if (signal.aborted || attached) return false;
      attached = { scene, sprites: new Map() };
      scene.events.once('shutdown', detach);
      scene.events.once('destroy', detach);
      paint();
      return true;
    },
    render(next) {
      if (signal.aborted) return false;
      entities = next;
      if (attached) paint();
      return true;
    },
  };
}

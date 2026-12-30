const neutral = Object.freeze({ x: 0, z: 0, interactions: 0 });
const controlNames = ['left', 'right', 'up', 'down', 'interact'];
const axis = value => Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0;

function standardPad(window) {
  const pad = window.navigator.getGamepads?.()[0];
  return pad?.connected && pad.mapping === 'standard' ? pad : null;
}

/** Bind controls to a dedicated, focusable game surface. */
export function mountInput(surface, { touch = {}, readGamepad } = {}) {
  const document = surface.ownerDocument;
  const window = document.defaultView;
  function readPad() {
    const override = readGamepad?.();
    return override === undefined ? standardPad(window) : override;
  }
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  const keys = new Set();
  const pointers = new Map();
  let interactions = 0;
  let down = false;
  let gamepadIndex;
  let gamepadReady = false;
  let gamepadHeld = false;
  let gamepadX = 0;
  let gamepadZ = 0;
  let disposed = false;

  const focused = () => !document.hidden && document.hasFocus() && surface.contains(document.activeElement);
  const touchHeld = name => {
    for (const pointer of pointers.values()) if (pointer.name === name) return true;
    return false;
  };
  function updateInteraction() {
    const held = keys.has('Space') || gamepadHeld || touchHeld('interact');
    if (held && !down) interactions++;
    down = held;
  }
  function resetPad() {
    gamepadIndex = undefined;
    gamepadReady = gamepadHeld = false;
    gamepadX = gamepadZ = 0;
  }
  function refreshPad() {
    const pad = readPad();
    if (!pad || gamepadIndex !== pad.index) resetPad();
    gamepadIndex = pad?.index;
    const x = axis(pad?.axes[0]), z = axis(pad?.axes[1]);
    const stickNeutral = Math.hypot(x, z) <= 0.2;
    const pressed = pad?.buttons[0]?.pressed === true;
    if (pad && stickNeutral && !pressed) gamepadReady = true;
    gamepadX = gamepadReady && !stickNeutral ? x : 0;
    gamepadZ = gamepadReady && !stickNeutral ? z : 0;
    gamepadHeld = gamepadReady && pressed;
    updateInteraction();
  }
  function releasePointer(id) {
    const pointer = pointers.get(id);
    if (!pointer) return;
    pointers.delete(id);
    if (pointer.button.hasPointerCapture(id)) pointer.button.releasePointerCapture(id);
  }
  function clear() {
    keys.clear();
    for (const id of pointers.keys()) releasePointer(id);
    down = false;
    interactions = 0;
    resetPad();
  }

  surface.addEventListener('keydown', event => {
    switch (event.code) {
      case 'KeyA': case 'KeyD': case 'KeyW': case 'KeyS':
      case 'ArrowLeft': case 'ArrowRight': case 'ArrowUp': case 'ArrowDown': case 'Space':
        if (!focused() || event.altKey || event.ctrlKey || event.metaKey ||
            event.target.isContentEditable || event.target.matches?.('input, select, textarea')) return;
        event.preventDefault();
        if (event.repeat || keys.has(event.code)) return;
        // Resolve handoffs before changing the digital hold, not at the next render poll.
        if (event.code === 'Space') refreshPad();
        keys.add(event.code);
        if (event.code === 'Space') updateInteraction();
    }
  }, options);
  surface.addEventListener('keyup', event => {
    if (!keys.has(event.code)) return;
    event.preventDefault();
    if (event.code === 'Space' && focused()) refreshPad();
    keys.delete(event.code);
    if (event.code === 'Space') updateInteraction();
  }, options);
  surface.addEventListener('focusout', event => {
    if (!surface.contains(event.relatedTarget)) clear();
  }, options);
  window.addEventListener('blur', clear, options);
  window.addEventListener('gamepaddisconnected', event => {
    if (event.gamepad.index !== gamepadIndex) return;
    resetPad();
    updateInteraction();
  }, options);
  document.addEventListener('visibilitychange', () => { if (document.hidden) clear(); }, options);

  for (const name of controlNames) {
    const button = touch[name];
    if (!button) continue;
    button.addEventListener('pointerdown', event => {
      if (event.button !== 0 || pointers.has(event.pointerId)) return;
      if (!focused()) surface.focus({ preventScroll: true });
      if (!focused()) return;
      event.preventDefault();
      button.setPointerCapture(event.pointerId);
      if (name === 'interact') refreshPad();
      pointers.set(event.pointerId, { name, button });
      if (name === 'interact') updateInteraction();
    }, options);
    const end = event => {
      if (pointers.get(event.pointerId)?.button !== button) return;
      if (name === 'interact' && focused()) refreshPad();
      releasePointer(event.pointerId);
      if (name === 'interact') updateInteraction();
    };
    button.addEventListener('pointerup', end, options);
    button.addEventListener('pointercancel', end, options);
    button.addEventListener('lostpointercapture', end, options);
  }

  return {
    sample() {
      if (disposed) return neutral;
      if (!focused()) {
        clear();
        return neutral;
      }
      refreshPad();
      let x = gamepadX, z = gamepadZ;

      if (keys.has('ArrowLeft') || keys.has('KeyA') || touchHeld('left')) x--;
      if (keys.has('ArrowRight') || keys.has('KeyD') || touchHeld('right')) x++;
      if (keys.has('ArrowUp') || keys.has('KeyW') || touchHeld('up')) z--;
      if (keys.has('ArrowDown') || keys.has('KeyS') || touchHeld('down')) z++;
      const length = Math.hypot(x, z);
      const count = interactions;
      interactions = 0;
      if (length === 0 && count === 0) return neutral;
      return length > 1 ? { x: x / length, z: z / length, interactions: count } : { x, z, interactions: count };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      listeners.abort();
      clear();
    },
  };
}

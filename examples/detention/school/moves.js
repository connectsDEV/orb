globalThis.Moves = (() => {
  "use strict";

  const left = [-1, 0],
    right = [1, 0],
    up = [0, -1],
    down = [0, 1];
  const keys = new Map([
    ["KeyA", left],
    ["ArrowLeft", left],
    ["KeyD", right],
    ["ArrowRight", right],
    ["KeyW", up],
    ["ArrowUp", up],
    ["KeyS", down],
    ["ArrowDown", down],
  ]);
  const idle = Object.freeze({ x: 0, y: 0 });

  function bind(pad, onTakeover) {
    const knob = pad.firstElementChild;
    const held = new Map();
    let pointer = null,
      order = 0,
      stickX = 0,
      stickY = 0,
      stickXOrder = 0,
      stickYOrder = 0,
      input = idle;

    function update() {
      // Each axis belongs to its newest still-held direction. A release reveals
      // the older direction rather than making two opposite keys cancel out.
      let x = stickX,
        y = stickY,
        xOrder = stickXOrder,
        yOrder = stickYOrder;
      for (const [code, pressed] of held) {
        const [dx, dy] = keys.get(code);
        if (dx && pressed > xOrder) {
          x = dx;
          xOrder = pressed;
        }
        if (dy && pressed > yOrder) {
          y = dy;
          yOrder = pressed;
        }
      }
      if (x !== input.x || y !== input.y) input = x || y ? Object.freeze({ x, y }) : idle;
    }

    function keydown(event) {
      if (!keys.has(event.code)) return false;
      event.preventDefault();
      // A repeat can belong to a key held before pause, blur or a route request.
      if (!event.repeat && !held.has(event.code)) {
        held.set(event.code, ++order);
        update();
        onTakeover();
      }
      return true;
    }

    document.addEventListener("keyup", (event) => {
      if (held.delete(event.code)) update();
    }, true);

    function drag(event) {
      if (event.pointerId !== pointer) return;
      const box = pad.getBoundingClientRect();
      const dx = event.clientX - box.left - box.width / 2;
      const dy = event.clientY - box.top - box.height / 2;
      const length = Math.hypot(dx, dy);
      const reach = box.width * 0.27;
      const scale = Math.max(reach, length);
      const x = length > reach * 0.15 ? dx / scale : 0;
      const y = length > reach * 0.15 ? dy / scale : 0;
      const newX = x && Math.sign(x) !== Math.sign(stickX);
      const newY = y && Math.sign(y) !== Math.sign(stickY);
      if (newX || newY) order++;
      if (!x || newX) stickXOrder = x ? order : 0;
      if (!y || newY) stickYOrder = y ? order : 0;
      stickX = x;
      stickY = y;
      knob.style.transform = x || y ? `translate(${x * box.width * 0.28}px,${y * box.height * 0.28}px)` : "";
      update();
      if (newX || newY) onTakeover();
    }

    function releaseStick() {
      if (pointer === null) return;
      const id = pointer;
      pointer = null;
      stickX = stickY = stickXOrder = stickYOrder = 0;
      knob.style.transform = "";
      if (pad.hasPointerCapture(id)) pad.releasePointerCapture(id);
    }

    pad.addEventListener("pointerdown", (event) => {
      if (pointer !== null || event.button !== 0) return;
      event.preventDefault();
      pointer = event.pointerId;
      pad.setPointerCapture(pointer);
      drag(event);
    });
    pad.addEventListener("pointermove", drag);
    for (const name of ["pointerup", "pointercancel", "lostpointercapture"]) {
      pad.addEventListener(name, (event) => {
        if (event.pointerId !== pointer) return;
        releaseStick();
        update();
      });
    }

    function reset() {
      held.clear();
      releaseStick();
      order = 0;
      input = idle;
    }

    return { reset, read: () => input, down: keydown };
  }

  return Object.freeze({ bind });
})();

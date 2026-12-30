import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mountInput } from '@bagle/room/input';

const neutral = { x: 0, z: 0, interactions: 0 };

class Surface extends EventTarget {
  constructor(doc, parent = null) {
    super();
    this.ownerDocument = doc;
    this.parent = parent;
  }
  contains(target) { return target === this || Boolean(target?.parent && this.contains(target.parent)); }
  focus() { this.ownerDocument.activeElement = this; }
  setPointerCapture(id) { this.capture = id; }
  hasPointerCapture(id) { return this.capture === id; }
  releasePointerCapture() { this.capture = undefined; }
}

function controls(t) {
  const doc = new EventTarget();
  doc.defaultView = new EventTarget();
  doc.hasFocus = () => true;
  const surface = new Surface(doc);
  const right = new Surface(doc, surface);
  const up = new Surface(doc, surface);
  const interact = new Surface(doc, surface);
  const outside = new Surface(doc);
  const pads = [null, null];
  doc.defaultView.navigator = { getGamepads: () => pads };
  const mapping = mountInput(surface, { touch: { right, up, interact } });
  t.after(() => mapping.dispose());
  function send(target, type, fields) {
    const event = Object.assign(new Event(type, { cancelable: true }), fields);
    target.dispatchEvent(event);
    return event.defaultPrevented;
  }
  return {
    doc, surface, right, up, interact, outside, ...mapping,
    key: (type, code, repeat = false) => send(surface, type, { code, repeat }),
    pointer: (target, type, pointerId = 1) => send(target, type, { pointerId, button: 0 }),
    blur() { outside.focus(); send(surface, 'focusout', { relatedTarget: outside }); },
    gamepad(x, z, pressed = false, index = 0) {
      pads[index] = { index, connected: true, mapping: 'standard', axes: [x, z], buttons: [{ pressed }] };
    },
    unplug(index = 0) {
      const gamepad = pads[index];
      pads[index] = null;
      send(doc.defaultView, 'gamepaddisconnected', { gamepad });
    },
  };
}

test('keyboard, multitouch and standard gamepad use the same bounded movement', t => {
  const c = controls(t);
  assert.equal(c.key('keydown', 'ArrowRight'), false, 'do not claim keys outside the focused surface');
  c.surface.focus();
  assert.equal(c.key('keydown', 'ArrowRight'), true);
  assert.deepEqual(c.sample(), { ...neutral, x: 1 });
  c.key('keydown', 'KeyW');
  const diagonal = c.sample();
  assert.ok(Math.abs(diagonal.x - Math.SQRT1_2) < 1e-12);
  assert.ok(Math.abs(diagonal.z + Math.SQRT1_2) < 1e-12);
  c.key('keyup', 'ArrowRight');
  c.key('keyup', 'KeyW');
  c.pointer(c.right, 'pointerdown');
  assert.deepEqual(c.sample(), { ...neutral, x: 1 });
  c.pointer(c.up, 'pointerdown', 2);
  assert.deepEqual(c.sample(), diagonal);
  c.pointer(c.right, 'pointercancel');
  c.pointer(c.up, 'lostpointercapture', 2);
  assert.deepEqual(c.sample(), neutral);
  c.gamepad(0.1, -0.1);
  assert.deepEqual(c.sample(), neutral);
  c.gamepad(1, 0);
  assert.deepEqual(c.sample(), { ...neutral, x: 1 });
  c.gamepad(1, -1);
  assert.deepEqual(c.sample(), diagonal);
  c.key('keydown', 'ArrowRight');
  const combined = c.sample();
  assert.ok(Math.abs(combined.x - 2 / Math.sqrt(5)) < 1e-12);
  assert.ok(Math.abs(combined.z + 1 / Math.sqrt(5)) < 1e-12);
  c.key('keyup', 'ArrowRight');
  c.gamepad(Infinity, NaN);
  assert.deepEqual(c.sample(), neutral);
});

test('held controls share one edge and a release rearms the interaction', t => {
  const c = controls(t);
  c.surface.focus();
  c.gamepad(0, 0);
  c.sample();
  c.key('keydown', 'Space');
  assert.equal(c.sample().interactions, 1);
  c.key('keydown', 'Space', true);
  c.pointer(c.interact, 'pointerdown');
  c.gamepad(0, 0, true);
  assert.equal(c.sample().interactions, 0);
  c.key('keyup', 'Space');
  c.pointer(c.interact, 'pointerup');
  assert.equal(c.sample().interactions, 0, 'gamepad still holds the same interaction');
  c.gamepad(0, 0);
  c.sample();
  c.gamepad(0, 0, true);
  assert.equal(c.sample().interactions, 1);
  assert.equal(c.sample().interactions, 0);
  c.gamepad(0, 0);
  c.sample();
  c.pointer(c.interact, 'pointerdown');
  c.pointer(c.interact, 'pointerup');
  c.pointer(c.interact, 'pointerdown');
  c.pointer(c.interact, 'pointerup');
  assert.equal(c.sample().interactions, 2, 'separate taps between samples are not lost');
});

test('a gamepad hold overlapping a keyboard or pointer release is not another interaction', t => {
  const c = controls(t);
  c.surface.focus();
  c.gamepad(0, 0);
  c.key('keydown', 'Space');
  assert.equal(c.sample().interactions, 1);
  c.gamepad(0, 0, true);
  c.key('keyup', 'Space');
  assert.equal(c.sample().interactions, 0, 'Space was still held when the gamepad button went down');

  c.gamepad(0, 0);
  c.pointer(c.interact, 'pointerdown');
  assert.equal(c.sample().interactions, 1, 'a fresh pointer press counts even without an intervening poll');
  c.gamepad(0, 0, true);
  c.pointer(c.interact, 'pointercancel');
  assert.equal(c.sample().interactions, 0, 'touch was still held when the gamepad button went down');

  c.gamepad(0, 0);
  c.sample();
  c.gamepad(0, 0, true);
  assert.equal(c.sample().interactions, 1, 'a full release rearms the gamepad');
});

test('an unrelated gamepad disconnect does not interrupt slot-zero input', t => {
  const c = controls(t);
  c.surface.focus();
  c.gamepad(0, 0);
  c.gamepad(0, 0, false, 1);
  c.sample();
  c.gamepad(1, 0, true);
  assert.deepEqual(c.sample(), { ...neutral, x: 1, interactions: 1 });
  c.unplug(1);
  assert.deepEqual(c.sample(), { ...neutral, x: 1 });
  c.unplug();
  c.gamepad(1, 0, true);
  assert.deepEqual(c.sample(), neutral, 'a replacement pad must first be observed neutral');
});

test('focus loss discards held state and unconsumed edges; teardown detaches every control', t => {
  const c = controls(t);
  c.surface.focus();
  c.key('keydown', 'Space');
  c.key('keydown', 'ArrowLeft');
  c.pointer(c.up, 'pointerdown');
  c.gamepad(0, 0);
  assert.equal(c.sample().interactions, 1);
  c.gamepad(1, 0, true);
  c.sample();
  c.key('keyup', 'Space');
  c.gamepad(0, 0);
  c.sample();
  c.key('keydown', 'Space');
  c.gamepad(1, 0, true);
  c.blur();
  assert.deepEqual(c.sample(), neutral);
  assert.equal(c.up.hasPointerCapture(1), false);
  c.surface.focus();
  c.key('keydown', 'Space', true);
  c.key('keydown', 'ArrowLeft', true);
  assert.deepEqual(c.sample(), neutral, 'held inputs cannot resume simply by refocusing');
  c.gamepad(0, 0);
  c.sample();
  c.gamepad(1, 0, true);
  assert.deepEqual(c.sample(), { ...neutral, x: 1, interactions: 1 });
  c.unplug();
  c.gamepad(0, 0, true);
  assert.deepEqual(c.sample(), neutral, 'replacing a controller while held cannot create an edge');
  c.doc.defaultView.dispatchEvent(new Event('blur'));
  assert.deepEqual(c.sample(), neutral);
  c.pointer(c.up, 'pointerdown');
  c.dispose();
  assert.equal(c.key('keydown', 'ArrowLeft'), false);
  assert.equal(c.pointer(c.interact, 'pointerdown'), false);
  assert.equal(c.up.hasPointerCapture(1), false);
  assert.deepEqual(c.sample(), neutral);
});

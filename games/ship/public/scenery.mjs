import { button, corridor, links, rooms } from './deck.mjs';

const ink = '#121922';
const gasket = '#282f39';
const ice = '#a1dbe3';
const cream = '#eee1b9';
const yellow = '#c7a34f';
const tau = 2 * Math.PI;
const half = corridor / 2;
const boxes = rooms.map(({ x, y, w, h }) => ({ l: x - w / 2, r: x + w / 2, t: y - h / 2, b: y + h / 2 }));
const halls = links.map(([i, j]) => {
  const a = rooms[i],
    b = rooms[j];
  if (a.y === b.y) {
    const [left, right] = a.x < b.x ? [i, j] : [j, i];
    return { l: boxes[left].r, r: boxes[right].l, t: a.y - half, b: a.y + half, across: true };
  }
  const [top, bottom] = a.y < b.y ? [i, j] : [j, i];
  return { l: a.x - half, r: a.x + half, t: boxes[top].b, b: boxes[bottom].t, across: false };
});

// Cut the joined perimeter once. Portal edges are never stroked as walls.
let shell;
function buildShell() {
  const parts = [...boxes, ...halls];
  const xs = [...new Set(parts.flatMap(({ l, r }) => [l, r]))].sort((a, b) => a - b);
  const ys = [...new Set(parts.flatMap(({ t, b }) => [t, b]))].sort((a, b) => a - b);
  const cells = ys
    .slice(0, -1)
    .map((y, j) =>
      xs
        .slice(0, -1)
        .map((x, i) => parts.some(({ l, r, t, b }) => l <= x && r >= xs[i + 1] && t <= y && b >= ys[j + 1])),
    );
  const shape = new Path2D();
  for (const { l, r, t, b } of parts) shape.rect(l, t, r - l, b - t);
  const edges = [];
  const sides = [new Path2D(), new Path2D(), new Path2D(), new Path2D()];
  const border = new Path2D();
  // Work a whole row or column at a time so the structural seams do not fragment
  // where distant rooms happen to share a grid coordinate.
  for (let side = 0; side < 4; side++) {
    const vertical = side % 2 === 1;
    const fixed = vertical ? xs : ys;
    const varying = vertical ? ys : xs;
    for (let i = 0; i < fixed.length; i++) {
      let start = -1;
      for (let j = 0; j < varying.length; j++) {
        const before = vertical ? cells[j]?.[i - 1] : cells[i - 1]?.[j];
        const after = vertical ? cells[j]?.[i] : cells[i]?.[j];
        const edge = j < varying.length - 1 && (side === 1 || side === 2 ? before && !after : after && !before);
        if (edge && start < 0) start = j;
        if (edge || start < 0) continue;
        const a = fixed[i],
          p = varying[start],
          q = varying[j];
        const points = vertical ? [a, p, a, q] : [p, a, q, a];
        edges.push({ side, x: points[0], y: points[1], length: q - p });
        for (const path of [sides[side], border]) {
          path.moveTo(points[0], points[1]);
          path.lineTo(points[2], points[3]);
        }
        start = -1;
      }
    }
  }
  return { shape, border, sides, edges };
}

function fillRect(g, x, y, w, h, color) {
  g.fillStyle = color;
  g.fillRect(x, y, w, h);
}

function paint(g, fill, stroke, weight) {
  if (fill) {
    g.fillStyle = fill;
    g.fill();
  }
  if (stroke) {
    g.strokeStyle = stroke;
    g.lineWidth = weight;
    g.stroke();
  }
}

function box(g, x, y, w, h, r, fill, stroke, weight = 3) {
  g.beginPath();
  g.roundRect(x, y, w, h, r);
  paint(g, fill, stroke, weight);
}

function oval(g, x, y, rx, ry, fill, stroke, weight = 3) {
  g.beginPath();
  g.ellipse(x, y, rx, ry, 0, 0, tau);
  paint(g, fill, stroke, weight);
}

function poly(g, points, fill, stroke, weight = 3) {
  g.beginPath();
  g.moveTo(points[0], points[1]);
  for (let i = 2; i < points.length; i += 2) g.lineTo(points[i], points[i + 1]);
  g.closePath();
  paint(g, fill, stroke, weight);
}

function line(g, x, y, xx, yy, color, weight = 2) {
  g.beginPath();
  g.moveTo(x, y);
  g.lineTo(xx, yy);
  paint(g, null, color, weight);
}

function arc(g, x, y, rx, ry, start, end, color, weight = 2) {
  g.beginPath();
  g.ellipse(x, y, rx, ry, 0, start, end);
  paint(g, null, color, weight);
}

function trace(g, path, color, weight) {
  g.strokeStyle = color;
  g.lineWidth = weight;
  g.stroke(path);
}

function metal(g, x, y, xx, yy, top, bottom) {
  const fill = g.createLinearGradient(x, y, xx, yy);
  fill.addColorStop(0, top);
  fill.addColorStop(1, bottom);
  return fill;
}

function bloom(g, x, y, radius, color) {
  const fill = g.createRadialGradient(x, y, 0, x, y, radius);
  fill.addColorStop(0, color);
  fill.addColorStop(1, '#0000');
  fillRect(g, x - radius, y - radius, radius * 2, radius * 2, fill);
}

function bolt(g, x, y, color = '#a4aab3') {
  oval(g, x, y, 2.6, 2.6, ink);
  oval(g, x - 0.5, y - 0.6, 1.25, 1.25, color);
}

// Floor color and tile rhythm change from room to room without changing its bounds.
const floorInk = {
  array: ['#707d88', '#4e5a68', '#a5b7c8', 45, 30],
  helm: ['#777e88', '#535964', '#b1b9ca', 55, 32],
  garden: ['#6d817d', '#495e60', '#a2b9ab', 38, 32],
  drive: ['#787980', '#555962', '#b4b1ad', 48, 31],
  hub: ['#818c9c', '#596576', '#b4c3d6', 48, 38],
  lab: ['#758990', '#52646e', '#b0cace', 37, 32],
  dock: ['#777e8a', '#555d6a', '#b4becd', 45, 29],
  cargo: ['#817e79', '#5c5a5e', '#c4bbae', 51, 33],
  coil: ['#747d90', '#50586b', '#aebbd2', 49, 29],
};

function roomFloor(g, { id, x, y }, { l, r, t, b }) {
  const [top, bottom, edge, pitch, rise] = floorInk[id];
  g.save();
  g.beginPath();
  g.rect(l, t, r - l, b - t);
  g.clip();
  fillRect(g, l, t, r - l, b - t, metal(g, l, t, r, b, top, bottom));
  for (let yy = t + 9, row = 0; yy < b; yy += rise, row++) {
    for (let xx = l + 9 - (row % 2) * Math.floor(pitch / 2), col = 0; xx < r; xx += pitch, col++) {
      const shade = (col * 17 + row * 31) % 7;
      box(
        g,
        xx,
        yy,
        pitch - 1,
        rise - 1,
        1.5,
        shade < 2 ? '#e9eef112' : shade < 4 ? '#111b2b13' : null,
        '#242e4070',
        1,
      );
      line(g, xx + 3, yy + 1.5, xx + pitch - 4, yy + 1.5, '#e5edf328', 1);
    }
  }
  bloom(g, x - 23, y - 24, Math.min(r - l, b - t) * 0.62, `${edge}32`);
  if (id === 'hub') atriumFloor(g, x, y, l, r, t, b);
  g.restore();
}

function atriumFloor(g, x, y, l, r, t, b) {
  // Service panels and flush inlays connect the meeting dais to the four hatches.
  poly(
    g,
    [
      l,
      y - 18,
      x - 77,
      y - 18,
      x - 49,
      y - 45,
      x - 18,
      y - 62,
      x - 18,
      t,
      x + 18,
      t,
      x + 18,
      y - 62,
      x + 49,
      y - 45,
      x + 77,
      y - 18,
      r,
      y - 18,
      r,
      y + 18,
      x + 77,
      y + 18,
      x + 49,
      y + 45,
      x + 18,
      y + 62,
      x + 18,
      b,
      x - 18,
      b,
      x - 18,
      y + 62,
      x - 49,
      y + 45,
      x - 77,
      y + 18,
      l,
      y + 18,
    ],
    '#38495746',
    '#34445484',
    1.5,
  );
  for (const sx of [-1, 1])
    for (const sy of [-1, 1]) {
      line(g, x + sx * 84, y + sy * 12, x + sx * 162, y + sy * 12, '#c1cbd44d', 1.5);
      line(g, x + sx * 12, y + sy * 62, x + sx * 12, y + sy * 93, '#c1cbd44d', 1.5);
    }
  oval(g, x, y, 64, 59, '#545f6e', '#323c4d', 2);
  oval(g, x, y, 57, 52, '#677484', '#8a98aa', 1.3);
  for (let i = 0; i < 8; i++) {
    const a = ((i + 0.5) * tau) / 8;
    bolt(g, x + 60 * Math.cos(a), y + 55 * Math.sin(a));
  }
}

function corridorFloor(g, span) {
  fillRect(g, 0, 0, span, corridor, metal(g, 0, 0, 0, corridor, '#626e78', '#48545f'));
  for (let x = 0; x < span; x += 25) {
    const w = Math.min(24, span - x);
    box(g, x, 13, w, corridor - 26, 1.5, x % 2 ? '#c4d3e019' : '#a9bfd01f', '#303b49', 1.2);
    if (w > 13) line(g, x + 5, 16, x + w - 5, 16, '#cbd7e444', 1);
  }
  for (const y of [11, corridor - 11]) {
    line(g, 2, y, span - 2, y, '#232b34', 6);
    line(g, 4, y - 1, span - 4, y - 1, '#8899ab', 1.5);
  }
}

function hatch(g, end) {
  g.save();
  g.translate(end, 0);
  // The flush sill and tucked-away cheeks never close off the traversable lane.
  box(g, -5, 6, 10, corridor - 12, 2, '#454e5b', ink, 2);
  for (let y = 18; y < corridor - 15; y += 9) line(g, -2.5, y + 2, 2.5, y - 2, '#c7a96b', 1.6);
  for (const y of [9, corridor - 9]) {
    box(g, -9, y - 7, 18, 14, 3, '#806a44', ink, 2.5);
    box(g, -9, y - 10, 18, 13, 2, yellow, ink, 2.5);
    line(g, -5, y - 7, 4, y - 7, cream, 1.6);
    line(g, 2, y + 1, 6, y - 3, '#544d40', 2.5);
  }
  g.restore();
}

function wallArt(g, { border, sides, edges }) {
  trace(g, border, ink, 14);
  for (let i = 0; i < sides.length; i++) {
    trace(g, sides[i], ['#737e8a', '#4e5b68', '#35414e', '#606c79'][i], 9);
  }
  for (const { side, x, y, length } of edges) {
    g.save();
    g.translate(x, y);
    if (side % 2) g.rotate(Math.PI / 2);
    const inner = side === 0 || side === 1 ? 1 : -1;
    line(g, 0, inner * 4.5, length, inner * 4.5, '#1d2630', 2.5);
    line(g, 3, -inner * 2.5, length - 3, -inner * 2.5, side === 2 ? '#657381' : '#a3afb9', 1.1);
    if (length > 31)
      for (let u = 12; u <= length - 12; u += Math.max(21, (length - 24) / Math.ceil(length / 42))) {
        bolt(g, u, 0.3, side < 2 ? '#bac4ca' : '#8b99a8');
      }
    g.restore();
  }
}

function casing(g, x, y, w, h, r, face, depth = '#404a56') {
  box(g, x + 1, y + 6, w + 2, h + 1, r, '#15202b55');
  box(g, x, y + 4, w, h, r, depth, ink, 2.5);
  box(g, x, y, w, h, r, face, ink, 2.5);
  line(g, x + r, y + 2, x + w - r, y + 2, '#ecf1f271', 1.2);
}

function grill(g, x, y, w, h, color = '#687481') {
  casing(g, x, y, w, h, 4, color);
  for (let xx = x + 6; xx <= x + w - 5; xx += 5) {
    line(g, xx, y + 5, xx, y + h - 4, '#26303a', 2.5);
  }
}

function tube(g, points, color, size = 8) {
  g.beginPath();
  g.moveTo(points[0], points[1]);
  for (let i = 2; i < points.length; i += 2) g.lineTo(points[i], points[i + 1]);
  paint(g, null, ink, size + 5);
  paint(g, null, color, size);
  paint(g, null, '#dbe3e444', 1.4);
}

const displays = {
  array: [-6, -61, 56, 27, '#8595a1', ice],
  helm: [51, -68, 76, 27, '#989282', '#e6c580'],
  garden: [-87, -61, 43, 26, '#82958d', '#b4d5ae'],
  drive: [42, -75, 73, 26, '#92837b', '#e0b592'],
  hub: [-142, -67, 53, 24, '#8e9aa6', '#aad4db'],
  lab: [-97, -68, 57, 25, '#829ba8', '#a5ddd0'],
  dock: [31, -60, 56, 29, '#8993a3', '#b8c7df'],
  cargo: [70, -62, 46, 23, '#928d82', '#e6c588'],
  coil: [-106, -60, 65, 27, '#8290a2', ice],
};

function consoleFrame(g, [x, y, w, h, casingColor, light]) {
  casing(g, x, y, w, h, 7, casingColor);
  box(g, x + 5, y + 5, w - 10, h - 11, 2, '#263946', ink, 2);
  line(g, x + 9, y + h + 2, x + w - 9, y + h + 2, light, 2);
}

function readout(g, [x, y, w, h, , color], t) {
  const inset = x + 10,
    base = y + h - 9;
  for (let i = 0; i < 5; i++) {
    const level = 3 + 5 * (0.5 + 0.5 * Math.sin(t * 3.1 + x + i * 1.45));
    line(g, inset + i * 4.7, base, inset + i * 4.7, base - level, color, 1.6);
  }
  line(g, x + w - 13, base - 4, x + w - 10, base - 4, '#b5a2db', 2);
  if (Math.sin(t * 3.6 + x) > -0.4) line(g, x + w - 13, base, x + w - 10, base, cream, 2);
}

function dish(g) {
  tube(g, [-91, -10, -91, -49, -83, -57, -57, -57], '#7a8d9c', 7);
  casing(g, -88, -66, 46, 54, 6, '#72838f');
  oval(g, -64, -43, 17, 16, '#3c4c5a', ink);
  g.save();
  g.translate(-64, -45);
  g.rotate(-0.38);
  g.beginPath();
  g.moveTo(-23, -13);
  g.bezierCurveTo(-26, 3, -13, 17, 0, 18);
  g.bezierCurveTo(14, 18, 25, 5, 23, -13);
  g.closePath();
  paint(g, '#768d9c', ink, 2.5);
  oval(g, 0, -12, 23, 9, '#abbdc8', ink, 2.5);
  arc(g, 0, -12, 17, 5, 0.15, 2.96, '#6e8695', 1.4);
  tube(g, [0, -10, 1, -20, 9, -25], '#859eaa', 4);
  oval(g, 10, -25, 4, 3.5, ice, ink, 2);
  g.restore();
}

function commandBank(g, x, y, flip) {
  g.save();
  g.translate(x, y);
  g.scale(flip, 1);
  poly(g, [-4, -13, 69, -13, 87, 5, 80, 22, 1, 22, -7, 10], '#3b414a', ink, 2.5);
  poly(g, [-4, -18, 65, -18, 85, 1, 76, 14, 0, 14, -8, 5], '#8e8e87', ink, 2.5);
  poly(g, [5, -12, 61, -12, 74, 0, 69, 7, 6, 7, 1, 2], '#273742', ink, 2);
  line(g, 5, -15, 60, -15, '#d1d0c1', 1.25);
  for (let i = 0; i < 5; i++) line(g, 8 + i * 7, 2, 10 + i * 7, -4, i % 2 ? yellow : '#a1bdb9', 1.7);
  oval(g, 58, -2, 8, 4, '#465e69', '#98b6c4', 1.2);
  g.restore();
}

const beds = [
  [22, -62],
  [79, -16],
  [-67, 49],
];
function planter(g, x, y, seed) {
  casing(g, x - 18, y - 10, 36, 26, 3, '#859594');
  box(g, x - 14, y - 7, 28, 19, 3, '#3f4b41', ink, 2);
  for (let j = 0; j < 3; j++) {
    const px = x - 9 + j * 9,
      py = y + (j % 2) * 4;
    g.save();
    g.translate(px, py);
    g.rotate((j - 1) * 0.32 + seed * 0.13);
    g.beginPath();
    g.moveTo(0, 8);
    g.bezierCurveTo(-18, 1, -15, -8, -10, -9);
    g.quadraticCurveTo(-5, -11, -2, -5);
    g.bezierCurveTo(-6, -21, 9, -22, 7, -6);
    g.bezierCurveTo(19, -12, 20, 1, 0, 8);
    paint(g, ['#69907b', '#8fa679', '#517665'][(j + seed) % 3], '#34473e', 1.5);
    line(g, 0, 6, 2, -10, '#b9cc9b', 1);
    g.restore();
  }
  box(g, x - 13, y - 17, 26, 6, 2, '#62736e', ink, 2);
}

const flywheels = [
  [-98, -32, 25, '#b7ada0'],
  [91, 68, 22, '#b7ada0'],
];
function fanHousing(g, x, y, r) {
  oval(g, x + 3, y + 5, r + 3, r + 3, '#17202b61');
  oval(g, x, y + 3, r, r, '#46535e', ink, 2.8);
  oval(g, x, y, r, r, '#82919b', ink, 2.8);
  oval(g, x, y, r - 6, r - 6, '#2c3841', ink, 2);
  arc(g, x, y, r - 2, r - 2, 3.5, 5.1, '#bac4c8', 1.5);
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) bolt(g, x + sx * r * 0.68, y + sy * r * 0.68);
}

function spinFan(g, x, y, r, color, spin) {
  g.save();
  g.translate(x, y);
  g.rotate(spin);
  const s = r - 9;
  for (let i = 0; i < 5; i++) {
    g.beginPath();
    g.moveTo(-2, 1);
    g.quadraticCurveTo(-s * 0.36, -s * 0.64, -s * 0.16, -s);
    g.quadraticCurveTo(s * 0.63, -s, s * 0.45, -s * 0.52);
    g.lineTo(2, 1);
    g.closePath();
    paint(g, '#77848e', ink, 1.4);
    g.rotate(tau / 5);
  }
  oval(g, 0, 0, 4.8, 4.8, color, ink, 2.1);
  g.restore();
}

function plinth(g, x, y) {
  oval(g, x + 2, y + 7, 45, 44, '#15223071');
  oval(g, x, y + 5, 43, 42, '#475361', ink, 3.5);
  arc(g, x, y + 5, 40, 39, 0.34, 2.8, '#8796a3', 2.5);
  oval(g, x, y, 43, 42, metal(g, x - 25, y - 36, x + 23, y + 39, '#b0bdc8', '#798a9c'), ink, 3.5);
  oval(g, x, y, 36, 35, null, '#354653', 3);
  oval(g, x, y, 31, 30, metal(g, x, y - 30, x, y + 30, '#697e90', '#8093a4'), '#a0b2bc', 1.4);
}

function padLights(g, t) {
  const { x, y } = button;
  for (let i = 0; i < 4; i++) {
    const a = (i * Math.PI) / 2;
    g.globalAlpha = 0.83 + 0.15 * Math.sin(t * 1.4);
    arc(g, x, y, 36, 35, a + 0.09, a + 1.48, ice, 1.8);
  }
  g.globalAlpha = 1;
}

function flask(g, x, y, color, size) {
  g.save();
  g.translate(x, y);
  g.scale(size, size);
  box(g, -9, -12, 18, 28, 5, '#adbfca', ink, 2.25);
  box(g, -7, 3, 14, 11, [0, 0, 3, 3], color, '#526975', 1.2);
  box(g, -8, -14, 16, 5, 2, '#778695', ink, 1.8);
  line(g, -5, -6, -5, 1, '#eef4f7', 1.4);
  g.restore();
}

function vault(g) {
  casing(g, -87, -27, 41, 58, 6, '#8191a0');
  box(g, -83, -23, 33, 49, 5, '#a5b2bd', ink, 2.5);
  box(g, -79, -17, 25, 38, 3, '#657583', '#3c4958', 2);
  line(g, -66, -17, -66, 21, '#3b4957', 2);
  for (const y of [-12, 16]) line(g, -75, y, -58, y, '#a3b0b8', 2);
  oval(g, -66, 1, 6, 6, '#445360', ink, 2);
  oval(g, -66, 1, 2.5, 2.5, '#dbc783');
}

function crate(g, x, y, w, h, face, strapping) {
  casing(g, x, y, w, h, 3, face, '#53564f');
  box(g, x + 4, y + 5, w - 8, h - 9, 1.5, '#262c253c', '#5d6259', 1.2);
  line(g, x + 7, y + h - 8, x + w - 7, y + 8, '#40474066', 2.5);
  for (const dx of [7, w - 11]) {
    box(g, x + dx, y - 1, 4, h + 5, 1, strapping, '#505547', 1.2);
    line(g, x + dx + 1, y + 2, x + dx + 1, y + 6, '#d9d8bd', 1);
  }
}

const core = { x: 73, y: 45 };
function coil(g, { x, y }) {
  tube(g, [x - 9, y - 21, x - 9, -53, x + 11, -53, x + 24, -40, x + 24, y + 7], '#7b8f9d', 9);
  tube(g, [x - 16, y + 7, x - 27, y + 7, x - 42, y - 8], '#868d97', 8);
  oval(g, x + 3, y + 4, 30, 25, '#14202b71');
  oval(g, x, y + 3, 27, 23, '#465765', ink, 3);
  oval(g, x, y, 27, 23, '#838fa0', ink, 3);
  oval(g, x, y, 20, 16, '#3e5262', ink, 2.5);
  for (const sx of [-1, 1])
    for (const sy of [-1, 1]) {
      const xx = x + sx * 19,
        yy = y + sy * 14;
      box(g, xx - 4, yy - 4, 8, 8, 1, '#a6aeb2', ink, 1.8);
    }
}

function furnish(g, { id, x, y }) {
  switch (id) {
    case 'array':
      dish(g);
      grill(g, 60, 42, 30, 12);
      break;
    case 'helm':
      commandBank(g, -128, -49, 1);
      commandBank(g, 125, -33, -1);
      grill(g, -126, 54, 44, 13);
      grill(g, 83, 54, 44, 13);
      break;
    case 'garden':
      tube(g, [17, -66, 75, -66, 87, -54, 87, 47, 75, 59, 53, 59], '#758e85', 7);
      for (let i = 0; i < beds.length; i++) planter(g, beds[i][0], beds[i][1], i);
      casing(g, 45, 43, 43, 23, 4, '#84969d');
      box(g, 51, 47, 31, 12, 2, '#4d626b', ink, 2);
      line(g, 56, 54, 77, 54, '#a5c8b5', 1.7);
      break;
    case 'drive':
      tube(g, [-126, 59, -126, -66, -111, -81, -73, -81, -62, -70], '#8b9297', 10);
      tube(g, [118, -63, 124, -58, 124, 60, 111, 73, 95, 73], '#a29184', 9);
      for (const [x, y, r] of flywheels) fanHousing(g, x, y, r);
      grill(g, -106, 54, 46, 16);
      break;
    case 'hub':
      tube(g, [-147, 49, -147, 66, -134, 79, -104, 79], '#808f9d', 7);
      tube(g, [147, 49, 147, 66, 134, 79, 104, 79], '#808f9d', 7);
      grill(g, -129, 58, 28, 11);
      grill(g, 101, 58, 28, 11);
      casing(g, 92, -72, 53, 40, 4, '#82919d');
      grill(g, 101, -64, 35, 18);
      plinth(g, button.x - x, button.y - y);
      break;
    case 'lab':
      casing(g, 55, -73, 45, 72, 5, '#869caa');
      box(g, 61, -66, 33, 56, 3, '#536a77', ink, 2);
      flask(g, 77, -49, '#75afaa', 1.2);
      line(g, 69, -21, 85, -21, '#b6d3d3', 1.5);
      casing(g, 44, 47, 57, 26, 4, '#9cabb2');
      flask(g, 57, 53, '#ad9bae', 0.67);
      flask(g, 73, 53, '#c4af8b', 0.67);
      flask(g, 89, 53, '#75afaa', 0.67);
      break;
    case 'dock':
      tube(g, [-90, 49, -90, -45, -78, -57, -53, -57], '#82929f', 8);
      vault(g);
      grill(g, 47, 40, 39, 13);
      break;
    case 'cargo':
      casing(g, -123, -72, 77, 43, 4, '#878d88');
      crate(g, -116, -76, 34, 36, '#a6977f', '#c7af7b');
      crate(g, -80, -66, 29, 27, '#83928c', '#c8c2a6');
      crate(g, -108, -47, 33, 20, '#a6977f', '#c7af7b');
      casing(g, 55, 38, 70, 34, 4, '#848c89');
      crate(g, 60, 33, 32, 33, '#998b79', '#bea57b');
      crate(g, 95, 39, 25, 26, '#82918e', '#c7be96');
      grill(g, -117, 51, 37, 13);
      break;
    case 'coil':
      coil(g, core);
      grill(g, -109, 47, 37, 12);
      break;
  }
  consoleFrame(g, displays[id]);
}

export function paintDeck(g) {
  const { shape, border, sides, edges } = (shell ??= buildShell());
  g.save();
  g.lineJoin = 'round';
  g.lineCap = 'round';
  g.save();
  g.translate(0, 7);
  g.fillStyle = '#242b34';
  g.fill(shape);
  trace(g, border, '#10161d', 24);
  trace(g, border, '#34414b', 15);
  trace(g, border, '#54616d', 8);
  g.restore();
  g.fillStyle = gasket;
  g.fill(shape);
  for (let i = 0; i < rooms.length; i++) roomFloor(g, rooms[i], boxes[i]);
  for (const { l, r, t, b, across } of halls) {
    g.save();
    if (across) g.translate(l, t);
    else {
      g.translate(r, t);
      g.rotate(Math.PI / 2);
    }
    const span = across ? r - l : b - t;
    corridorFloor(g, span);
    g.restore();
  }
  g.save();
  g.clip(shape);
  g.save();
  g.translate(0, 4);
  trace(g, sides[0], '#18233065', 26);
  trace(g, sides[1], '#18233061', 18);
  trace(g, sides[2], '#18233048', 26);
  trace(g, sides[3], '#1823305c', 18);
  g.restore();
  g.restore();
  wallArt(g, { border, sides, edges });
  for (const { l, r, t, b, across } of halls) {
    g.save();
    if (across) g.translate(l, t);
    else {
      g.translate(r, t);
      g.rotate(Math.PI / 2);
    }
    hatch(g, 0);
    hatch(g, across ? r - l : b - t);
    g.restore();
  }
  for (const room of rooms) {
    g.save();
    g.translate(room.x, room.y);
    furnish(g, room);
    g.restore();
  }
  g.restore();
}

function growLights(g, t) {
  for (let i = 0; i < beds.length; i++) {
    const [x, y] = beds[i];
    g.globalAlpha = 0.82 + 0.15 * Math.sin(t * 1.8 + i * 1.9);
    bloom(g, x, y - 11, 18, '#c0d9c54c');
    line(g, x - 9, y - 14, x + 9, y - 14, '#d4e6d4', 1.8);
  }
  g.globalAlpha = 1;
}

function steam(g, t) {
  const pulse = t * 0.54;
  for (let i = 0; i < 4; i++) {
    const p = (pulse + i * 0.25) % 1;
    const x = -86 + 10 * p + Math.sin(p * 8 + i) * 5;
    const y = 57 - 30 * p;
    g.globalAlpha = Math.sin(p * Math.PI) * 0.55;
    bloom(g, x, y, 4 + p * 8, '#d5e0eaac');
  }
  g.globalAlpha = 1;
}

function energy(g, t, { x, y }) {
  const p = (Math.sin(t * 3.8) + 1) * 0.5;
  g.globalAlpha = 0.7 + 0.27 * p;
  bloom(g, x, y, 28, '#9accdf72');
  oval(g, x, y, 16, 12, '#628d9a', '#adc7d8', 1.5);
  arc(g, x, y, 12, 9, t * 2.1, t * 2.1 + 2.1, ice, 1.8);
  arc(g, x, y, 8, 6, -t * 2.4, -t * 2.4 + 1.5, '#b2c9dd', 1.6);
  oval(g, x, y, 2.3, 2.3, '#d4edf4');
  g.globalAlpha = 1;
}

export function animateDeck(g, timeSeconds) {
  g.save();
  g.lineJoin = 'round';
  g.lineCap = 'round';
  padLights(g, timeSeconds);
  for (const { id, x, y } of rooms) {
    g.save();
    g.translate(x, y);
    readout(g, displays[id], timeSeconds);
    switch (id) {
      case 'array': {
        const sweep = timeSeconds * 2.7;
        arc(g, -64, -42, 12, 5.5, sweep, sweep + 0.8, ice, 1.5);
        break;
      }
      case 'garden':
        growLights(g, timeSeconds);
        break;
      case 'drive':
        for (const [x, y, r, color] of flywheels) spinFan(g, x, y, r, color, timeSeconds * (x < 0 ? 5.2 : -7.6));
        steam(g, timeSeconds);
        break;
      case 'lab':
        for (let i = 0; i < 3; i++) {
          const phase = (timeSeconds * 0.68 + i * 0.33) % 1;
          oval(g, 77 + Math.sin(phase * tau + i) * 4, -36 - phase * 13, 2 - phase, 2 - phase, '#e4ffe6');
        }
        break;
      case 'coil':
        energy(g, timeSeconds, core);
        break;
    }
    g.restore();
  }
  g.restore();
}

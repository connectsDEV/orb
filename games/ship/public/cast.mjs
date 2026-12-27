const ink = '#172330';
const suit = 'accent';
const ceramic = '#8699a6';
const metal = '#4e6274';
const rubber = '#344455';
const seam = '#607888';
const shine = '#dce8ea';

// Both renderers use these cels; only the joint transforms move in-world.
const p = (d, fill, width = 1.45, stroke = ink) => ({ d, fill, width, stroke, path: null });
const f = (d, fill) => p(d, fill, 0);
const s = (d, stroke = ink, width = 0.95) => p(d, null, width, stroke);

const pack = [
  p('M-12-29h21q3 0 4 2l1.1 12.9q0 2.9-3 3.1h-22.2q-3.4-.2-3.4-3.3L-14-26q.2-3 2-3Z', rubber),
  p(
    'M-14.1-26.5h3.4v13.9h-3.9q-1.6 0-1.6-1.7l.3-9.6q.1-2.6 1.8-2.6ZM11.6-26.5h2.7q1.9 0 2 2.4l.5 9.4q0 2.1-2.1 2.1h-3.2Z',
    ceramic,
    1.2,
  ),
  s('M-15.7-21.1h4m23.8 0h4.4m-31.9 4.9h4.3m23.2 0h4.4', seam, 0.9),
];
const torso = [
  p(
    'M-9.1-29.3h18.2q4.5 1.5 4.1 6.2l-.8 8.3q-.5 4.5-3.6 5.6H-8.8q-3.1-1.1-3.6-5.6l-.8-8.3q-.4-4.7 4.1-6.2Z',
    suit,
  ),
  f('M8.8-28.5q3.7 1.3 3.6 5.3l-.8 8.5q-.5 4-2.9 4.7h-17q-1.6-.6-2.4-2.6h12q6.1 0 6.6-6.6Z', ceramic),
  p('M-8.3-25.1h16.6l-.7 5.5-2.6 2.3h-10l-2.6-2.3Z', rubber, 1.05),
  p('M-6.2-23.9h12.4L5.6-21H-5.6Z', 'accent', 0.85),
  s('M-3.6-18.8h1.3m1.1 0H.1', '#bdd2d5', 0.8),
  s('M-10.2-20.9l.4 3.3m19.9-3.3-.4 3.3', seam, 0.75),
];
const belt = [
  p('M-12.4-15.3q12.4 1.4 24.8 0l-.5 3.6q-11.9 1.6-23.8 0Z', rubber, 1.1),
  p('M-10.8-16.1l4.5.6-.3 4.5q0 .7-1 .7l-3.6-.4q-1-.2-.9-1.3Z', metal, 1.1),
  s('M-11.6-14l4.7.5', ceramic, 0.78),
  p('M7-15.5l4.4-.6.9 4.3q.1.8-.8.9l-3.5.5q-.9 0-1-.8Z', metal, 1.1),
  s('M7.5-13.5l4.1-.6', ceramic, 0.78),
  p('M-2.7-14.8h5.4v3.8h-5.4Z', ceramic, 0.95),
  s('M-1.2-12.9h2.4', shine, 0.8),
];
const shin = [
  p('M-3.8-1.9H3.6L4 2 3.4 7.7h-7.1L-4.1 2Z', suit, 1.3),
  f('M.6-1H3L3.2 2 2.8 6.7H.1Z', ceramic),
  p('M-3.5 2.1Q0 1.1 3.6 2.1l-.5 2.6q-2.8 1.3-6.2 0Z', metal, 0.95),
  s('M-1.8 2.8h3.6', ceramic, 0.75),
];
const shoe = [
  p('M-3.9 5.9h7l.6 2.5 2.8.8q1.4.7 1.4 2.4l-.3 1.4h-12q-.8 0-.8-1.2l.3-3.7Z', rubber, 1.4),
  p('M-4 6.2h7l.5 2.3-8 .1Z', ceramic, 0.85),
  s('M-4.1 11.8H6.9', ceramic, 0.75),
  s('M4.9 10.2l1 .3', shine, 0.75),
];
const sleeve = [
  p('M-2.4-2.2Q1.8-4.2 3.6-.6l1.1 6.3-.1 4.1-5.6 1.1Q-2.9 7-3.6 2Z', suit, 1.3),
  f('M1.6-.7Q3-.9 3.3.9l.6 4.8-.2 3.6-1.8.4Z', ceramic),
  p('M-3.3 1.2q3 .4 6.7-1l.6 2.6q-3.5 1.9-6.8 1Z', 'accent', 1),
  s('M-1.7 6.6q2.1.6 5.7-.5', seam, 0.85),
  p('M-1.8 8.8q2.7.6 6.4-1l.3 2.9q-3 1.1-6 1Z', metal, 0.97),
];
const glove = [
  p('M-1 11.1q2.9.2 5.6-.9l.9 2.5q.6 2.8-2.1 3.1-3.1.5-4.1-1.7-1.5.1-1.7-1.2-.2-1.3 1.4-1.8Z', rubber, 1),
  s('M1 12.4q1.7.3 3.3-.5', ceramic, 0.75),
];
const probe = [
  p('M-.6 12.4h10.2l.6 2H-.6Z', metal, 0.95),
  p('M3.8 11.3h5.5v4.3H3.8Z', ceramic, 1),
  f('M6.3 12.1h2.1v1H6.3Z', 'accent'),
  s('M10 13.5h3.1', '#cbdcdf', 1.15),
];
const helmet = [
  p(
    'M-18.9-40.7C-19.1-52.3-11.1-59.2 0-59.2s19.1 6.9 18.9 18.5c-.1 9.1-5.2 15.2-18.9 15.2s-18.8-6.1-18.9-15.2Z',
    suit,
    1.6,
  ),
  p(
    'M-16.4-41c-.2-9.8 6.8-15.9 16.4-15.9s16.6 6.1 16.4 15.9c-.1 7.2-3.8 12-16.4 12S-16.3-33.8-16.4-41Z',
    '#a9cbd6',
    1.12,
  ),
  f('M-15.7-41c0 5.4 3.3 9.9 8.7 10.6-3.7-4.1-4.4-13.5-1-22.5-4.8 2.6-7.7 6.5-7.7 11.9Z', '#88adbf'),
  p(
    'M-19.5-44.7h2.7v7.1h-2.5q-1.4-.2-1.4-1.6v-3.9q0-1.4 1.2-1.6Zm39 0h-2.7v7.1h2.5q1.4-.2 1.4-1.6v-3.9q0-1.4-1.2-1.6Z',
    suit,
    1.05,
  ),
];
const shield = [
  f(
    'M-15.3-43.1q0-6.6 5.5-10.3l3.8-1.6q-6.6 5.6-6.4 16.5l-2.6 1.4q-.6-2.8-.3-6Zm24.1-10.7q8.6 5 6.5 16l-2.3 3.6q2.6-9.2-4.2-19.6Z',
    'rgba(216,246,248,.27)',
  ),
  s('M-13.9-46.1q1-2.7 3.9-5.1m2.1-1.4 2.8-1.2m16.6 4.1q2.4 2.9 2.9 6.3', '#eaf7f8', 1.14),
  s('M11.1-38.6h2.6v-2m-2.6 4.1h1m-25.3-2.2h1.4', '#d2ffff', 0.72),
];
const collar = [
  p('M-13.2-29.1Q0-26.4 13.2-29.1l.7 3.9Q0-21.9-13.9-25.2Z', 'accent'),
  s('M-11.5-27.4q4 .9 7.7 1.1', shine, 0.9),
  p('M-2.6-27.1h5.2v2.2h-5.2Z', ceramic, 0.76),
];
const neck = [p('M-7.8-34.6h15.6l2.5 4.6q-10.3 1.2-20.6 0Z', rubber, 1.1)];
const face = (skin, shade, hair, hairline) => [
  p('M-10.4-44.3q0-9.2 10.4-9.2t10.4 9.2l-.5 7.6q-2.4 6.1-9.9 6.1t-9.9-6.1Z', skin, 0.95),
  f('M7.5-49.3q2 1.6 2.1 5l-.5 7.3q-1.4 4.1-6.2 5 4-2.8 3.9-7.7Z', shade),
  p(hairline, hair, 0.75),
  s('M-2.7-36.1q2.4 1 5.3-.2', '#6f4c4e', 0.82),
  s('M.1-41.5l-1 3.4h1.7', shade, 0.8),
];
const openEyes = [
  s('M-6.7-44.3q1.6-.8 3.8.2m5.8-.1q2.1-.9 3.6-.1', '#4b3c40', 0.82),
  f('M-6-41.6c0-2.4 2.5-2.4 2.5 0 0 2.2-2.5 2.2-2.5 0Zm9.5 0c0-2.4 2.5-2.4 2.5 0 0 2.2-2.5 2.2-2.5 0Z', ink),
  f('M-5.6-42.2a.39.39 0 1 0 .78 0 .39.39 0 1 0-.78 0Zm9.5 0a.39.39 0 1 0 .78 0 .39.39 0 1 0-.78 0Z', shine),
];
const blink = [s('M-6.1-41.5q1.4 1.4 2.8 0m6.6 0q1.4 1.4 2.8 0', ink, 0.83)];

const cast = {
  pilot: {
    color: '#ffc458',
    phase: 0,
    face: face(
      '#ddb097',
      '#b17d70',
      '#53454a',
      'M-10-44q-2.2-9.6 9.6-10.1 11.4.2 10.4 7.8l-1 2.9-1.4-4.8q-6.9 1.1-9.5-2.4-1.7 4-6.8 4.9l-.5 2.7Z',
    ),
  },
  beacon: {
    color: '#47dfc5',
    phase: 1.8,
    face: face(
      '#a77560',
      '#83594e',
      '#2e2b33',
      'M-10.2-42.6q-2.8-6.2 1.7-9.4l.8-.2q-.1-1.4 2.2-1.1 1-1.1 3.5-.7 1.6-.8 3.9.2 2.1-.6 3.6.9 5.1 1.1 5.1 7.5l-.7 2.7-1.1-5.1q-2.2-2.4-9.2-2-7.2.4-8.4 2.9l-.6 4Z',
    ),
  },
  moth: {
    color: '#b59afe',
    phase: 3.6,
    face: face(
      '#ecd1b7',
      '#bd9681',
      '#726b69',
      'M-10.4-44.2q-1.1-8.8 8.8-9.7 8.8-.9 11.1 5.5l.6 4.3-1.2.1-1.5-5.1q-3.7-.8-6.2-.5l-2.9-.8q-3.1 2.8-7 2.5l-.7 3.8Z',
    ),
  },
  tess: {
    color: '#ff786d',
    phase: 5.3,
    face: face(
      '#c99175',
      '#a46c5d',
      '#382e35',
      'M-10.4-41.7q-2.2-7.5 3-11.4 10.9-4.3 16.2 2.1 3 3.5 1.2 10.2l-1.4-.4-.1-4.6q-3.5.4-6.8-5.1-2.3 4.2-10 4.8l-.5 4.6Z',
    ),
  },
};
const accentPattern = /^#[0-9a-f]{6}$/i;
const rigFor = (id) => (typeof id === 'string' && Object.hasOwn(cast, id) ? cast[id] : cast.pilot);
const accentFor = (rig, color) => (typeof color === 'string' && accentPattern.test(color) ? color : rig.color);
const fillFor = (fill, accent) => (fill === 'accent' ? accent : fill);

function svgLayer(parts, accent) {
  return parts
    .map(
      ({ d, fill, width, stroke }) =>
        `<path d="${d}" fill="${fillFor(fill, accent) ?? 'none'}"${width ? ` stroke="${stroke}" stroke-width="${width}"` : ''}/>`,
    )
    .join('');
}

export function portrait(id, color) {
  const rig = rigFor(id);
  const accent = accentFor(rig, color);
  const layer = (...parts) => parts.map((part) => svgLayer(part, accent)).join('');
  const limb = (x, y, side, parts) => `<g transform="translate(${x} ${y}) scale(${side} 1)">${parts}</g>`;
  const leg = layer(shin, shoe);
  const arm = layer(sleeve, glove);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-32 -62 64 65" aria-hidden="true" stroke-linecap="round" stroke-linejoin="round">${
    limb(-6.5, -13.7, -1, leg) +
    limb(6.5, -13.7, 1, leg) +
    layer(pack, torso, belt) +
    limb(-12.1, -24, -1, arm) +
    limb(12.1, -24, 1, arm) +
    layer(helmet, neck, rig.face, openEyes, shield, collar)
  }</svg>`;
}

function paint(g, parts, accent) {
  for (const cel of parts) {
    const path = (cel.path ??= new Path2D(cel.d));
    if (cel.fill) {
      g.fillStyle = fillFor(cel.fill, accent);
      g.fill(path);
    }
    if (cel.width) {
      g.strokeStyle = cel.stroke;
      g.lineWidth = cel.width;
      g.stroke(path);
    }
  }
}

function pivot(g, x, y, angle) {
  g.translate(x, y);
  g.rotate(angle);
  g.translate(-x, -y);
}

function leg(g, accent, side, stride, swing) {
  g.save();
  const angle = side * stride * 0.46;
  // Extend the planted leg to the floor while the other knee lifts and rolls its boot.
  const extension = 7 * (1 - Math.cos(angle));
  const raise = Math.max(0, -swing * side);
  g.translate(6.5 * side, -13.7 + extension - raise * 4.4);
  g.rotate(angle);
  g.scale(side, 1);
  paint(g, shin, accent);
  pivot(g, 0, 7, -angle * side + raise * 0.27);
  paint(g, shoe, accent);
  g.restore();
}

function arm(g, accent, side, angle, tool = false) {
  g.save();
  g.translate(side * 12.1, -24);
  g.rotate(angle);
  g.scale(side, 1);
  paint(g, sleeve, accent);
  if (tool) paint(g, probe, accent);
  paint(g, glove, accent);
  g.restore();
}

export function drawActor(
  g,
  id,
  color,
  { time = 0, moving = false, dead = false, facing = 1, working = false, reduced = false } = {},
) {
  const rig = rigFor(id);
  const accent = accentFor(rig, color);
  const usingTool = working && !dead;
  const walking = moving && !usingTool && !dead && !reduced;
  const cycle = time * 12 + rig.phase;
  const breath = reduced ? 0 : Math.sin(time * 2.7 + rig.phase);
  const stride = walking ? Math.sin(cycle) : 0;
  const swing = walking ? Math.cos(cycle) : 0;
  const lift = walking ? 0.2 + 1.3 * Math.abs(stride) : 0.4 * breath;
  const closed = !reduced && (time + rig.phase * 0.47) % 4.4 > 4.25;
  const reach = usingTool ? 1.42 + (reduced ? 0 : 0.19 * Math.sin(time * 16)) : 0.035 * breath;

  g.save();
  g.lineCap = 'round';
  g.lineJoin = 'round';
  g.scale(facing === -1 ? -1 : 1, 1);
  if (dead) {
    g.globalAlpha *= 0.55;
    g.translate(0, -3.5 - 1.4 * breath);
    pivot(g, 0, -20, 0.05 * breath);
  }
  const front = stride <= 0 ? 1 : -1;
  leg(g, accent, -front, stride, swing);
  leg(g, accent, front, stride, swing);

  g.translate(0.55 * stride, -lift);
  pivot(g, 0, -13, -0.043 * stride);
  paint(g, pack, accent);
  paint(g, torso, accent);
  paint(g, belt, accent);
  arm(g, accent, -1, 0.37 * stride - 0.055 * breath);
  arm(g, accent, 1, -0.43 * stride - reach, usingTool);

  pivot(g, 0, -25.5, 0.032 * stride + 0.017 * swing + 0.016 * breath + (usingTool ? 0.052 : 0));
  paint(g, helmet, accent);
  paint(g, neck, accent);
  paint(g, rig.face, accent);
  paint(g, closed ? blink : openEyes, accent);
  paint(g, shield, accent);
  paint(g, collar, accent);
  g.restore();
}

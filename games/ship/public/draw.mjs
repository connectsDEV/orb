import { width, height, rooms, stations, button, starts } from './deck.mjs';
import { drawActor } from './cast.mjs';
import { paintDeck, animateDeck } from './scenery.mjs';
export { portrait } from './cast.mjs';

const tau = Math.PI * 2;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const motion = matchMedia('(prefers-reduced-motion: reduce)');
function circle(g, x, y, r, color) {
  g.fillStyle = color;
  g.beginPath();
  g.arc(x, y, r, 0, tau);
  g.fill();
}
function label(g, text, x, y, size, color = '#fff') {
  g.font = `800 ${size}px 'Segoe UI',system-ui,sans-serif`;
  g.textAlign = 'center';
  g.lineJoin = 'round';
  g.lineWidth = Math.max(2.5, size * 0.31);
  g.strokeStyle = '#080d18';
  g.strokeText(text, x, y);
  g.fillStyle = color;
  g.fillText(text, x, y);
}
function ring(g, x, y, r, color, fraction = 1) {
  g.strokeStyle = color;
  g.lineWidth = 3;
  g.beginPath();
  g.arc(x, y, r, -Math.PI / 2, tau * fraction - Math.PI / 2);
  g.stroke();
}
function marker(g, x, y, active, time) {
  const dy = active ? Math.sin(time * 4) * 2 : 0;
  if (active) ring(g, x, y, 17 + 2 * Math.sin(time * 5), '#ffe555');
  g.fillStyle = '#0c1520';
  g.beginPath();
  g.roundRect(x - 12, y - 10, 24, 19, 4);
  g.fill();
  g.fillStyle = active ? '#ffdc38' : '#6490a1';
  g.fillRect(x - 9, y - 7, 18, 10);
  g.fillStyle = '#223348';
  g.fillRect(x - 6, y + 5, 12, 2);
  if (active) label(g, '!', x, y - 14 + dy, 21, '#ffe75d');
}
function placeButton(g, ready, time) {
  const { x, y } = button;
  if (ready) ring(g, x, y, 21 + Math.sin(time * 5) * 2, '#ff7b67');
  for (const [r, dy, c] of [
    [16, 2, '#0d111b'],
    [14, 0, '#cecbab'],
    [12, 0, '#2c1720'],
    [10, 0, '#922a31'],
    [9, -3, '#ed4544'],
    [4, -6, '#ff8877'],
  ])
    circle(g, x, y + dy, r, c);
}

export function createRenderer(canvas) {
  const g = canvas.getContext('2d', { alpha: false });
  const deck = document.createElement('canvas');
  deck.width = width * 2;
  deck.height = height * 2;
  const ground = deck.getContext('2d');
  ground.scale(2, 2);
  paintDeck(ground);
  const stars = Array.from({ length: 270 }, () => [Math.random(), Math.random(), Math.random()]);
  const actors = new Map();
  let viewportW = 0,
    viewportH = 0,
    ratio = 0,
    previous = 0,
    phase = '',
    crew = [],
    overview = false;
  let cameraX = 600,
    cameraY = 390,
    zoom = 1,
    ox = 0,
    oy = 0;
  let wave = null,
    fx = null,
    previousTasks = -1,
    previousDead = false;
  const updateSize = () => {
    viewportW = canvas.clientWidth;
    viewportH = canvas.clientHeight;
    ratio = Math.min(devicePixelRatio || 1, 2);
    canvas.width = Math.round(viewportW * ratio);
    canvas.height = Math.round(viewportH * ratio);
  };
  new ResizeObserver(updateSize).observe(canvas);
  updateSize();
  function draw(view, ms, aim) {
    if (!viewportW || !viewportH) return;
    const reduced = motion.matches,
      t = reduced ? 0 : ms / 1000;
    const dt = clamp((ms - previous) / 1000, 0, 0.08);
    previous = ms;
    const w = viewportW,
      h = viewportH,
      scene = view?.phase ?? 'lobby',
      lobby = !view;
    const tactical = !lobby && overview && scene === 'play';
    const changed = phase !== scene;
    if (changed) {
      actors.clear();
      if (scene !== 'play') overview = false;
      phase = scene;
      wave = null;
      fx = null;
      previousDead = view?.dead ?? false;
      previousTasks = view?.progress.done ?? -1;
    }
    const shown = lobby
      ? crew.map((p, i) => ({
          x: starts[i].x + (i < 2 ? (i ? 15 : -15) : 0),
          y: starts[i].y + (i < 2 ? 0 : 10),
          id: p.id,
          moving: false,
          dead: false,
        }))
      : view.visible;
    const follow = reduced ? 1 : 1 - Math.exp(-dt * 23);
    for (const p of shown) {
      const old = actors.get(p.id);
      if (!old || Math.hypot(old.x - p.x, old.y - p.y) > 100)
        actors.set(p.id, { x: p.x, y: p.y, facing: p.x > 600 ? -1 : 1 });
      else {
        if (Math.abs(old.x - p.x) > 1) old.facing = Math.sign(p.x - old.x);
        old.x += (p.x - old.x) * follow;
        old.y += (p.y - old.y) * follow;
      }
    }
    for (const id of actors.keys()) if (!shown.some((p) => p.id === id)) actors.delete(id);
    const me = actors.get('pilot');
    const targetX = lobby || tactical ? 600 : (me?.x ?? view.x);
    const targetY = lobby ? 365 : tactical ? 390 : (me?.y ?? view.y) - 15;
    const ideal = lobby
      ? Math.min(w / 356, h / 340, 3)
      : tactical
        ? Math.min((w - 30) / width, (h - 70) / height)
        : Math.min(w / 380, h / 515, 1.9);
    const k = changed || reduced ? 1 : 1 - Math.exp(-dt * 13);
    cameraX += (targetX - cameraX) * k;
    cameraY += (targetY - cameraY) * k;
    zoom += (ideal - zoom) * k;
    ox = w / 2 - cameraX * zoom;
    oy = h / 2 - cameraY * zoom;
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.fillStyle = '#070b16';
    g.fillRect(0, 0, w, h);
    for (const [x, y, z] of stars) {
      const side = 0.5 + z * 1.7;
      g.fillStyle = z > 0.75 ? '#9caac7' : '#424e6c';
      g.fillRect((x * w - cameraX * z * 0.09 + w) % w, (y * h - cameraY * z * 0.09 + h) % h, side, side);
    }
    g.save();
    g.translate(ox, oy);
    g.scale(zoom, zoom);
    g.drawImage(deck, 0, 0, width, height);
    animateDeck(g, t);
    if (!lobby && !tactical && !view.dead) {
      const radius = view.vision;
      const shade = g.createRadialGradient(targetX, targetY, radius * 0.48, targetX, targetY, radius * 1.08);
      shade.addColorStop(0, '#02081700');
      shade.addColorStop(0.62, '#03081966');
      shade.addColorStop(1, '#020510e8');
      g.fillStyle = shade;
      g.fillRect(-ox / zoom, -oy / zoom, w / zoom, h / zoom);
    }
    for (const s of stations)
      marker(g, s.x, s.y, view?.role === 'crew' && view.tasks.some((task) => task.id === s.id && !task.done), t);
    placeButton(
      g,
      view?.choices.some((c) => c.id === 'button'),
      t,
    );
    if (tactical) for (const room of rooms) label(g, room.name, room.x, room.y - 25, clamp(14 / zoom, 15, 34));
    if (view) {
      for (const body of view.bodies) {
        g.save();
        g.translate(body.x, body.y);
        g.rotate(-1.18);
        g.scale(0.62, 0.62);
        drawActor(g, body.id, crew.find((c) => c.id === body.id)?.color, {
          time: 0,
          moving: false,
          dead: false,
          working: false,
          facing: 1,
          reduced: true,
        });
        g.restore();
        label(g, '!', body.x, body.y - 32, 24, '#ff5f5e');
      }
      if (aim) {
        ring(g, aim.x, aim.y, 8 + Math.sin(t * 6) * 2, '#ffdd58');
        circle(g, aim.x, aim.y, 2, '#fff');
      }
      const completed = view.tasks.filter((task) => task.done).length;
      if (completed > previousTasks && previousTasks >= 0) wave = { x: view.x, y: view.y, at: ms };
      if (!previousDead && view.dead) fx = ms;
      previousDead = view.dead;
      previousTasks = completed;
    }
    const scale = lobby ? 0.98 : tactical ? 0.54 : 0.78;
    for (const p of [...shown].sort((a, b) => a.y - b.y)) {
      const pos = actors.get(p.id),
        profile = crew.find((c) => c.id === p.id);
      if (!profile) continue;
      const { x, y, facing } = pos,
        own = p.id === 'pilot';
      g.beginPath();
      g.ellipse(x, y + 1, scale * 20, scale * 6, 0, 0, tau);
      g.fillStyle = '#07092070';
      g.fill();
      g.save();
      g.translate(x, y);
      g.scale(scale, scale);
      drawActor(g, p.id, profile.color, {
        time: t,
        moving: !!p.moving,
        dead: p.dead,
        facing,
        working: own && view?.hold > 0,
        reduced,
      });
      g.restore();
      const text = profile.name + (lobby ? (own ? ' · YOU' : ' · AI') : '');
      const size = clamp((lobby ? 16 : 14) / zoom, lobby ? 8 : 9, lobby ? 14 : 17);
      label(g, text, x, y - 61 * scale - 3, size, own ? '#ffe886' : '#fff');
      if (view?.hold > 0 && own) {
        ring(g, x, y - 19, 31, '#182238');
        ring(g, x, y - 19, 31, '#5bffc4', view.hold);
      }
    }
    if (wave && !reduced) {
      const a = (ms - wave.at) / 620;
      if (a < 1) {
        g.globalAlpha = 1 - a;
        ring(g, wave.x, wave.y - 18, 24 + 42 * a, '#7cffe5');
        g.globalAlpha = 1;
      } else wave = null;
    }
    g.restore();
    if (!lobby && view.phase === 'play' && !tactical) {
      const target = aim || (view.role === 'crew' && view.tasks.find((q) => !q.done));
      if (target) {
        const dx = (target.x - cameraX) * zoom,
          dy = (target.y - cameraY) * zoom;
        const edge = Math.max(Math.abs(dx) / (w / 2 - 34), Math.abs(dy) / (h / 2 - 76));
        if (edge > 1) {
          g.save();
          g.translate(w / 2 + dx / edge, h / 2 + dy / edge);
          g.rotate(Math.atan2(dy, dx));
          g.fillStyle = '#ffdf44';
          g.strokeStyle = '#121829';
          g.lineWidth = 3;
          g.beginPath();
          g.moveTo(13, 0);
          g.lineTo(-8, -10);
          g.lineTo(-5, 0);
          g.lineTo(-8, 10);
          g.closePath();
          g.stroke();
          g.fill();
          g.restore();
        }
      }
    }
    if (fx && !reduced && ms - fx < 550) {
      g.globalAlpha = 0.34 * (1 - (ms - fx) / 550);
      g.fillStyle = '#ec2d3b';
      g.fillRect(0, 0, w, h);
      g.globalAlpha = 1;
    }
  }
  return {
    draw,
    setCrew(roster) {
      crew = roster;
    },
    setOverview(value) {
      overview = value;
    },
    point(clientX, clientY) {
      const rect = canvas.getBoundingClientRect();
      return { x: (clientX - rect.left - ox) / zoom, y: (clientY - rect.top - oy) / zoom };
    },
  };
}

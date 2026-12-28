import { CONFIG, dist, openRules } from './upstream/rules.mjs';
import { rooms, links, stations, starts, corridor, button, width, height } from './public/deck.mjs';

const nativeStations = stations.map(({ x, y }) => ({ wx: x, wy: y }));
const roomBoxes = rooms.map(({ x, y, w, h }) => ({
  left: x - w / 2,
  right: x + w / 2,
  top: y - h / 2,
  bottom: y + h / 2,
}));
const boxes = [
  ...roomBoxes,
  ...links.map(([a, b]) => {
    const p = rooms[a],
      q = rooms[b],
      r = corridor / 2;
    return p.y === q.y
      ? { left: Math.min(p.x, q.x), right: Math.max(p.x, q.x), top: p.y - r, bottom: p.y + r }
      : { left: p.x - r, right: p.x + r, top: Math.min(p.y, q.y), bottom: Math.max(p.y, q.y) };
  }),
];
const neighbors = rooms.map(() => []);
for (const [a, b] of links) {
  const cost = dist(rooms[a], rooms[b]);
  neighbors[a].push([b, cost]);
  neighbors[b].push([a, cost]);
}

const contains = (b, p) => p.x >= b.left && p.x <= b.right && p.y >= b.top && p.y <= b.bottom;
const location = (p) => rooms[roomBoxes.findIndex((b) => contains(b, p))]?.name ?? 'Passage';
const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const point = ({ x, y }) => ({ x, y });

// Movement and sight share the same deck: a segment must be covered by the union
// of chamber and passage rectangles, not merely have walkable endpoints.
function clearLine(a, b) {
  const dx = b.x - a.x,
    dy = b.y - a.y;
  let spans;
  for (const box of boxes) {
    if (contains(box, a) && contains(box, b)) return true;
    if ((!dx && (a.x < box.left || a.x > box.right)) || (!dy && (a.y < box.top || a.y > box.bottom))) continue;
    const x1 = dx ? (box.left - a.x) / dx : -Infinity,
      x2 = dx ? (box.right - a.x) / dx : Infinity;
    const y1 = dy ? (box.top - a.y) / dy : -Infinity,
      y2 = dy ? (box.bottom - a.y) / dy : Infinity;
    const lo = Math.max(0, Math.min(x1, x2), Math.min(y1, y2));
    const hi = Math.min(1, Math.max(x1, x2), Math.max(y1, y2));
    if (lo <= hi) (spans ??= []).push([lo, hi]);
  }
  if (!spans) return false;
  spans.sort(([a], [b]) => a - b);
  let end = 0;
  for (const [lo, hi] of spans) {
    if (lo > end + 1e-9) break;
    end = Math.max(end, hi);
    if (end === 1) return true;
  }
  return false;
}

function deckPoint(p) {
  let best = Infinity,
    nearest;
  for (const b of boxes) {
    if (contains(b, p)) return p;
    const q = { x: clamp(p.x, b.left, b.right), y: clamp(p.y, b.top, b.bottom) };
    const d = dist(p, q);
    if (d < best) {
      best = d;
      nearest = q;
    }
  }
  return nearest;
}

function route(from, to) {
  if (clearLine(from, to)) return dist(from, to) ? [to] : [];
  const costs = rooms.map((r) => (clearLine(from, r) ? dist(from, r) : Infinity));
  const previous = rooms.map(() => -1),
    visited = new Set();
  let exit = -1,
    best = Infinity;
  while (visited.size < rooms.length) {
    let i = -1,
      cost = best;
    for (let j = 0; j < costs.length; j++) {
      if (!visited.has(j) && costs[j] < cost) {
        i = j;
        cost = costs[j];
      }
    }
    if (i < 0) break;
    visited.add(i);
    if (clearLine(rooms[i], to) && cost + dist(rooms[i], to) < best) {
      best = cost + dist(rooms[i], to);
      exit = i;
    }
    for (const [j, length] of neighbors[i]) {
      if (cost + length < costs[j]) {
        costs[j] = cost + length;
        previous[j] = i;
      }
    }
  }
  if (exit < 0) return [];
  const reverse = [to];
  for (let i = exit; i >= 0; i = previous[i]) reverse.push(rooms[i]);
  const path = [];
  let at = from;
  while (reverse.length) {
    const i = reverse.findIndex((p) => clearLine(at, p));
    at = reverse[i];
    path.push(at);
    reverse.length = i;
  }
  return path;
}

function travel(seat, ms) {
  let budget = (CONFIG.speed * ms) / 1000;
  while (budget > 0 && seat.path.length) {
    const next = seat.path[0],
      d = dist(seat, next);
    if (budget < d) {
      seat.x += ((next.x - seat.x) * budget) / d;
      seat.y += ((next.y - seat.y) * budget) / d;
      return;
    }
    seat.x = next.x;
    seat.y = next.y;
    budget -= d;
    seat.path.shift();
  }
}

const choice = (id, label) => ({ id, label });

export function createGame({ roster, clock = Date.now, random = Math.random }) {
  let now = clock();
  const players = roster.map(({ id, name, color, ai }, i) => ({
    id,
    name,
    color,
    ai,
    ...starts[i],
    path: [],
    hold: null,
    worked: new Set(),
    patrol: new Map(),
    witness: null,
    spoke: 0,
    revision: 0,
  }));
  const seats = new Map(players.map((seat) => [seat.id, seat]));
  const rules = openRules({ players, tasks: nativeStations, button, clock: () => now, random });
  const publicDeaths = new Set();
  let patrolOrder = 0;
  let accusedId = null;
  for (const seat of players) seat.assigned = rules.remaining(seat.id);

  function phase(g = rules.game()) {
    if (g.ph === 'play') return now < g.at + CONFIG.introMs ? 'intro' : 'play';
    if (g.ph === 'meet') return now < g.mt.votesAt ? 'discuss' : 'vote';
    return g.ph;
  }

  function deadline(g, p) {
    if (p === 'intro') return g.at + CONFIG.introMs;
    if (p === 'discuss') return g.mt.votesAt;
    return g.endsAt;
  }

  function stop(seat) {
    seat.path = [];
    seat.hold = null;
  }

  function sync(before) {
    const after = rules.game();
    if (before.ph === after.ph) return;
    if (before.ph === 'meet' || after.ph === 'meet') accusedId = null;
    for (const seat of players) {
      stop(seat);
      if (after.ph === 'play') seat.witness = null;
    }
    if (after.ph === 'meet' || after.ph === 'eject' || after.ph === 'over') {
      for (const id of after.dead) publicDeaths.add(id);
    }
  }

  function advance() {
    const before = rules.game();
    rules.advance();
    sync(before);
  }

  function nativeAction(seat, kind, target) {
    const before = rules.game();
    const accepted = rules.act(seat.id, kind, target);
    sync(before);
    return accepted;
  }

  function tick() {
    const target = Math.max(now, clock());
    while (now < target) {
      const g = rules.game(),
        p = phase(g);
      let next = target;
      const until = deadline(g, p);
      if (until > now && p !== 'over') next = Math.min(next, until);
      if (p === 'play') {
        for (const seat of players) if (seat.hold) next = Math.min(next, seat.hold.until);
        for (const seat of players) travel(seat, next - now);
      }
      now = next;
      if (p === 'play') {
        for (const seat of players) {
          if (!seat.hold || seat.hold.until > now) continue;
          const { station } = seat.hold;
          seat.hold = null;
          if (rules.isImp(seat.id) || nativeAction(seat, 'task', station)) seat.worked.add(station);
        }
      }
      advance();
    }
  }

  const alive = (seat) => rules.alive(seat.id);
  const vision = (seat) => (rules.isImp(seat.id) ? CONFIG.impVision : CONFIG.vision);
  const sees = (seat, other, radius = vision(seat)) => dist(seat, other) <= radius && clearLine(seat, other);
  const witness = (seat) => (seat.witness && alive(seat) && rules.alive(seat.witness.id) ? seat.witness : null);

  function bodiesFor(seat, g) {
    const bodies = [];
    for (const [id, x, y] of g.bodies) {
      const body = { id, x, y };
      if (sees(seat, body)) bodies.push(body);
    }
    return bodies;
  }

  function choicesFor(seat, g, p, visible, bodies) {
    const choices = [],
      isAlive = alive(seat);
    if (p === 'discuss') {
      if (!isAlive || seat.spoke === g.mn) return choices;
      const seen = witness(seat);
      if (seen) choices.push(choice(`chat:${seen.id}`, `Tell the crew what you saw: ${seats.get(seen.id).name}`));
      choices.push(choice('chat:skip', 'Give a location report without accusing anyone'));
      for (const other of players)
        if (other !== seat && alive(other) && other.id !== seen?.id)
          choices.push(choice(`chat:${other.id}`, `Ask ${other.name} where they were`));
    } else if (p === 'vote') {
      if (!isAlive || Object.hasOwn(g.mt.votes, seat.id)) return choices;
      const seen = witness(seat);
      if (seen) choices.push(choice(`vote:${seen.id}`, `Vote for ${seats.get(seen.id).name}`));
      choices.push(choice('vote:skip', 'Skip ejection'));
      for (const other of players)
        if (other !== seat && alive(other) && other.id !== seen?.id)
          choices.push(choice(`vote:${other.id}`, `Vote for ${other.name}`));
    } else if (p === 'play') {
      if (isAlive) {
        if (rules.isImp(seat.id) && rules.cooldown(seat.id) === 0) {
          for (const other of visible)
            if (other !== seat && alive(other) && dist(seat, other) <= CONFIG.killRange)
              choices.push(choice(`kill:${other.id}`, `Strike ${other.name}`));
        }
        for (const body of bodies)
          if (dist(seat, body) <= CONFIG.reportRange)
            choices.push(choice(`report:${body.id}`, `Report ${seats.get(body.id).name}`));
      }
      const remaining = seat.assigned.filter((i) => !seat.worked.has(i));
      for (const i of remaining) {
        const s = stations[i];
        if (seat.hold?.station !== i && sees(seat, s, CONFIG.useRange))
          choices.push(choice(`work:${s.id}`, s.label));
      }
      if (
        isAlive &&
        !g.em.includes(seat.id) &&
        now >= g.at + CONFIG.buttonDelay &&
        sees(seat, button, CONFIG.useRange)
      )
        choices.push(choice('button', 'Call emergency meeting'));
      const candidates = remaining.length
        ? remaining.map((i) => stations[i])
        : stations.filter((s) => dist(seat, s) > CONFIG.useRange);
      candidates.sort(
        (a, b) => (seat.patrol.get(a.id) ?? 0) - (seat.patrol.get(b.id) ?? 0) || dist(seat, a) - dist(seat, b),
      );
      for (const s of candidates) choices.push(choice(`go:${s.id}`, `Walk to ${s.room} · ${s.label}`));
      if (isAlive)
        for (const other of visible)
          if (other !== seat && dist(seat, other) > CONFIG.killRange / 2)
            choices.push(choice(`follow:${other.id}`, `Follow ${other.name}`));
    }
    return choices;
  }

  function context(seat) {
    const g = rules.game(),
      p = phase(g),
      isAlive = alive(seat);
    const visible =
      p === 'play'
        ? players.filter((other) => other === seat || ((!isAlive || alive(other)) && sees(seat, other)))
        : [seat];
    const bodies = p === 'play' ? bodiesFor(seat, g) : [];
    return { g, p, visible, bodies, choices: choicesFor(seat, g, p, visible, bodies) };
  }

  function view(id) {
    const seat = seats.get(id);
    if (!seat) return null;
    const { g, p, visible, bodies, choices } = context(seat);
    return {
      phase: p,
      round: g.mn,
      remainingMs: Math.max(0, deadline(g, p) - now),
      role: rules.isImp(id) ? 'imp' : 'crew',
      dead: !alive(seat),
      room: location(seat),
      x: seat.x,
      y: seat.y,
      vision: vision(seat),
      roster: players.map(({ id, name, color, ai }) => ({
        id,
        name,
        color,
        ai,
        dead: publicDeaths.has(id),
        voted: !!g.mt && Object.hasOwn(g.mt.votes, id),
      })),
      visible: visible.map((other) => ({
        id: other.id,
        x: other.x,
        y: other.y,
        moving: other.path.length > 0,
        dead: !alive(other),
      })),
      bodies,
      tasks: seat.assigned.map((i) => ({ ...stations[i], done: seat.worked.has(i) })),
      progress: { done: g.td, total: g.tt },
      cooldownMs: rules.isImp(id) && (p === 'play' || p === 'intro') ? rules.cooldown(id) : 0,
      hold: seat.hold ? clamp(1 - (seat.hold.until - now) / CONFIG.taskMs, 0, 1) : 0,
      choices,
      chat: g.mt ? rules.chat().map(([id, text]) => ({ id, text })) : [],
      meeting: g.mt ? { by: g.mt.by, why: g.mt.why, body: g.mt.body } : null,
      ejection: p === 'eject' ? { id: g.ej.i, impostor: g.ej.imp, tie: g.ej.tie } : null,
      result: p === 'over' ? { winner: g.win, reason: g.why, impostors: [...g.imps] } : null,
    };
  }

  function publicBallot(round) {
    const g = rules.game();
    return g.mn === round && phase(g) === 'vote' ? { why: g.mt.why, accusedId } : null;
  }

  function intent(id) {
    const seat = seats.get(id);
    if (!seat?.ai) return null;
    const { g, p, choices } = context(seat);
    const allowed =
      seat.path.length || seat.hold
        ? choices.filter(({ id }) => id.startsWith('kill:') || id.startsWith('report:'))
        : choices;
    if (!allowed.length) return null;
    const seen = witness(seat),
      facts = [`room:${location(seat)}`];
    if (seen) facts.push(`witness:${seen.id}`);
    const expires = deadline(g, p);
    const ttlMs = expires
      ? Math.max(1, Math.min(p === 'vote' ? CONFIG.voteMs : 1000, Math.floor(expires - now)))
      : 1000;
    return {
      seatId: id,
      revision: ++seat.revision,
      phase: p,
      role: rules.isImp(id) ? 'imp' : 'crew',
      dead: !alive(seat),
      ttlMs,
      facts,
      chat: g.mt ? rules.chat().map(([id, text]) => `${id}: ${text}`) : [],
      choices: allowed,
    };
  }

  function walk(seat, to) {
    seat.hold = null;
    seat.path = route(seat, to);
    return true;
  }

  function move(id, x, y) {
    tick();
    const seat = seats.get(id);
    return (
      !!seat &&
      phase() === 'play' &&
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      walk(seat, deckPoint({ x: clamp(x, 0, width), y: clamp(y, 0, height) }))
    );
  }

  function say(id, text) {
    tick();
    const seat = seats.get(id);
    if (!seat || !nativeAction(seat, 'chat', text)) return false;
    seat.spoke = rules.game().mn;
    return true;
  }

  function act(id, choiceId) {
    tick();
    const seat = seats.get(id);
    if (!seat) return false;
    const { g, choices, visible } = context(seat);
    if (!choices.some((c) => c.id === choiceId)) return false;
    if (choiceId === 'button') return nativeAction(seat, 'button');
    const colon = choiceId.indexOf(':'),
      kind = choiceId.slice(0, colon),
      target = choiceId.slice(colon + 1);
    switch (kind) {
      case 'work':
        stop(seat);
        seat.hold = { station: stations.findIndex((s) => s.id === Number(target)), until: now + CONFIG.taskMs };
        return true;
      case 'go': {
        const s = stations.find((s) => s.id === Number(target));
        seat.patrol.set(s.id, ++patrolOrder);
        return walk(seat, s);
      }
      case 'follow':
        return walk(seat, point(visible.find((other) => other.id === target)));
      case 'kill': {
        const victim = seats.get(target);
        if (!nativeAction(seat, 'kill', target)) return false;
        stop(victim);
        for (const other of players) {
          if (other !== seat && alive(other) && sees(other, seat) && sees(other, victim))
            other.witness = { id, room: location(victim) };
        }
        return true;
      }
      case 'chat': {
        const seen = witness(seat);
        const updates = {
          beacon: `I was near ${location(seat)}. Who can confirm your route?`,
          moth: `Last stop: ${location(seat)}. I'm not ready to call a vote.`,
          tess: `I checked ${location(seat)}. No confirmed sighting.`,
        };
        const text =
          seen?.id === target
            ? `I saw ${seats.get(target).name} strike a crewmate in ${seen.room}.`
            : target === 'skip'
              ? updates[seat.id]
              : `${seats.get(target).name}, which rooms did you pass?`;
        if (!nativeAction(seat, 'chat', text)) return false;
        if (seat.ai && seen?.id === target) accusedId = target;
        seat.spoke = g.mn;
        return true;
      }
      case 'report':
      case 'vote':
        return nativeAction(seat, kind, target);
      default:
        return false;
    }
  }

  return { tick, view, act, intent, move, say, publicBallot };
}

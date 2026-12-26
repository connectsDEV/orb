// Impostor Ship · Copyright (c) 2026 Multiplayer Agent · MIT (see LICENSE).
// Adapted from https://github.com/multiplayeragent/impostor-ship/blob/1af597e24a2bd05ecb734dd2b05a40d2eeec31cf/index.html
// Host rules only (121–143, 364–381, 426–427, 478–541, 553–573).
// Bagle owns transport, a seat-scoped host, movement, visuals, controllers and rematches.
// Use the private host clock for all participants and enforce reach without network slack.
export const CONFIG = Object.freeze({
  taskMs: 1800,         // hold Use this long to finish a task
  speed: 200,           // walking speed, px per second
  vision: 270,          // how far a crewmate sees in the dark, px
  impVision: 360,       // the impostor sees further
  useRange: 64,         // reach for tasks and the emergency button, px
  killRange: 80,        // reach for a kill, px
  reportRange: 120,     // reach for reporting a body, px
  killCooldown: 18000,  // ms between kills; it also restarts when play starts and after each meeting
  introMs: 3500,        // the role splash at the start; nobody moves yet
  talkMs: 12000,        // a meeting: talk this long before voting opens…
  voteMs: 25000,        // …then this long to vote (it ends early once everyone has voted)
  ejectMs: 5500,        // the ejection screen
  buttonDelay: 12000,   // the emergency button wakes up this long after play (re)starts
  emergencies: 1,       // button presses per player per game
  chatLines: 8,         // meeting chat lines kept in state
  chatMax: 70,          // characters per chat line
  tasksEach: 4,
  overMs: 14000,
});

function mulberry32(a) { return () => { a |= 0; a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const hashStr = (s) => { let h = 2166136261; for (const ch of s) h = Math.imul(h ^ ch.charCodeAt(0), 16777619); return h >>> 0; };
export const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// Trusted host only. Never serialize this object, the roster seed or the role table.
export function openRules({players, tasks: TASKS, button: BUTTON, clock = Date.now, random = Math.random}) {
  const ros = players.map(({id, name}) => ({i: id, n: name}));
  if (ros.length < 4 || ros.length > 10 || new Set(ros.map(r => r.i)).size !== ros.length || TASKS.length < CONFIG.tasksEach)
    throw new RangeError('A private table requires 4–10 distinct seats and enough task stations.');
  const positions = new Map(players.map(p => [p.id, p]));
  const posOf = id => positions.get(id);
  const impostor = ros[Math.floor(random() * ros.length)].i;
  const host = {roles:new Map(ros.map(r => [r.i, r.i === impostor ? 'imp' : 'crew'])),
    done:new Map(), lastKill:new Map(), chat:{m:0, l:[]}};
  let state = {ph:'play', at:clock(), endsAt:0, seed:Math.floor(random()*1e9), ros, dead:[], bodies:[],
    td:0, tt:(ros.length-1)*CONFIG.tasksEach, impLeft:1, em:[], mn:0, mt:null, ej:null, win:'', why:'', imps:[]};
  const game = () => state;
  const patch = changes => { state = {...state, ...changes}; };
  const rosOf = (g, id) => g && g.ros.find((r) => r.i === id);
  const inGame = (g, id) => !!rosOf(g, id);
  const alive = (g, id) => inGame(g, id) && !g.dead.includes(id);
  const isImp = (id) => host.roles.get(id) === "imp";
  /** A player's task spots (indexes into TASKS): the same on every client, from the game seed. */
  function tasksFor(g, id) {
    const r = mulberry32(g.seed ^ hashStr(id)), idx = TASKS.map((_, i) => i);
    for (let i = idx.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
    return idx.slice(0, CONFIG.tasksEach);
  }
  function addTask(id, s, checkReach) {
    const g = game(), set = host.done.get(id) || new Set();
    if (!inGame(g, id) || isImp(id) || !tasksFor(g, id).includes(s) || set.has(s)) return; // impostors' fake tasks don't count
    const p = posOf(id);
    if (checkReach && (!p || Math.hypot(p.x - TASKS[s].wx, p.y - TASKS[s].wy) > CONFIG.useRange)) return;
    set.add(s); host.done.set(id, set);
    patch({ td: Math.min(g.tt, g.td + 1) });
  }
  const killReady = (g, id, now) => now >= Math.max(g.at + CONFIG.introMs, host.lastKill.get(id) || 0) + CONFIG.killCooldown;
  function tryKill(killer, target) {
    const g = game(), now = clock();
    if (!alive(g, killer) || !alive(g, target) || !isImp(killer) || isImp(target) || !killReady(g, killer, now)) return;
    const a = posOf(killer), b = posOf(target);
    if (!a || !b || dist(a, b) > CONFIG.killRange) return;
    host.lastKill.set(killer, now);
    patch({ dead: [...g.dead, target], bodies: [...g.bodies, [target, Math.round(b.x), Math.round(b.y)]] });
  }

  function onReport(from, msg) {
    const g = game(), body = g && g.bodies.find((b) => b[0] === msg.b), p = posOf(from);
    if (!g || g.ph !== "play" || !alive(g, from) || !body || !p || Math.hypot(p.x - body[1], p.y - body[2]) > CONFIG.reportRange) return;
    startMeeting(g, from, "body", body[0], g.em);
  }
  function onButton(from) {
    const g = game(), p = posOf(from);
    if (!g || g.ph !== "play" || !alive(g, from) || clock() < g.at + CONFIG.buttonDelay || !p || dist(p, BUTTON) > CONFIG.useRange) return;
    if (g.em.filter((i) => i === from).length >= CONFIG.emergencies) return;
    startMeeting(g, from, "button", "", [...g.em, from]);
  }
  function startMeeting(g, by, why, body, em) {
    const t = clock();
    host.chat = { m: g.mn + 1, l: [] };
    patch({ ph: "meet", em, mn: g.mn + 1, endsAt: t + CONFIG.talkMs + CONFIG.voteMs, mt: { by, why, body, votesAt: t + CONFIG.talkMs, votes: {} } });
  }
  function onVote(from, msg) {
    const g = game(), t = msg.t;
    if (!g || g.ph !== "meet" || !alive(g, from) || g.mt.votes[from] || clock() < g.mt.votesAt) return;
    if (t !== "skip" && !alive(g, t)) return;
    patch({ mt: { ...g.mt, votes: { ...g.mt.votes, [from]: t } } });
  }
  function onChat(from, msg) {
    const g = game();
    if (!g || g.ph !== "meet" || !alive(g, from) || typeof msg.t !== "string") return;
    const text = msg.t.replace(/\s+/g, " ").trim().slice(0, CONFIG.chatMax);
    if (!text) return;
    if (host.chat.m !== g.mn) host.chat = { m: g.mn, l: [] };
    host.chat.l = [...host.chat.l, [from, text]].slice(-CONFIG.chatLines);
  }
  /** Count the votes: most votes is ejected; a tie or a skip win ejects nobody. */
  function tally(g) {
    const count = {};
    for (const t of Object.values(g.mt.votes)) count[t] = (count[t] || 0) + 1;
    let top = "", best = 0, tie = false;
    for (const [t, n] of Object.entries(count)) { if (n > best) { top = t; best = n; tie = false; } else if (n === best) tie = true; }
    const out = tie || top === "skip" ? "" : top, wasImp = !!out && isImp(out);
    patch({ ph: "eject", endsAt: clock() + CONFIG.ejectMs, dead: out ? [...g.dead, out] : g.dead, impLeft: g.impLeft - (wasImp ? 1 : 0), ej: { i: out, imp: wasImp, tie } });
  }
  function checkWin(g) {
    const live = g.ros.filter((r) => !g.dead.includes(r.i)), imps = live.filter((r) => isImp(r.i)).length, crew = live.length - imps;
    const [win, why] = g.tt && g.td >= g.tt ? ["crew", "tasks"] : imps === 0 ? ["crew", g.ph === "eject" && g.ej?.imp ? "caught" : "left"] : imps >= crew ? ["imp", "kills"] : [];
    if (!win) return false;
    patch({ ph: "over", at: clock(), endsAt: clock() + CONFIG.overMs, win, why, imps: g.ros.filter((r) => isImp(r.i)).map((r) => r.i), ready: [], mt: null });
    return true;
  }

  function advance() {
    const g = game();
    if (g.ph === 'play') checkWin(g);
    else if (g.ph === 'meet' && (clock() >= g.endsAt || g.ros.every(r => !alive(g, r.i) || g.mt.votes[r.i]))) tally(g);
    else if (g.ph === 'eject' && clock() >= g.endsAt && !checkWin(g))
      patch({ph:'play', at:clock(), endsAt:0, bodies:[], mt:null});
  }

  function act(id, kind, target) {
    advance();
    const g = game(), beforeChat = host.chat.l;
    if (!inGame(g, id)) return false;
    if (g.ph === 'play' && clock() >= g.at + CONFIG.introMs) {
      if (kind === 'task') addTask(id, target, true);
      if (kind === 'kill') tryKill(id, target);
      if (kind === 'report') onReport(id, {b:target});
      if (kind === 'button') onButton(id);
    } else if (g.ph === 'meet') {
      if (kind === 'vote') onVote(id, {t:target});
      if (kind === 'chat') onChat(id, {t:target});
    }
    const accepted = g !== game() || beforeChat !== host.chat.l;
    if (accepted) advance();
    return accepted;
  }
  return {game, act, advance, isImp, alive:id => alive(game(),id),
    remaining:id => tasksFor(game(),id).filter(s => !host.done.get(id)?.has(s)),
    cooldown:id => Math.max(0, Math.max(game().at + CONFIG.introMs, host.lastKill.get(id) || 0) + CONFIG.killCooldown - clock()),
    chat:() => host.chat.l};
}

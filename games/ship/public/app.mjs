import { createRenderer, portrait } from './draw.mjs';
import { stations, rooms, links, corridor } from './deck.mjs';
import { cue } from './feedback.mjs';

const el = (id) => document.getElementById(id);
const canvas = el('map');
const renderer = createRenderer(canvas);
const layer = el('layer');
const billingPanel = el('billing');
const billingHome = billingPanel.parentElement;
const publicBallot = 'public-ballot-v1';
const ballotLabels = {
  accepted: 'Hosted ballot counted',
  unconfirmed: 'No confirmed hosted ballot',
  unused: 'Hosted ballot unused',
};
const arrow = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12h17m-7-7 7 7-7 7"/></svg>';
const clean = (value) =>
  String(value).replace(
    /[&<>"']/g,
    (x) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[x],
  );
const seconds = (ms) => Math.max(0, Math.ceil(ms / 1000));
let crew,
  reviewedOffer,
  seat,
  token,
  sequence = 0,
  panel = 'tasks',
  aim,
  toastTimer,
  pollTimer;
let lastPanel = '',
  lastOverlay = '',
  lastMessages = '',
  lastVotes = '',
  pending = false;
const keys = new Set();
const byId = (id) => crew.roster.find((p) => p.id === id);
const name = (id) => clean(byId(id)?.name ?? 'Unknown');
const avatar = (p) => `<div class="portrait">${portrait(p.id, p.color)}</div>`;
const crewLink = () => `${location.origin}/?crew=${crew.digest}`;

async function request(route, body, bearer = token) {
  const headers = {};
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  if (body) headers['Content-Type'] = 'application/json';
  const response = await fetch(`/api/${route}`, {
    method: body ? 'POST' : 'GET',
    headers,
    signal: AbortSignal.timeout(6000),
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}

function toast(text) {
  clearTimeout(toastTimer);
  el('feedback').textContent = text;
  el('feedback').hidden = false;
  toastTimer = setTimeout(() => {
    el('feedback').hidden = true;
  }, 2600);
}

function person(p, label, control = '') {
  return `<div class="person">${avatar(p)}<div><strong>${clean(p.name)}</strong><span class="sub">${clean(label)}</span></div>${control || `<span class="small-tag ${p.ai ? '' : 'human'}">${p.ai ? 'AI' : 'You'}</span>`}</div>`;
}

function lobby() {
  renderer.setCrew(crew.roster);
  el('announcement').hidden = true;
  releaseStick();
  setMap(false);
  el('stick').hidden = el('immediate').hidden = el('overview').hidden = true;
  document.body.removeAttribute('data-phase');
  token = seat = aim = null;
  keys.clear();
  sequence = 0;
  panel = 'tasks';
  clearTimeout(pollTimer);
  billing(null);
  document.body.classList.remove('playing');
  el('exit').hidden = layer.hidden = el('feedback').hidden = true;
  el('context').textContent = 'Private lobby';
  el('brief').textContent = 'Complete your tasks. Find the impostor.';
  el('location').textContent = 'Deck 01';
  el('readout').textContent = 'Ship preview';
  el('hint').textContent = 'Private match · One human, three AI';
  el('proof').textContent = 'No wallet required';
  el('side').innerHTML =
    `<div class="roster-heading"><div class="line-label">Private lobby</div><h2>${clean(crew.title)}</h2><span class="counter">4 / 4</span></div>
    <div class="roster">${crew.roster.map((p) => person(p, p.ai ? p.trait : 'Human')).join('')}</div>
    <div class="launch"><button class="primary" data-start>Start match ${arrow}</button>
    <div class="scope">Free · 3 local AI · No paid calls</div>
    ${crew.offer?.disclosure === publicBallot ? '<button id="sponsor-open">Review optional sponsorship</button>' : ''}</div>`;
  el('share').disabled = false;
  lastPanel = lastOverlay = lastMessages = lastVotes = '';
}

function errorScreen(message) {
  clearTimeout(pollTimer);
  el('side').innerHTML =
    `<h2>Room unavailable</h2><p>${clean(message)}</p><button data-reload>Review crew again</button>`;
}

async function start(offer = null, fallback = null) {
  if (pending) return;
  pending = true;
  try {
    const created = await request('start', {
      version: crew.version,
      digest: crew.digest,
      review: crew.review,
      mode: offer ? 'sponsored' : 'local',
      ...(offer && {
        fallback,
        consent: true,
        offerId: offer.offerId,
        disclosure: offer.disclosure,
        provider: offer.provider,
        capStroops: offer.capStroops,
        sponsorName: offer.name,
        expiresAt: offer.expiresAt,
      }),
    });
    clearTimeout(pollTimer);
    token = created.token;
    sequence = 0;
    aim = null;
    lastPanel = lastOverlay = '';
    document.body.classList.add('playing');
    cue('intro');
    el('exit').hidden = false;
    el('context').textContent = crew.title + ' · Private match';
    if (offer) crew.offer = null;
    el('proof').textContent = `${offer ? 'Sponsored vote' : 'Local AI'} · ${created.matchId.slice(0, 8)}`;
    panel = 'tasks';
    update(created.seat);
    schedule();
  } catch (err) {
    toast(err.message);
  } finally {
    pending = false;
  }
}

async function leave() {
  if (pending) return;
  const old = token;
  lobby();
  if (old) await request('leave', {}, old).catch(() => toast('Connection lost. The previous room will expire.'));
}

function schedule() {
  const active = token;
  clearTimeout(pollTimer);
  pollTimer = setTimeout(
    async () => {
      try {
        const view = await request('seat', null, active);
        if (token !== active) return;
        update(view);
        if (view.phase !== 'over' || (view.sponsor && view.sponsor.phase !== 'reconciled')) schedule();
      } catch (err) {
        if (token !== active) return;
        await leave();
        errorScreen(err.message);
      }
    },
    seat.phase === 'over' ? 2000 : seat.phase === 'play' ? 75 : 175,
  );
}

async function input(command) {
  if (!token || pending || !seat) return false;
  try {
    const result = await request('input', {
      ...command,
      phase: seat.phase,
      round: seat.round,
      sequence: ++sequence,
    });
    if (!result.accepted && command.type !== 'move')
      toast(
        command.type === 'swap'
          ? 'Controller switch unavailable. Try again after the next action or meeting.'
          : 'That action is no longer available.',
      );
    return result.accepted;
  } catch (err) {
    toast(err.message);
    return false;
  }
}

const legal = (id) => seat.choices.some((c) => c.id === id);
let aimIssued = 0;
function act(id) {
  aimIssued = performance.now();
  if (id.startsWith('go:')) aim = stations[Number(id.split(':')[1])];
  else aim = null;
  return input({ type: 'action', id });
}
function move(point) {
  if (seat?.phase !== 'play') return;
  aimIssued = performance.now();
  aim = point;
  input({ type: 'move', x: point.x, y: point.y }).then((ok) => {
    if (!ok && point === aim) aim = null;
  });
}
function crewControls() {
  const swapLocked = Boolean(seat.sponsor && seat.phase === 'vote');
  return `<div class="mini">${crew.roster
    .map((p) => {
      const live = seat.roster.find((c) => c.id === p.id);
      const controller = seat.runtime.find((item) => item.id === p.id)?.controller;
      const label = !p.ai ? 'You · Human' : controller === 'rules' ? 'AI · Route rules' : 'AI · Navigator';
      return person(
        p,
        live?.dead ? 'Out · ' + label : label,
        p.ai && seat.phase !== 'over'
          ? `<button class="swap" data-swap="${p.id}" aria-label="Switch ${clean(p.name)} controller"${swapLocked ? ' disabled' : ''}>Switch</button>`
          : '',
      );
    })
    .join(
      '',
    )}${seat.phase === 'over' ? '' : '<p class="sub">Switch an AI’s decision engine without changing its seat. No model calls.</p>'}</div>`;
}
function interactions() {
  return seat.choices.filter((c) => /^(button$|report:|kill:)/.test(c.id));
}
function tasksPanel() {
  const { role, tasks, progress } = seat;
  const roleLabel = role === 'imp' ? 'Impostor' : 'Crew';
  const info = `<div class="line-label">Your role</div><div class="row"><h2 class="${role === 'imp' ? 'warn' : 'mint'}">${roleLabel}${seat.dead ? ' · Ghost' : ''}</h2><span id="task-counter" class="counter"></span></div>
    <progress id="progress" aria-label="Crew tasks completed" class="progress" max="${progress.total}"></progress>`;
  if (seat.phase === 'over') return info + crewControls();
  const tabs = `<div class="tools"><button data-tab="tasks" class="${panel === 'tasks' ? 'selected' : ''}">${role === 'imp' ? 'Objectives' : 'Tasks'}</button><button data-tab="crew" class="${panel === 'crew' ? 'selected' : ''}">Crew</button></div>`;
  if (panel === 'crew') return info + tabs + crewControls();
  const tasksHtml = tasks
    .map((t, i) => {
      const near = legal(`work:${t.id}`);
      const possible = !t.done && !seat.hold && (near || legal(`go:${t.id}`));
      return `<button class="task ${near ? 'hot' : ''} ${t.done ? 'done' : ''}" data-action="${near ? 'work' : 'go'}:${t.id}" ${possible ? '' : 'disabled'}><span class="num">${t.done ? '✓' : i + 1}</span><span>${clean(t.room)}<span class="sub">${clean(t.label)}</span></span><span class="jump">${t.done ? 'Done' : near ? 'Use' : 'Go'}</span></button>`;
    })
    .join('');
  const objective =
    role === 'imp'
      ? '<p>Get close to a crew member and strike unseen. Win when just one remains.</p><div id="strike" class="kicker"></div>'
      : tasksHtml;
  const hint =
    seat.hold > 0
      ? 'Working · <span id="hold-progress"></span>'
      : seat.dead
        ? 'Finish your tasks as a ghost. You can’t vote.'
        : seat.phase === 'play'
          ? 'Select a station to travel. Work when in reach.'
          : 'The deck is locked during meetings.';
  return (
    info +
    tabs +
    objective +
    `<div class="options"><span class="sub">${role === 'imp' && seat.phase === 'play' ? 'Strike nearby crew out of sight.' : hint}</span></div>`
  );
}

function showMeeting(changed) {
  const vote = seat.phase === 'vote';
  if (changed) {
    const m = seat.meeting;
    layer.className = 'meeting';
    layer.innerHTML = `<div class="row"><div><div class="line-label">Crew channel · ${seat.round}</div><h2 id="meet-title"></h2></div><div class="counter" id="time"></div></div>
      <div class="sub">${name(m.by)} ${m.why === 'body' ? `reported ${name(m.body)}’s body.` : 'called an emergency meeting.'}</div>
      <div class="vote-roster">${seat.roster.map((p) => `<div class="voter ${p.dead ? 'out' : ''}">${avatar(byId(p.id))}<strong>${name(p.id)}</strong><small>${p.dead ? 'Out' : p.ai ? 'AI' : 'You'}</small></div>`).join('')}</div>
      <div id="messages" role="log"></div><form id="speak"><input autocomplete="off" maxlength="70" id="words" aria-label="Table talk" placeholder="What did you see?"><button>Send</button></form>
      <div id="votes"></div>`;
    lastMessages = lastVotes = '';
    el('speak').hidden = seat.dead;
    el('speak').onsubmit = async (e) => {
      e.preventDefault();
      const field = el('words');
      const text = field.value.trim();
      if (text && (await input({ type: 'say', text }))) field.value = '';
    };
  }
  el('meet-title').textContent = vote ? 'Vote or skip' : 'Discuss the evidence';
  el('time').textContent = `${seconds(seat.remainingMs)}s`;
  const messages =
    seat.chat
      .map((line) => `<div class="msg"><b>${name(line.id)}</b><span>${clean(line.text)}</span></div>`)
      .join('') || '<span class="sub">The crew channel is open.</span>';
  if (messages !== lastMessages) {
    el('messages').innerHTML = lastMessages = messages;
    el('messages').scrollTop = el('messages').scrollHeight;
  }
  const votes = seat.choices
    .filter((c) => c.id.startsWith('vote:'))
    .map(
      (c) =>
        `<button data-action="${clean(c.id)}">${c.id === 'vote:skip' ? 'Skip' : `Vote ${name(c.id.slice(5))}`}</button>`,
    )
    .join('');
  const controls = seat.dead
    ? 'Ghosts can listen, not vote.'
    : vote
      ? votes || 'Vote recorded. Waiting for the crew…'
      : 'Voting opens when discussion ends.';
  if (controls !== lastVotes) el('votes').innerHTML = lastVotes = controls;
}
function showPhase() {
  const { phase, role, ejection, result, summary } = seat;
  const stage = ['discuss', 'vote'].includes(phase) ? 'meeting' : phase;
  const changed = lastOverlay !== stage;
  lastOverlay = stage;
  layer.hidden = stage === 'play';
  if (stage === 'meeting') return showMeeting(changed);
  if (!changed) return;
  layer.className = '';
  if (stage === 'play') {
    layer.replaceChildren();
    return;
  }
  if (stage === 'intro') {
    const imp = role === 'imp';
    layer.innerHTML = `${avatar(byId('pilot'))}<span class="line-label">Private assignment</span><h2 class="${imp ? 'warn' : 'mint'}">You’re ${imp ? 'the impostor' : 'crew'}</h2><p>${imp ? 'Strike out of sight. Leave just one crew member.' : 'Travel to the marked stations. Complete your tasks and identify the impostor.'}</p>`;
  } else if (stage === 'eject') {
    layer.className = 'ejection';
    layer.innerHTML = `${ejection.id ? `<div class="drift">${avatar(byId(ejection.id))}</div>` : ''}<div class="line-label">Vote result</div><h2>${ejection.id ? `${name(ejection.id)} ejected` : 'No ejection'}</h2><p>${ejection.id ? `They were ${ejection.impostor ? 'the impostor' : 'crew'}.` : ejection.tie ? 'The vote tied.' : 'The crew skipped this vote.'}</p>`;
  } else if (stage === 'over') {
    layer.className = 'outcome';
    const who = result.impostors.map(name).join(', ');
    const reason =
      {
        caught: 'The crew identified the impostor.',
        tasks: 'All repairs are complete.',
        kills: 'The crew lost the numbers advantage.',
      }[result.reason] || 'The round ended.';
    const results = `<div class="results">${summary.agents.map((a) => `<div class="resultline"><span>${name(a.seatId)} · AI</span><span>${a.effects} actions${a.swaps ? ` · ${a.afterSwap} after swap` : ''}</span></div>`).join('')}</div>`;
    const details = seat.sponsor
      ? `<div class="outcome-details"><div id="postgame-billing"></div>${results}</div>`
      : results;
    layer.innerHTML = `<div class="line-label">Round complete</div><h2>${result.winner === 'crew' ? 'Crew wins' : 'Impostor wins'}</h2><p>${reason} The impostor was ${who}.</p>${details}<button data-start class="primary">${seat.sponsor ? 'Play again with local AI' : 'Play again'} ${arrow}</button><button class="quiet" data-lobby>Back to lobby</button>`;
  }
}
let previousBill = '';
function billing(bill) {
  const panel = billingPanel;
  const parent = (bill && el('postgame-billing')) || billingHome;
  if (panel.parentElement !== parent) parent.append(panel);
  panel.hidden = !bill;
  el('stop').hidden = !bill || bill.stopped;
  if (!bill) return;
  const amounts = [
    ['Available', bill.availableStroops],
    ['Reserved', bill.heldStroops],
    ['Authorized', bill.authorizedStroops],
    ['Paid', bill.paidStroops],
    ['Returned', bill.returnedStroops],
  ];
  const ballotLabel = ballotLabels[bill.ballotStatus];
  const ballotStatus = ballotLabel
    ? `<div class="ballot-status"><strong>${ballotLabel}</strong>${bill.ballotStatus === 'accepted' && bill.receiptRef ? `<span class="sub">Receipt <code>${clean(bill.receiptRef)}</code></span>` : ''}</div>`
    : '';
  const html = `${ballotStatus}<div class="row"><strong>${clean(bill.name)}</strong><span class="counter">${bill.stopped ? 'Stopped' : 'Sponsored'}</span></div>
    <span class="sub">Cap: ${clean(bill.capStroops)} testnet stroops · player owes 0</span>
    <div class="amounts">${amounts.map(([title, value]) => `<div><span class="sub">${title}</span>${value == null ? 'Pending' : clean(value)}</div>`).join('')}</div>
    <span class="sub">Operator’s provider cost: ${bill.providerUsd == null ? 'unreported' : `US$${clean(bill.providerUsd)}`}. Payout settles an authorization, not an extra charge.</span>
    <span class="sub">${clean(bill.phase)} · ${bill.stopped ? 'No new spending.' : 'Stop at any time.'} ${bill.fallback === 'idle' ? 'Fallback chosen: leave the affected vote uncast.' : 'Local fallback agreed.'}</span>`;
  if (html !== previousBill) panel.innerHTML = previousBill = html;
}

let overview = false,
  bannerTimer,
  lastStep = 0,
  previousControls = '';
function setMap(open) {
  overview = open;
  renderer.setOverview(open);
  el('overview').setAttribute('aria-pressed', String(open));
  el('overview').innerHTML = `${open ? 'Close map' : 'Map'} <kbd>M</kbd>`;
  document.body.classList.toggle('overview', open);
}
function announce(message, type) {
  const box = el('announcement');
  clearTimeout(bannerTimer);
  box.textContent = message;
  box.className = type;
  box.hidden = false;
  bannerTimer = setTimeout(() => {
    box.hidden = true;
  }, 1250);
}
function actions() {
  const play = seat.phase === 'play';
  el('stick').hidden = el('immediate').hidden = el('overview').hidden = !play;
  if (!play) return;
  const choices = interactions();
  const work = seat.choices.find((c) => c.id.startsWith('work:'));
  if (work) choices.push(work);
  const html =
    choices
      .map(({ id, label }) => {
        const kind = id.split(':')[0];
        const verb = {
          button: 'Meeting',
          report: 'Report',
          work: seat.role === 'imp' ? 'Fake task' : 'Use',
          kill: 'Strike',
        }[kind];
        const subject = kind === 'kill' || kind === 'report' ? name(id.slice(id.indexOf(':') + 1)) : '';
        return `<button class="use ${kind}" data-action="${clean(id)}" aria-label="${kind === 'work' ? verb : clean(label)}" title="${kind === 'work' ? verb : clean(label)}"><strong>${verb}</strong>${subject ? `<small>${subject}</small>` : `<kbd>E</kbd>`}</button>`;
      })
      .join('') ||
    `<span class="use inactive">${seat.hold ? 'Working' : seat.role === 'imp' && seat.cooldownMs ? seconds(seat.cooldownMs) + 's' : seat.role === 'imp' ? 'Strike' : 'Use'}</span>`;
  if (html !== previousControls) el('immediate').innerHTML = previousControls = html;
}
el('overview').onclick = () => setMap(!overview);

function update(next) {
  if (next.phase !== seat?.phase) {
    setMap(false);
    document.body.dataset.phase = next.phase;
    if (next.phase !== 'intro') cue(next.phase);
    if (next.phase === 'discuss')
      announce(next.meeting.why === 'body' ? 'Body reported' : 'Emergency meeting', 'alert');
    else el('announcement').hidden = true;
    aim = null;
    if (next.phase !== 'play') {
      keys.clear();
      releaseStick();
    }
  }
  if (seat && next.phase === 'play') {
    if (!seat.dead && next.dead) {
      announce('You are a ghost', 'alert');
      cue('dead');
    } else if (next.tasks.some((task) => task.done && seat.tasks.some((old) => old.id === task.id && !old.done))) {
      if (next.role === 'imp') announce('Task simulated', 'done');
      else {
        announce('Task complete', 'done');
        renderer.taskComplete(next.x, next.y);
        cue('task');
      }
    }
  }
  seat = next;
  actions();
  el('location').textContent = seat.room;
  el('readout').textContent = seat.phase === 'play' ? 'In flight' : seat.phase;
  el('brief').textContent =
    seat.phase === 'over'
      ? 'Round complete. Roles will be dealt again on rematch.'
      : seat.dead
        ? 'You’re a ghost. Finish your remaining tasks.'
        : seat.role === 'imp'
          ? 'Avoid witnesses. Keep your identity hidden.'
          : 'Keep the ship running and find the impostor.';
  el('hint').textContent =
    seat.phase === 'play'
      ? 'WASD · E Use · R Report · Q Strike'
      : seat.phase === 'over'
        ? 'Match ended'
        : 'Private match · Clock running';
  const side = tasksPanel();
  if (side !== lastPanel) {
    el('side').innerHTML = lastPanel = side;
  }
  el('task-counter').textContent = `${seat.progress.done}/${seat.progress.total} tasks`;
  el('progress').value = seat.progress.done;
  if (el('strike'))
    el('strike').textContent = seat.cooldownMs > 0 ? `Strike in ${seconds(seat.cooldownMs)}s` : 'Strike ready';
  const holding = el('hold-progress');
  if (holding) holding.textContent = `${Math.round(seat.hold * 100)}%`;
  showPhase();
  billing(seat.sponsor);
}
function animate(now) {
  if (
    seat?.phase === 'play' &&
    !seat.dead &&
    now - lastStep > 260 &&
    seat.visible.some((p) => p.id === 'pilot' && p.moving)
  ) {
    cue('step');
    lastStep = now;
  }
  if (
    aim &&
    seat &&
    (Math.hypot(aim.x - seat.x, aim.y - seat.y) < 12 ||
      (now - aimIssued > 300 && !seat.visible.some((p) => p.id === 'pilot' && p.moving)))
  )
    aim = null;
  renderer.draw(seat, now, aim);
  requestAnimationFrame(animate);
}
canvas.addEventListener('pointerdown', (e) => {
  if (!e.isPrimary || e.button !== 0 || seat?.phase !== 'play') return;
  const point = renderer.point(e.clientX, e.clientY);
  if (overview) setMap(false);
  const station = stations.find((s) => Math.hypot(s.x - point.x, s.y - point.y) < 27);
  if (station && legal(`work:${station.id}`)) act(`work:${station.id}`);
  else if (station && legal(`go:${station.id}`)) act(`go:${station.id}`);
  else move(point);
});
const stick = el('stick');
let vector = null;
function joystick(e) {
  const rect = stick.getBoundingClientRect(),
    dx = e.clientX - rect.left - rect.width / 2,
    dy = e.clientY - rect.top - rect.height / 2;
  const length = Math.hypot(dx, dy);
  const gain = 1 / Math.max(length, rect.width * 0.32);
  vector = length > 6 ? { x: dx * gain, y: dy * gain } : null;
  stick.firstElementChild.style.transform = `translate(${dx * gain * 27}px,${dy * gain * 27}px)`;
}
function releaseStick() {
  vector = null;
  stick.firstElementChild.style.transform = '';
}
stick.onpointerdown = (e) => {
  stick.setPointerCapture(e.pointerId);
  joystick(e);
  nudge();
};
stick.onpointermove = (e) => {
  if (stick.hasPointerCapture(e.pointerId)) joystick(e);
};
stick.onlostpointercapture = releaseStick;
const directions = {
  w: [0, -1],
  arrowup: [0, -1],
  s: [0, 1],
  arrowdown: [0, 1],
  a: [-1, 0],
  arrowleft: [-1, 0],
  d: [1, 0],
  arrowright: [1, 0],
};
// Unlike click navigation, directional input must not route around a wall.
const floors = rooms.concat(
  links.map(([i, j]) => {
    const a = rooms[i],
      b = rooms[j];
    return {
      x: (a.x + b.x) / 2,
      y: (a.y + b.y) / 2,
      w: Math.abs(a.x - b.x) || corridor,
      h: Math.abs(a.y - b.y) || corridor,
    };
  }),
);
function stride(dx, dy) {
  const distance = Math.hypot(dx, dy);
  let x = seat.x,
    y = seat.y;
  for (let i = 1; i <= Math.ceil(distance); i++) {
    const a = Math.min(1, i / distance),
      nx = seat.x + a * dx,
      ny = seat.y + a * dy;
    if (!floors.some((r) => Math.abs(nx - r.x) <= r.w / 2 && Math.abs(ny - r.y) <= r.h / 2)) break;
    x = nx;
    y = ny;
  }
  aim = null;
  input({ type: 'move', x, y });
}
function nudge() {
  if ((!keys.size && !vector) || seat?.phase !== 'play' || document.querySelector('dialog[open]')) return;
  let x = vector?.x ?? 0,
    y = vector?.y ?? 0;
  for (const key of keys) {
    x += directions[key][0];
    y += directions[key][1];
  }
  if (x || y) {
    const step = 32 / Math.max(1, Math.hypot(x, y));
    stride(x * step, y * step);
  }
}
setInterval(nudge, 95);
window.addEventListener('keydown', (e) => {
  if (seat?.phase !== 'play' || document.querySelector('dialog[open]') || e.ctrlKey || e.metaKey || e.altKey)
    return;
  const key = e.key.toLowerCase();
  if (Object.hasOwn(directions, key)) {
    e.preventDefault();
    if (!e.repeat) {
      keys.add(key);
      nudge();
    }
  }
  if (key === 'm' && !e.repeat) setMap(!overview);
  if (key === 'escape' && overview) setMap(false);
  if (['e', 'q', 'r'].includes(key) && !e.repeat) {
    const available =
      key === 'e'
        ? seat.choices.find((c) => c.id.startsWith('work:') || c.id === 'button')
        : interactions().find((c) => c.id.startsWith(key === 'q' ? 'kill:' : 'report:'));
    if (available) act(available.id);
    else toast('Move closer to a task, a wreck or the Atrium console.');
  }
});
window.addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()));
window.addEventListener('blur', () => {
  keys.clear();
  releaseStick();
});
const expand = el('expand');
expand.hidden = !document.fullscreenEnabled;
expand.onclick = async () => {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
  } catch {
    toast('Fullscreen is not available in this window.');
  }
};
document.addEventListener('click', async (e) => {
  const button = e.target.closest('button');
  if (!button) return;
  if (button.id === 'sponsor-open' && crew.offer?.disclosure === publicBallot) {
    const offer = crew.offer;
    reviewedOffer = offer;
    el('sponsor-title').textContent = offer.name;
    el('terms').textContent =
      `Provider: ${offer.provider}. Up to ${offer.capStroops} testnet stroops. 1 per prompt token, 5 per output token. Offer expires ${new Date(offer.expiresAt).toLocaleString()}.`;
    for (const choice of el('sponsor').querySelectorAll('input')) choice.checked = false;
    el('funded').disabled = true;
    el('sponsor').showModal();
  }
  const data = button.dataset;
  if ('start' in data) await start();
  if ('reload' in data) location.assign('/');
  if ('lobby' in data) await leave();
  if (data.tab) {
    panel = data.tab;
    update(seat);
  }
  if (data.action) act(data.action);
  if (data.swap && !button.disabled && (await input({ type: 'swap', seatId: data.swap })))
    toast(`Controller switched for ${byId(data.swap).name}.`);
});
function selectedFallback() {
  const value = el('sponsor').querySelector('input[name="fallback"]:checked')?.value;
  return value === 'local' || value === 'idle' ? value : null;
}
el('sponsor').onchange = () => {
  el('funded').disabled = reviewedOffer?.disclosure !== publicBallot || !selectedFallback();
};
el('cancel-sponsor').onclick = () => el('sponsor').close();
el('funded').onclick = () => {
  const fallback = selectedFallback();
  if (fallback && reviewedOffer?.disclosure === publicBallot) {
    el('sponsor').close();
    start(reviewedOffer, fallback);
  }
};
el('stop').onclick = async () => {
  if (await input({ type: 'stop' })) toast('New paid work stopped. The game clock is still running.');
};
el('help').onclick = () => {
  keys.clear();
  el('manual').showModal();
};
el('done').onclick = () => el('manual').close();
el('share').onclick = () => {
  keys.clear();
  el('link').value = crewLink();
  el('copy').textContent = 'Copy link';
  el('invite').showModal();
};
el('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText(crewLink());
    el('copy').textContent = 'Copied';
  } catch {
    el('link').select();
    el('copy').textContent = 'Select and copy the link';
  }
};
el('back').onclick = () => el('invite').close();
el('exit').onclick = () => {
  keys.clear();
  el('leave').showModal();
};
el('stay').onclick = () => el('leave').close();
el('exit-now').onclick = () => {
  el('leave').close();
  leave();
};
requestAnimationFrame(animate);
try {
  crew = await request('crew');
  const requested = new URL(location.href).searchParams.get('crew');
  if (requested !== null && requested !== crew.digest)
    throw new Error('This crew revision is not installed on this host. The link granted no permissions.');
  lobby();
} catch (err) {
  errorScreen(err.message);
}

// QR Model 2, version 3-L: one block of 55 data and 15 error correction
// codewords. Fixed byte mode and mask 0 cover the short ASCII loopback link.
const qrSize = 29;
const qrData = 55;
const qrCheck = 15;

function gfTimes(a, b) {
  let product = 0;
  for (; b; b >>>= 1) {
    if (b & 1) product ^= a;
    a = (a << 1) ^ (a & 128 ? 0x11d : 0);
  }
  return product;
}

function qrCodewords(link) {
  const bytes = new Uint8Array(qrData + qrCheck);
  let length = 0;
  const append = (value, count) => {
    for (let i = count - 1; i >= 0; i--, length++) bytes[length >>> 3] |= ((value >>> i) & 1) << (7 - (length & 7));
  };
  append(4, 4); // byte mode
  append(link.length, 8);
  for (let i = 0; i < link.length; i++) append(link.charCodeAt(i), 8);
  append(0, 4); // terminator; the header leaves a four-bit offset
  for (let i = length >>> 3, pad = 0xec; i < qrData; i++, pad ^= 0xfd) bytes[i] = pad;

  const divisor = new Uint8Array(qrCheck);
  divisor[qrCheck - 1] = 1;
  for (let root = 1, i = 0; i < qrCheck; i++, root = gfTimes(root, 2)) {
    for (let j = 0; j < qrCheck; j++) divisor[j] = gfTimes(divisor[j], root) ^ (divisor[j + 1] ?? 0);
  }
  const check = bytes.subarray(qrData);
  for (let i = 0; i < qrData; i++) {
    const factor = bytes[i] ^ check[0];
    for (let j = 0; j < qrCheck; j++) check[j] = (check[j + 1] ?? 0) ^ gfTimes(divisor[j], factor);
  }
  return bytes;
}

/** Render a server-issued loopback party invite as self-contained SVG. */
export function partyInviteQr(link) {
  if (typeof link !== 'string' || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/#party=[A-Z2-7]{12}$/.test(link)) {
    throw new TypeError('Expected a loopback party invite link');
  }
  const bytes = qrCodewords(link);
  const size = qrSize;
  // 0 = unassigned data module, 1 = white, 2 = black.
  const modules = new Uint8Array(size * size);
  const set = (x, y, dark) => { modules[y * size + x] = dark ? 2 : 1; };
  for (let i = 0; i < size; i++) {
    set(i, 6, i % 2 === 0);
    set(6, i, i % 2 === 0);
  }
  for (const [cx, cy, finder] of [[3, 3, true], [size - 4, 3, true], [3, size - 4, true], [22, 22, false]]) {
    const radius = finder ? 4 : 2;
    for (let dy = -radius; dy <= radius; dy++) for (let dx = -radius; dx <= radius; dx++) {
      const x = cx + dx, y = cy + dy;
      if (x < 0 || x >= size || y < 0 || y >= size) continue;
      const distance = Math.max(Math.abs(dx), Math.abs(dy));
      set(x, y, finder ? distance !== 2 && distance !== 4 : distance !== 1);
    }
  }
  const format = i => (0x77c4 >>> i) & 1; // BCH-encoded level L, mask 0
  for (let i = 0; i < 6; i++) set(8, i, format(i));
  set(8, 7, format(6));
  set(8, 8, format(7));
  set(7, 8, format(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, format(i));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, format(i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, format(i));
  set(8, size - 8, true);

  let bit = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let row = 0; row < size; row++) {
      const y = ((right + 1) & 2) === 0 ? size - 1 - row : row;
      for (let x = right; x >= right - 1; x--) {
        if (modules[y * size + x]) continue;
        const dark = (bytes[bit >>> 3] >>> (7 - (bit++ & 7))) & 1;
        set(x, y, dark ^ ((x + y) % 2 === 0));
      }
    }
  }

  let path = '';
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    if (modules[y * size + x] === 2) path += `M${x + 4} ${y + 4}h1v1h-1z`;
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 37 37" width="185" height="185" role="img" aria-label="Scannable party invitation" shape-rendering="crispEdges"><path fill="white" d="M0 0h37v37H0z"/><path fill="black" d="${path}"/></svg>`;
}

const markup = `
  <div class="bagle-notice" data-ref="notice" role="status" aria-atomic="true"></div>
  <p class="bagle-notice" data-ref="receipt" role="status" aria-atomic="true"></p>
  <p class="bagle-notice" data-ref="network" role="status" aria-atomic="true"></p>
  <section class="bagle-panel bagle-stack" data-ref="recovering" hidden>
    <h2>Checking your session</h2>
    <p class="bagle-sub">Looking for your existing seat or spectator place.</p>
    <button type="button" data-ref="retry" data-action="retry" hidden>Recover admission</button>
  </section>
  <form class="bagle-panel bagle-stack" data-ref="entry" hidden>
    <div class="bagle-entry-title">
      <p class="bagle-eyebrow">Get in the game</p>
      <h2 data-ref="entryHeading" tabindex="-1">Find your room</h2>
    </div>
    <label>Display name <input data-ref="name" maxlength="24" required autocomplete="off"></label>
    <div class="bagle-grid">
      <div class="bagle-stack">
        <h3>With an invite</h3>
        <p class="bagle-sub">Each code is for one person. Party invites group you for public play; room invites admit you to a particular room.</p>
        <label>One-time invite code <input data-ref="code" maxlength="128" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
        <label class="bagle-opt"><input data-ref="partyCode" type="checkbox"> This is a party invite</label>
        <div class="bagle-line"><button class="bagle-primary" type="submit" data-ref="join">Join with code</button></div>
      </div>
      <div class="bagle-stack">
        <h3>Without an invite</h3>
        <p class="bagle-sub">Start an invite-only room, or opt in to match with other local players.</p>
        <label class="bagle-opt"><input data-ref="publicOpt" type="checkbox"> Opt in to public matching</label>
        <div class="bagle-line">
          <button type="button" data-action="create">Create room</button>
          <button type="button" data-action="match" data-ref="match">Find public match</button>
          <button type="button" data-action="party-create">Create party</button>
        </div>
      </div>
    </div>
  </form>
  <section class="bagle-panel bagle-stack bagle-party" data-ref="party" hidden>
    <h2 data-ref="partyHeading" tabindex="-1">Your party</h2>
    <p class="bagle-sub" data-ref="partyStatus"></p>
    <ul class="bagle-list" data-ref="partyMembers" aria-label="Party members"></ul>
    <div class="bagle-line">
      <button type="button" data-action="party-invite" data-ref="partyInvite">Invite friend</button>
      <label class="bagle-opt" data-ref="partyOptLabel"><input data-ref="partyOpt" type="checkbox"> Opt in to public matching</label>
      <button type="button" class="bagle-primary" data-action="party-match" data-ref="partyMatch">Find public match together</button>
      <button type="button" class="bagle-primary" data-action="party-rematch" data-ref="partyRematch">Rematch as party</button>
      <button type="button" data-action="disconnect" data-ref="partyDisconnect">Disconnect party session</button>
      <button type="button" data-action="resume" data-ref="partyResume">Resume party session</button>
      <button type="button" data-action="leave" data-ref="partyLeave">Leave party</button>
    </div>
    <div class="bagle-stack bagle-invite" data-ref="partyShare" hidden>
      <p class="bagle-sub" data-ref="partyExpiry"></p>
      <label>One-time party link <input data-ref="partyLink" readonly></label>
      <div class="bagle-line"><button type="button" data-action="party-copy">Copy party link</button></div>
      <label>One-time party code <input data-ref="partyInviteCode" readonly></label>
      <div data-ref="partyQr"></div>
    </div>
  </section>
  <section class="bagle-stack" data-ref="room" hidden>
    <div class="bagle-panel bagle-stack">
      <div class="bagle-line bagle-between">
        <div><p class="bagle-eyebrow">Your room</p><h2 data-ref="roomHeading" tabindex="-1"></h2></div>
        <span class="bagle-pill" data-ref="phase"></span>
      </div>
      <p class="bagle-sub" data-ref="identity"></p>
      <p class="bagle-sub" data-ref="connection"></p>
      <div class="bagle-line">
        <button type="button" data-action="disconnect" data-ref="disconnect">Disconnect</button>
        <button class="bagle-primary" type="button" data-action="resume" data-ref="resume">Resume seat or view</button>
        <button type="button" data-action="leave" data-ref="roomLeave">Leave room</button>
      </div>
    </div>
    <div class="bagle-grid bagle-room-grid">
      <div class="bagle-stack">
        <section class="bagle-panel bagle-stack" data-ref="game"></section>
        <section class="bagle-panel bagle-stack" data-ref="setup">
          <h3>Ready check</h3>
          <p class="bagle-sub" data-ref="readyHint"></p>
          <div class="bagle-line">
            <button type="button" data-action="ready" data-ref="ready">Mark ready</button>
            <button class="bagle-primary" type="button" data-action="start" data-ref="start">Start match</button>
          </div>
        </section>
      </div>
      <div class="bagle-stack">
        <section class="bagle-panel bagle-stack">
          <div class="bagle-line bagle-between"><h3>Seats &amp; spectators</h3><span class="bagle-pill" data-ref="capacity"></span></div>
          <ul class="bagle-list" data-ref="seats" aria-label="Team seats"></ul>
          <div data-ref="watchers" hidden>
            <h3>Spectators</h3>
            <ul class="bagle-list" data-ref="spectators" aria-label="Spectators"></ul>
          </div>
          <div class="bagle-stack" data-ref="promotion" hidden>
            <p class="bagle-sub" data-ref="promotionText" role="status"></p>
            <div class="bagle-line"><button class="bagle-primary" type="button" data-action="accept">Accept seat</button></div>
          </div>
        </section>
        <section class="bagle-panel bagle-stack" data-ref="share" hidden>
          <h3>Private invites</h3>
          <p class="bagle-sub">Create a link for exactly one admission. Share it only with the intended guest.</p>
          <div class="bagle-line">
            <button type="button" data-action="invite-player" data-ref="invitePlayer">Invite player</button>
            <button type="button" data-action="invite-spectator">Invite spectator</button>
          </div>
          <div class="bagle-stack bagle-invite" data-ref="invite" hidden>
            <p class="bagle-sub" data-ref="inviteExpiry"></p>
            <label>One-time link <input data-ref="inviteLink" readonly></label>
            <div class="bagle-line"><button type="button" data-action="copy">Copy invite link</button></div>
            <label>One-time code <input data-ref="inviteCode" readonly></label>
          </div>
        </section>
      </div>
    </div>
  </section>`;

const errorMessages = {
  malformed: 'Check the display name and invite code, then try again.',
  forbidden: 'This session cannot do that.',
  unavailable: 'That option is no longer available.',
  conflict: 'The room changed before that could happen. Check the current room and try again.',
  full: 'There is no room for that admission. Ask the host whether a different invite is available.',
  invite_invalid: 'That invite was not found. Check the code or ask the host for a new one.',
  invite_expired: 'That invite expired. Ask the host for a new one.',
  invite_used: 'That invite was already used. Ask the host for a new one.',
  admission_failed: 'That entry attempt could not be completed. Start a new attempt with a fresh invite if needed.',
  revoked: 'Your room access was revoked. This session cannot regain the seat.',
  expired: 'Your room session expired. A new admission is required.',
  unauthenticated: 'This room session is no longer recognized. A new admission is required.',
  closed: 'The room has closed.',
  stale: 'That room action is no longer current.',
  already_acted: 'You already submitted an action for this decision.',
  illegal_choice: 'That choice is not available.',
  not_ready: 'All players must be connected and ready before the match can start.',
  wrong_phase: 'That action is not available in this phase.',
  opt_in_required: 'Opt in before finding a public match.',
  no_seat: 'There is no seat available for takeover now.',
  no_promotion: 'That offer is no longer available.',
  pending_effect: 'The room is still settling a previous action.',
  disconnected: 'Resume the disconnected session before continuing.',
  leader_transfer_required: 'Transfer party leadership to a connected member before leaving.',
};

const legacyActionErrors = {
  stale: 'That turn or room action is no longer current.',
  already_acted: 'You already submitted an intent for this turn.',
  illegal_choice: 'That choice is not available in this turn.',
};

const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
const setDisabled = (button, disabled) => button.setAttribute('aria-disabled', String(disabled));
const isDisabled = button => button.getAttribute('aria-disabled') === 'true';
const region = (room, party, session) => room ? 'room' : party ? 'party' : session ? 'recovering' : 'entry';
const admissions = new Set(['join', 'create', 'match', 'party-create', 'party-join']);

export function createLobbyClient({ url = '', fetch: send = globalThis.fetch } = {}) {
  return Object.freeze({
    async request(action, data, { session, roomId, signal } = {}) {
      const headers = { Accept: 'application/json' };
      if (session) headers.Authorization = `Bearer ${session}`;
      if (roomId) headers['X-Bagle-Room'] = roomId;
      if (data !== undefined) headers['Content-Type'] = 'application/json';
      const result = await send(`${url}/api/${action}`, {
        method: data === undefined ? 'GET' : 'POST', headers, body: data === undefined ? undefined : JSON.stringify(data),
        cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal,
      });
      const json = await result.json();
      if (!result.ok) throw { status: result.status, code: json.error };
      return json;
    },
  });
}

function readInvite(window) {
  const url = new URL(window.location.href);
  const fragment = new URLSearchParams(url.hash.slice(1));
  const party = fragment.has('party');
  const key = party ? 'party' : 'invite';
  if (!fragment.has(key)) return null;
  const code = fragment.get(key);
  fragment.delete(key);
  url.hash = fragment.toString();
  window.history.replaceState(window.history.state, '', url);
  return code.length <= 128 ? { code, party } : null;
}

function rosterItem(document, isSeat) {
  const element = document.createElement('li');
  const details = document.createElement('div');
  const title = document.createElement('div');
  title.className = 'bagle-member-label';
  const meta = document.createElement('div');
  meta.className = 'bagle-sub';
  details.append(title, meta);
  element.className = 'bagle-line bagle-between';
  element.append(details);
  const controls = document.createElement('div');
  controls.className = 'bagle-line';
  const button = action => {
    const node = document.createElement('button');
    node.type = 'button';
    node.dataset.action = action;
    node.textContent = action === 'kick' ? 'Kick' : 'Offer seat';
    controls.append(node);
    return node;
  };
  const kick = button('kick');
  const promote = isSeat ? null : button('promote');
  element.append(controls);
  return { element, title, meta, controls, kick, promote };
}

function reconcile(items, list, rows, render) {
  let next = list.firstChild;
  for (const row of rows) {
    const key = row.id;
    const item = render(items.get(key), row);
    items.set(key, item);
    if (item.element === next) next = next.nextSibling;
    else list.insertBefore(item.element, next);
  }
  while (next) {
    const node = next;
    next = next.nextSibling;
    items.delete(node.dataset.key);
    node.remove();
  }
}

/** The game signal aborts on unmount. Pass the returned entry draft only to a replacement in the same tab. */
export function mountLobby(container, { mountGame, teamLabel = team => `Team ${team}`, sessionKey = 'bagle:lobby', draft } = {}) {
  const document = container.ownerDocument;
  const window = document.defaultView;
  const root = document.createElement('div');
  root.className = 'bagle-lobby';
  root.innerHTML = markup;
  const el = Object.fromEntries([...root.querySelectorAll('[data-ref]')].map(node => [node.dataset.ref, node]));
  const entryButtons = el.entry.querySelectorAll('button');
  const roomButtons = el.room.querySelectorAll('button[data-action]');
  const partyButtons = el.party.querySelectorAll('button[data-action]');
  const seats = new Map();
  const spectators = new Map();
  const partyRows = new Map();
  const inviteFromLink = readInvite(window);
  const lobbyClient = createLobbyClient({ fetch: window.fetch.bind(window) });
  const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  const lifetime = new AbortController();
  let session = window.sessionStorage.getItem(sessionKey);
  const pendingKey = `${sessionKey}:admission`;
  let pending = !session && JSON.parse(window.sessionStorage.getItem(pendingKey));
  if (session) window.sessionStorage.removeItem(pendingKey);
  let room = null;
  let you = null;
  let party = null;
  let invite = null;
  let partyInvite = null;
  let busy = false;
  let visibleRegion;
  let pollTimer;
  let pollRequest;
  el.code.value = inviteFromLink?.code ?? draft?.code ?? '';
  el.partyCode.checked = inviteFromLink?.party ?? !!draft?.partyCode;
  el.name.value = draft?.name ?? '';
  el.publicOpt.checked = !inviteFromLink && !!draft?.publicOpt;
  const renderGame = mountGame?.(el.game, (action, turn) =>
    run('action', turn === undefined ? action : { choice: action, turn }), lifetime.signal);
  el.game.hidden = !renderGame;
  container.replaceChildren(root);

  function storeSession(next) {
    session = next;
    if (next) window.sessionStorage.setItem(sessionKey, next);
    else window.sessionStorage.removeItem(sessionKey);
  }

  function clearAttempt() {
    pending = null;
    window.sessionStorage.removeItem(pendingKey);
  }

  async function recoverAdmission() {
    if (!pending || busy || lifetime.signal.aborted) return;
    const { action, data } = pending;
    await run(action, data);
  }

  function request(action, data, signal) {
    return lobbyClient.request(action, data, { session, signal, roomId: party && room?.id });
  }

  function updateState(state) {
    if (room?.id !== state.room?.id) invite = null;
    room = state.room;
    you = state.you;
    party = state.party ?? null;
    if (!you?.isHost || !you.connected) invite = null;
    if (!party || party.leaderId !== party.youId || !party.connected || room) partyInvite = null;
    if (you?.receipt) showReceipt(you.receipt, you.receipt.status);
    else if (!you?.generation) setText(el.receipt, '');
  }

  function showReceipt(decision, status) {
    const result = status === 'applied' ? 'recorded' : status === 'rejected' ? 'rejected' : 'is awaiting confirmation';
    setText(el.receipt, Object.hasOwn(decision, 'turn') ? `Turn ${decision.turn} intent ${result}.` : `Action ${result}.`);
  }

  function reportFailure(failure, action, legacy = false) {
    const { status, code } = failure;
    if (status === 401 && (code === 'revoked' || code === 'expired' || code === 'unauthenticated')) {
      storeSession(null);
      updateState({ room: null, you: null });
      setText(el.network, '');
    }
    if (action === 'state' && status !== 401) {
      setText(el.network, 'Connection interrupted. Your browser will check the existing session again.');
    } else {
      const messages = legacy && Object.hasOwn(legacyActionErrors, code) ? legacyActionErrors : errorMessages;
      setText(el.notice, Object.hasOwn(messages, code) ? messages[code] : action === 'state'
        ? 'Unable to check this session.'
        : 'That request could not be confirmed. Check the room before trying again.');
    }
  }

  function schedule() {
    if (session && !lifetime.signal.aborted) pollTimer = window.setTimeout(poll, 400);
  }

  async function poll() {
    if (lifetime.signal.aborted) return;
    const current = new AbortController();
    pollRequest = current;
    try {
      const { state } = await request('state', undefined, current.signal);
      if (pollRequest !== current) return;
      updateState(state);
      setText(el.network, '');
    } catch (failure) {
      if (pollRequest === current) reportFailure(failure, 'state');
    } finally {
      if (pollRequest === current) {
        pollRequest = null;
        render();
        schedule();
      }
    }
  }

  const confirmations = {
    disconnect: 'Disconnected. Resume before the grace period expires to keep your place.',
    resume: 'Resumed your existing session.',
    leave: 'You left the session.',
    kick: 'Guest removed from the room.',
    'party-invite': 'One-time party invitation created.',
    'party-transfer': 'Party leadership transferred.',
    'party-match': 'Your party joined a public room together.',
    'party-rematch': 'Your party entered a fresh room. Mark ready to play again.',
  };

  async function run(action, data = {}, confirmation = confirmations[action]) {
    if (busy || lifetime.signal.aborted) return;
    window.clearTimeout(pollTimer);
    const previousPoll = pollRequest;
    pollRequest = null;
    previousPoll?.abort();
    busy = true;
    setText(el.notice, '');
    render();
    const admission = admissions.has(action);
    try {
      if (admission && !pending) {
        const bytes = window.crypto.getRandomValues(new Uint8Array(32));
        const attempt = window.btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
        const record = { action, data: { ...data, attempt } };
        window.sessionStorage.setItem(pendingKey, JSON.stringify(record));
        pending = record;
      }
      const reply = await request(action, admission ? pending.data : data, lifetime.signal);
      if (lifetime.signal.aborted) return;
      if (reply.session) storeSession(reply.session);
      if (admission) clearAttempt();
      if (action === 'leave') storeSession(null);
      if (action === 'join' || action === 'party-join') el.code.value = '';
      updateState(reply.state);
      if (action === 'party-invite') partyInvite = reply.invite;
      else if (reply.invite) invite = reply.invite;
      setText(el.network, '');
      if (confirmation) setText(el.notice, confirmation);
      if (reply.action) {
        showReceipt(data, reply.action.status);
        return reply.action;
      }
    } catch (failure) {
      if (!lifetime.signal.aborted) {
        if (admission && failure.status >= 400 && failure.status < 500) clearAttempt();
        reportFailure(failure, action, action === 'action' && data?.turn !== undefined);
        if (action === 'action') return { error: failure.code ?? 'unavailable' };
      }
    } finally {
      busy = false;
      if (!lifetime.signal.aborted) {
        render();
        schedule();
      }
    }
  }

  function renderRoster() {
    const occupied = room.seats.reduce((count, seat) => count + Number(seat.memberId !== null), 0);
    setText(el.capacity, `${occupied}/${room.capacity} seats filled`);
    const canPromote = room.phase !== 'finished' && (occupied < room.capacity || room.members.some(member => member.role === 'bot'));
    const canModerate = you.connected && you.isHost;
    const update = (existing, key, member, seat = null) => {
      const item = existing ?? rosterItem(document, seat !== null);
      item.element.dataset.key = key;
      const mine = member?.id === you.id;
      const label = member?.name ?? 'Open seat';
      setText(item.title, seat ? `${teamLabel(seat.team)} · ${label}` : label);
      setText(item.meta, member ? [
        mine ? 'You' : '', member.id === room.hostId ? 'Host' : '', member.role === 'bot' ? 'Bot' : '',
        !member.connected ? 'Disconnected' : room.phase === 'lobby' && member.role === 'player' ? (member.ready ? 'Ready' : 'Not ready') : '',
      ].filter(Boolean).join(' · ') : room.phase === 'lobby' ? 'Bot fills at start if still open' : 'Available for takeover');
      const kick = canModerate && member && !mine && member.role !== 'bot';
      const promote = canModerate && !seat && member.connected && canPromote;
      item.controls.hidden = !(kick || promote);
      item.kick.hidden = !kick;
      if (item.promote) item.promote.hidden = !promote;
      for (const button of [kick && item.kick, promote && item.promote]) {
        if (!button) continue;
        button.dataset.member = member.id;
        button.setAttribute('aria-label', `${button.textContent} ${member.name}`);
        setDisabled(button, busy);
      }
      return item;
    };
    reconcile(seats, el.seats, room.seats, (item, seat) =>
      update(item, seat.id, room.members.find(member => member.id === seat.memberId), seat));
    const watchers = room.members.filter(member => member.role === 'spectator');
    el.watchers.hidden = watchers.length === 0;
    reconcile(spectators, el.spectators, watchers, (item, member) => update(item, member.id, member));
  }

  function renderParty(now) {
    el.party.hidden = !party;
    if (!party) {
      if (partyRows.size) { partyRows.clear(); el.partyMembers.replaceChildren(); }
    } else {
      const isLeader = party.leaderId === party.youId;
      const canLead = isLeader && party.connected;
      const canQueue = canLead && !room;
      const allConnected = party.members.every(member => member.connected);
      const status = party.leaderId === null ? 'No leader. Leave and form a new party to match again.' :
        party.connected ? 'Connected' : 'Disconnected · resume this party session.';
      setText(el.partyStatus, `${party.members.length}/${party.capacity} party members · ${status}`);
      el.partyMatch.hidden = el.partyOptLabel.hidden = !canQueue;
      el.partyInvite.hidden = !canQueue || party.members.length >= party.capacity;
      el.partyRematch.hidden = !canLead || room?.phase !== 'finished';
      el.partyDisconnect.hidden = !!room || !party.connected;
      el.partyResume.hidden = !!room || party.connected;
      if (!canQueue) el.partyOpt.checked = false;
      el.partyOpt.disabled = busy;
      for (const button of partyButtons) {
        setDisabled(button, busy || (button === el.partyMatch && (!el.partyOpt.checked || !allConnected)) ||
          (button === el.partyRematch && !allConnected));
      }
      reconcile(partyRows, el.partyMembers, party.members, (item, member) => {
        if (!item) {
          const element = document.createElement('li');
          element.className = 'bagle-line bagle-between';
          const label = document.createElement('span');
          const transfer = document.createElement('button');
          transfer.type = 'button';
          transfer.dataset.action = 'party-transfer';
          transfer.dataset.member = element.dataset.key = member.id;
          transfer.textContent = 'Transfer leadership';
          element.append(label, transfer);
          item = { element, label, transfer };
        }
        setText(item.label, `${member.name}${member.id === party.leaderId ? ' · Leader' : ''}${member.connected ? '' : ' · Disconnected'}`);
        item.transfer.hidden = !canLead || !member.connected || member.id === party.youId;
        item.transfer.setAttribute('aria-label', `Transfer leadership to ${member.name}`);
        setDisabled(item.transfer, busy);
        return item;
      });
    }

    if (partyInvite?.expiresAt <= now) partyInvite = null;
    el.partyShare.hidden = !partyInvite;
    if (partyInvite) {
      if (el.partyInviteCode.value !== partyInvite.code) {
        el.partyLink.value = partyInvite.link;
        el.partyInviteCode.value = partyInvite.code;
        el.partyQr.innerHTML = partyInviteQr(partyInvite.link);
        setText(el.partyExpiry, `Expires at ${time.format(partyInvite.expiresAt)} · loopback only`);
      }
    } else if (el.partyInviteCode.value) {
      el.partyLink.value = el.partyInviteCode.value = '';
      el.partyQr.replaceChildren();
    }
  }

  function render() {
    if (lifetime.signal.aborted) return;
    const now = Date.now();
    const currentRegion = region(room, party, session || pending);
    el.retry.hidden = !pending || busy;
    el.entry.hidden = currentRegion !== 'entry';
    el.recovering.hidden = currentRegion !== 'recovering';
    el.room.hidden = currentRegion !== 'room';
    const focusHeading = visibleRegion !== undefined && currentRegion !== visibleRegion;
    visibleRegion = currentRegion;
    renderParty(now);
    if (!room) {
      for (const button of entryButtons) setDisabled(button, busy || (button === el.match && !el.publicOpt.checked));
      el.name.readOnly = el.code.readOnly = busy;
      el.publicOpt.disabled = el.partyCode.disabled = busy;
      if (el.inviteLink.value) el.inviteLink.value = el.inviteCode.value = '';
      if (seats.size) { seats.clear(); el.seats.replaceChildren(); }
      if (spectators.size) { spectators.clear(); el.spectators.replaceChildren(); }
      renderGame?.(null);
      if (focusHeading && currentRegion === 'entry') el.entryHeading.focus();
      if (focusHeading && currentRegion === 'party') el.partyHeading.focus();
      return;
    }
    const { phase } = room;
    const me = room.members.find(member => member.id === you.id);
    const ownSeat = room.seats.find(seat => seat.id === you.seatId);
    const team = ownSeat ? teamLabel(ownSeat.team) : 'Spectator';
    setText(el.roomHeading, room.visibility === 'public' ? 'Public room' : 'Private room');
    setText(el.phase, phase === 'lobby' ? 'Waiting room' : phase === 'playing' ? 'Match in progress' : 'Match complete');
    setText(el.identity, `${me.name} · ${team}${you.isHost ? ' · Host' : ''}${you.generation == null ? '' : ` · Control generation ${you.generation}`}`);
    setText(el.connection, you.connected ? 'Connected' : you.graceUntil
      ? `Disconnected · resume before ${time.format(you.graceUntil)}` : 'Disconnected · resume this session');
    const connectionControl = you.connected ? el.disconnect : el.resume;
    const previousControl = you.connected ? el.resume : el.disconnect;
    const restoreConnectionFocus = document.activeElement === previousControl;
    connectionControl.hidden = false;
    previousControl.hidden = true;
    if (restoreConnectionFocus) connectionControl.focus();
    el.roomLeave.hidden = !!party;
    el.setup.hidden = phase !== 'lobby';
    el.ready.hidden = !you.connected || you.role !== 'player';
    setText(el.ready, you.ready ? 'Mark not ready' : 'Mark ready');
    el.start.hidden = !you.isHost || !you.connected;
    setText(el.readyHint, you.role === 'spectator' ? 'Spectators can watch without marking ready.' :
      'Every player must be connected and ready. Any open seat gets a bot when the host starts.');
    el.share.hidden = !you.isHost || !you.connected || phase === 'finished';
    if (invite && (invite.expiresAt <= now || el.share.hidden)) invite = null;
    el.invite.hidden = !invite;
    if (invite) {
      if (el.inviteCode.value !== invite.code) {
        const link = new URL(window.location.href);
        link.search = '';
        link.hash = new URLSearchParams({ invite: invite.code }).toString();
        el.inviteLink.value = link.href;
        el.inviteCode.value = invite.code;
      }
      setText(el.inviteExpiry, `${invite.role === 'player' ? 'Player' : 'Spectator'} invite · expires at ${time.format(invite.expiresAt)}`);
    } else {
      el.inviteLink.value = el.inviteCode.value = '';
    }
    const offer = you.connected && you.promotion?.expiresAt > now ? you.promotion : null;
    el.promotion.hidden = !offer;
    setText(el.promotionText, offer ? `Offer to play on ${teamLabel(room.seats.find(seat => seat.id === offer.seatId).team)} · expires at ${time.format(offer.expiresAt)}` : '');
    for (const button of roomButtons) {
      setDisabled(button, busy || (button === el.start && !you.canStart) ||
        (button === el.invitePlayer && (phase !== 'lobby' || room.seats.every(seat => seat.memberId !== null))));
    }
    renderRoster();
    renderGame?.({ roomId: room.id, game: room.game, phase, spectatorDelayMs: room.spectatorDelayMs, you, busy });
    if (focusHeading) el.roomHeading.focus();
  }

  function displayName() {
    const name = el.name.value.trim();
    if (!name) {
      setText(el.notice, 'Enter a display name.');
      el.name.focus();
    }
    return name;
  }

  el.entry.addEventListener('submit', event => {
    event.preventDefault();
    if (session || busy) return;
    const name = displayName();
    if (!name) return;
    const code = el.code.value.trim();
    if (!code) {
      setText(el.notice, 'Enter a one-time invite code.');
      el.code.focus();
      return;
    }
    void run(el.partyCode.checked ? 'party-join' : 'join', { name, code });
  });
  el.publicOpt.addEventListener('change', render);
  el.partyOpt.addEventListener('change', render);
  root.addEventListener('click', async event => {
    const button = event.target.closest('button[data-action]');
    if (!button || isDisabled(button) || busy) return;
    const { action, member } = button.dataset;
    switch (action) {
      case 'retry': void recoverAdmission(); break;
      case 'create':
      case 'match':
      case 'party-create': {
        if (session) break;
        const name = displayName();
        if (name) void run(action, action === 'match' ? { name, optIn: true } :
          action === 'create' ? { name, visibility: el.publicOpt.checked ? 'public' : 'private' } : { name });
        break;
      }
      case 'party-match': void run(action, { optIn: el.partyOpt.checked }); break;
      case 'party-transfer': void run(action, { memberId: member }); break;
      case 'ready': void run(action, { ready: !you.ready }); break;
      case 'kick': void run(action, { memberId: member }); break;
      case 'promote': void run(action, { memberId: member }, 'Seat offer sent. The spectator must accept before they can play.'); break;
      case 'accept': void run('promote', { memberId: you.id }, 'You accepted the seat.'); break;
      case 'invite-player':
      case 'invite-spectator': void run('invite', { role: action === 'invite-player' ? 'player' : 'spectator' }, 'One-time invite created.'); break;
      case 'party-copy':
      case 'copy': {
        const input = action === 'party-copy' ? el.partyLink : el.inviteLink;
        const link = input.value;
        if (!link) break;
        try {
          await window.navigator.clipboard.writeText(link);
          if (input.value === link) setText(el.notice, 'Invite link copied.');
        } catch {
          if (input.value !== link) break;
          input.focus();
          input.select();
          setText(el.notice, 'Copy the selected invite link with your keyboard or device menu.');
        }
        break;
      }
      case 'party-invite':
      case 'party-rematch':
      case 'start':
      case 'disconnect':
      case 'resume':
      case 'leave': void run(action); break;
    }
  });
  render();
  if (session) void poll();
  else if (pending) void recoverAdmission();
  else if (inviteFromLink) setText(el.notice, 'Invite code filled in. Enter your display name to join.');

  return () => {
    lifetime.abort();
    window.clearTimeout(pollTimer);
    const previousPoll = pollRequest;
    pollRequest = null;
    previousPoll?.abort();
    root.remove();
    if (!session && !pending) return {
      code: el.code.value, name: el.name.value, publicOpt: el.publicOpt.checked,
      ...(el.partyCode.checked && { partyCode: true }),
    };
  };
}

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
        <p class="bagle-sub">Each code admits one player or spectator. Ask the host for another if it’s expired or already used.</p>
        <label>One-time invite code <input data-ref="code" maxlength="128" autocomplete="off" autocapitalize="off" spellcheck="false"></label>
        <div class="bagle-line"><button class="bagle-primary" type="submit" data-ref="join">Join with code</button></div>
      </div>
      <div class="bagle-stack">
        <h3>Without an invite</h3>
        <p class="bagle-sub">Start an invite-only room, or opt in to match with other local players.</p>
        <label class="bagle-opt"><input data-ref="publicOpt" type="checkbox"> Opt in to public matching</label>
        <div class="bagle-line">
          <button type="button" data-action="create">Create room</button>
          <button type="button" data-action="match" data-ref="match">Find public match</button>
        </div>
      </div>
    </div>
  </form>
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
        <button type="button" data-action="leave">Leave room</button>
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
  disconnected: 'Resume your room session before acting.',
};

const legacyActionErrors = {
  stale: 'That turn or room action is no longer current.',
  already_acted: 'You already submitted an intent for this turn.',
  illegal_choice: 'That choice is not available in this turn.',
};

const setText = (node, text) => { if (node.textContent !== text) node.textContent = text; };
const setDisabled = (button, disabled) => button.setAttribute('aria-disabled', String(disabled));
const isDisabled = button => button.getAttribute('aria-disabled') === 'true';
const region = (room, session) => room ? 'room' : session ? 'recovering' : 'entry';

function readInvite(window) {
  const url = new URL(window.location.href);
  const fragment = new URLSearchParams(url.hash.slice(1));
  if (!fragment.has('invite')) return '';
  const code = fragment.get('invite');
  fragment.delete('invite');
  url.hash = fragment.toString();
  window.history.replaceState(window.history.state, '', url);
  return code.length <= 128 ? code : '';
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
  const seats = new Map();
  const spectators = new Map();
  const inviteFromLink = readInvite(window);
  const time = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit', second: '2-digit' });
  const lifetime = new AbortController();
  let session = window.sessionStorage.getItem(sessionKey);
  const pendingKey = `${sessionKey}:admission`;
  let pending = !session && JSON.parse(window.sessionStorage.getItem(pendingKey));
  if (session) window.sessionStorage.removeItem(pendingKey);
  let room = null;
  let you = null;
  let invite = null;
  let busy = false;
  let visibleRegion;
  let pollTimer;
  let pollRequest;
  el.code.value = inviteFromLink || draft?.code || '';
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

  async function request(action, data, signal) {
    const headers = { Accept: 'application/json' };
    if (session) headers.Authorization = `Bearer ${session}`;
    if (data !== undefined) headers['Content-Type'] = 'application/json';
    const result = await window.fetch(`/api/${action}`, {
      method: data === undefined ? 'GET' : 'POST', headers, body: data === undefined ? undefined : JSON.stringify(data),
      cache: 'no-store', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal,
    });
    const json = await result.json();
    if (!result.ok) throw { status: result.status, code: json.error };
    return json;
  }

  function updateState(state) {
    room = state.room;
    you = state.you;
    if (!you?.isHost || !you.connected) invite = null;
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
    resume: 'Resumed your existing room session.',
    leave: 'You left the room.',
    kick: 'Guest removed from the room.',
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
    const admission = ['join', 'create', 'match'].includes(action);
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
      if (action === 'join') el.code.value = '';
      updateState(reply.state);
      if (reply.invite) invite = reply.invite;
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

  function render() {
    if (lifetime.signal.aborted) return;
    const currentRegion = region(room, session || pending);
    el.retry.hidden = !pending || busy;
    el.entry.hidden = currentRegion !== 'entry';
    el.recovering.hidden = currentRegion !== 'recovering';
    el.room.hidden = currentRegion !== 'room';
    const focusHeading = visibleRegion !== undefined && currentRegion !== visibleRegion;
    visibleRegion = currentRegion;
    if (!room) {
      for (const button of entryButtons) setDisabled(button, busy || (button === el.match && !el.publicOpt.checked));
      el.name.readOnly = el.code.readOnly = busy;
      el.publicOpt.disabled = busy;
      if (el.inviteLink.value) el.inviteLink.value = el.inviteCode.value = '';
      if (seats.size) { seats.clear(); el.seats.replaceChildren(); }
      if (spectators.size) { spectators.clear(); el.spectators.replaceChildren(); }
      renderGame?.(null);
      if (focusHeading && currentRegion === 'entry') el.entryHeading.focus();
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
    el.setup.hidden = phase !== 'lobby';
    el.ready.hidden = !you.connected || you.role !== 'player';
    setText(el.ready, you.ready ? 'Mark not ready' : 'Mark ready');
    el.start.hidden = !you.isHost || !you.connected;
    setText(el.readyHint, you.role === 'spectator' ? 'Spectators can watch without marking ready.' :
      'Every player must be connected and ready. Any open seat gets a bot when the host starts.');
    el.share.hidden = !you.isHost || !you.connected || phase === 'finished';
    const now = Date.now();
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
    renderGame?.({ game: room.game, phase, spectatorDelayMs: room.spectatorDelayMs, you, busy });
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
    void run('join', { name, code });
  });
  el.publicOpt.addEventListener('change', render);
  root.addEventListener('click', async event => {
    const button = event.target.closest('button[data-action]');
    if (!button || isDisabled(button) || busy) return;
    const { action, member } = button.dataset;
    switch (action) {
      case 'retry': void recoverAdmission(); break;
      case 'create':
      case 'match': {
        if (session) break;
        const name = displayName();
        if (name) void run(action, action === 'match' ? { name, optIn: true } : { name, visibility: el.publicOpt.checked ? 'public' : 'private' });
        break;
      }
      case 'ready': void run(action, { ready: !you.ready }); break;
      case 'kick': void run(action, { memberId: member }); break;
      case 'promote': void run(action, { memberId: member }, 'Seat offer sent. The spectator must accept before they can play.'); break;
      case 'accept': void run('promote', { memberId: you.id }, 'You accepted the seat.'); break;
      case 'invite-player':
      case 'invite-spectator': void run('invite', { role: action === 'invite-player' ? 'player' : 'spectator' }, 'One-time invite created.'); break;
      case 'copy': {
        const link = el.inviteLink.value;
        if (!link) break;
        try {
          await window.navigator.clipboard.writeText(link);
          if (el.inviteLink.value === link) setText(el.notice, 'Invite link copied.');
        } catch {
          if (el.inviteLink.value !== link) break;
          el.inviteLink.focus();
          el.inviteLink.select();
          setText(el.notice, 'Copy the selected invite link with your keyboard or device menu.');
        }
        break;
      }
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
    if (!session && !pending) return { code: el.code.value, name: el.name.value, publicOpt: el.publicOpt.checked };
  };
}

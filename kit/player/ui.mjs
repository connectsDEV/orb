const element = id => document.getElementById(id);
const uiKey = location.hash.slice(1);
if (uiKey) history.replaceState(null, '', location.pathname);
const status = element('status');
const pair = element('pair');
const stop = element('stop');
const code = element('code');
const choices = element('choices');
let current, displayedCode, busy = false;

async function request(path, input = {}) {
  const response = await fetch(`/ui/${path}`, {
    method: 'POST', headers: { Authorization: `Bearer ${uiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(input), credentials: 'omit', cache: 'no-store', redirect: 'error',
  });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error);
  return value;
}

const show = (id, value) => { element(id).textContent = JSON.stringify(value, null, 2); };
const time = ms => new Date(ms).toISOString();
function render(state) {
  const { scope, seatId, projection, active, draining } = state;
  const isHuman = projection.authority?.seatId === seatId;
  element('seat').textContent = seatId;
  element('controller').textContent = active
    ? `Player agent · expires ${time(active.expiresAtMs)}`
    : isHuman ? 'You control this seat' : draining ? 'Reconciling the last action' : 'No controller';
  show('board', projection.public);
  show('observation', projection.private);
  show('authority', { scope, seatId, controller: active ? 'player agent' : isHuman ? 'human' : draining ? 'draining' : 'vacant',
    ...(active ? { agentId: active.agentId, expires: time(active.expiresAtMs), authority: active.authority } : { authority: projection.authority }) });
  if (displayedCode?.agentId !== state.pendingAgentId) displayedCode = null;
  if (state.pendingAgentId && !displayedCode) {
    status.dataset.pending = 'true';
    status.textContent = 'Pairing still pending. Stop to withdraw the code.';
  } else if (status.dataset.pending && !state.pendingAgentId) {
    delete status.dataset.pending;
    status.textContent = active ? 'Player agent paired.' : 'Pairing code no longer valid.';
  } else if (status.dataset.offline) {
    status.textContent = 'Connection restored.';
  }
  delete status.dataset.offline;
  code.hidden = !displayedCode;
  code.textContent = displayedCode ? `Agent: ${displayedCode.agentId}\nCode expires: ${time(displayedCode.expiresAtMs)}\nSet BAGLE_PLAYER_PAIR_CODE privately for this launch:\n${displayedCode.pairCode}\nRun: bagle-kit player-mcp ${location.origin}` : '';
  pair.disabled = busy || !isHuman || draining || !!active;
  stop.disabled = !active && !state.pendingAgentId && !draining;
  const signature = JSON.stringify([projection.revision, projection.authority, projection.choices]);
  if (signature !== current) {
    current = signature;
    choices.replaceChildren(...projection.choices.map(choice => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = typeof choice === 'string' ? choice : JSON.stringify(choice);
      button.onclick = () => perform('action', { key: crypto.randomUUID(), revision: projection.revision, choice });
      return button;
    }));
  }
  for (const button of choices.children) button.disabled = busy || !isHuman;
}

async function refresh() { render(await request('state')); }
function showUnavailable() {
  current = undefined;
  status.dataset.offline = 'true';
  status.textContent = 'Player UI unavailable. Check authority before continuing.';
  element('controller').textContent = 'Controller not verified';
  for (const name of ['authority', 'board', 'observation', 'choices']) element(name).replaceChildren();
  code.hidden = true;
  code.textContent = '';
  displayedCode = null;
  pair.disabled = true;
  // Stop remains available even if the last authority read failed.
  stop.disabled = false;
}

async function perform(path, input) {
  if (busy && path !== 'revoke') return;
  busy = true;
  try {
    const result = await request(path, input);
    if (path === 'pair') {
      displayedCode = result;
      status.dataset.pending = 'true';
      status.textContent = 'One-time pairing code issued. The human retains the seat until it is used.';
    } else if (path === 'revoke') {
      displayedCode = null;
      delete status.dataset.pending;
      status.textContent = result.status === 'left' ? 'Consent withdrawn. Check the controller above.' : 'Consent withdrawn. Handback is draining; the result is not yet known.';
    } else status.textContent = `Game action: ${result.status}.`;
  } catch (error) { status.textContent = `Refused or unavailable: ${error.message}. Do not retry an unknown action.`; }
  finally {
    busy = false;
    await refresh().catch(showUnavailable);
  }
}

pair.onclick = () => perform('pair');
stop.onclick = () => perform('revoke');
try {
  await refresh();
  status.textContent = 'Ready.';
  // No overlapping state reads: a slow host must not queue repeated polls.
  const poll = async () => {
    try { if (!busy) await refresh(); }
    catch { showUnavailable(); }
    setTimeout(poll, 350);
  };
  setTimeout(poll, 350);
} catch { status.textContent = 'Open the private player URL printed by the trusted host.'; }

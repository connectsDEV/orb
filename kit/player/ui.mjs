const element = id => document.getElementById(id);
const uiKey = location.hash.slice(1);
if (uiKey) history.replaceState(null, '', location.pathname);
const status = element('status');
const effect = element('effect');
const connection = element('connection');
let pendingAction = false;
const pair = element('pair');
const stop = element('stop');
const code = element('code');
const choices = element('choices');
let current, displayedCode, busy = false, requestEpoch = 0;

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
  if (!connection.hidden) connection.textContent = 'Connection restored.';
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
  element('pending').hidden = !state.pendingAgentId || !!displayedCode;
  if (status.dataset.pairing && !state.pendingAgentId) {
    delete status.dataset.pairing;
    status.textContent = active ? 'Player agent paired.' : 'Pairing code no longer valid.';
  }
  code.hidden = !displayedCode;
  code.textContent = displayedCode ? `Agent: ${displayedCode.agentId}\nCode expires: ${time(displayedCode.expiresAtMs)}\nSet BAGLE_PLAYER_PAIR_CODE privately for this launch:\n${displayedCode.pairCode}\nRun: bagle-kit player-mcp ${location.origin}` : '';
  pair.disabled = busy || pendingAction || !isHuman || draining || !!active;
  stop.disabled = !active && !state.pendingAgentId && !draining;
  const signature = JSON.stringify([projection.revision, projection.authority, projection.choices]);
  if (signature !== current) {
    current = signature;
    choices.replaceChildren(...projection.choices.map(choice => {
      const button = document.createElement('button');
      button.type = 'button';
      button.textContent = typeof choice === 'string' ? choice : JSON.stringify(choice);
      button.onclick = () => perform('action', { key: crypto.randomUUID(), revision: projection.revision, choice,
        ...projection.authority });
      return button;
    }));
  }
  for (const button of choices.children) button.disabled = busy || pendingAction || !isHuman;
}

async function refresh() {
  const epoch = requestEpoch;
  try {
    const state = await request('state');
    if (epoch === requestEpoch) render(state);
  } catch (error) {
    if (epoch === requestEpoch) throw error;
  }
}
function showUnavailable() {
  current = undefined;
  element('pending').hidden = true;
  connection.textContent = 'Connection unavailable. Check authority before continuing.';
  connection.hidden = false;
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
  if ((busy || pendingAction) && path !== 'revoke') return;
  busy = true;
  if (path === 'action') {
    pendingAction = true;
    pair.disabled = true;
    effect.hidden = false;
    effect.textContent = 'Waiting for action response…';
    for (const button of choices.children) button.disabled = true;
  }
  const epoch = ++requestEpoch;
  try {
    const result = await request(path, input);
    if (path === 'action') {
      effect.textContent = `Game action: ${result.status}.`;
      return;
    }
    if (epoch !== requestEpoch) return;
    if (path === 'pair') {
      displayedCode = result;
      status.dataset.pairing = 'true';
      status.textContent = 'One-time pairing code issued. The human retains the seat until it is used.';
    } else if (path === 'revoke') {
      delete status.dataset.pairing;
      displayedCode = null;
      status.textContent = result.status === 'left' ? 'Consent withdrawn. Check the controller above.' : 'Consent withdrawn. Handback is draining; the result is not yet known.';
    }
  } catch (error) {
    if (path === 'action') effect.textContent = `Refused or unavailable: ${error.message}. Do not retry an unknown action.`;
    else if (epoch === requestEpoch) {
      delete status.dataset.pairing;
      status.textContent = path === 'revoke'
        ? 'Withdrawal not confirmed. Check the controller and use Stop again if needed.'
        : `Refused or unavailable: ${error.message}.`;
    }
  } finally {
    if (path === 'action') pendingAction = false;
    if (epoch === requestEpoch) {
      busy = false;
      await refresh().catch(showUnavailable);
    }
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

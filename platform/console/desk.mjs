const $ = id => document.getElementById(id);
const desk = $('desk'), notice = $('notice'), projects = $('project');
const nav = document.querySelector('nav');
const time = ms => new Date(ms).toLocaleTimeString([], { hour12: false });
const short = value => value.slice(0, 10);
const title = word => word[0].toUpperCase() + word.slice(1);
const versionOf = (state, id) => state.releases.artifacts.find(row => row.id === id)?.version ?? 'None';
let key = sessionStorage.getItem('desk'), state, busy = false, selected, preview, previous;

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
const p = (text, kind) => el('p', text, kind);
function metrics(entries) {
  const list = el('dl', undefined, 'metrics');
  for (const [label, value] of Object.entries(entries)) {
    const cell = el('div');
    cell.append(el('dt', label), el('dd', value ?? '—'));
    list.append(cell);
  }
  return list;
}
function section(id, heading, wide = false) {
  const block = el('section', undefined, wide ? 'card wide' : 'card');
  block.id = id;
  block.tabIndex = -1;
  block.append(el('h2', heading));
  const link = el('a', heading);
  link.href = `#${id}`;
  nav.append(link);
  desk.append(block);
  return block;
}
function actions(...buttons) {
  const row = el('div', undefined, 'actions');
  row.append(...buttons.filter(Boolean));
  return row;
}
function button(label, action, input = {}, style) {
  const node = el('button', label, style);
  node.type = 'button';
  node.dataset.focus = `${action}-${input.eventId ?? ''}-${label}`;
  node.onclick = () => run(action, input);
  return node;
}
function select(values, current) {
  const field = el('select');
  for (const [value, label] of values) field.add(new Option(label, value, false, current === value));
  return field;
}
function form(action, submit, fields) {
  const box = el('form');
  const grid = el('div', undefined, 'fields');
  for (const [name, [caption, initial, min, max]] of Object.entries(fields)) {
    const label = el('label', caption);
    const control = Array.isArray(initial) ? select(initial, action === 'grant' ? previous?.[name] : undefined) : el('input');
    control.name = name;
    control.required = true;
    control.dataset.focus = `${action}-${name}`;
    if (control.tagName === 'INPUT') {
      control.value = initial;
      if (min !== undefined) Object.assign(control, { type: 'number', min, max, step: 1 });
      else Object.assign(control, { pattern: '[a-z][a-z0-9\\-]{0,31}', maxLength: 32, title: 'Start with a lowercase letter. Use letters, digits and hyphens.' });
    }
    label.append(control);
    grid.append(label);
  }
  const send = el('button', submit);
  send.dataset.focus = action;
  box.append(grid, send);
  box.onsubmit = event => {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(box));
    for (const input of box.querySelectorAll('input[type=number]')) values[input.name] = input.valueAsNumber;
    run(action, values);
  };
  return box;
}

function releases() {
  const block = section('builds', 'Builds');
  const { artifacts, active, fallback, staged } = state.releases;
  const creator = state.role === 'creator';
  if (!artifacts.length) block.append(p('No builds yet. Only reviewed, local Beacon revisions are available.'));
  if (creator) {
    if (state.versions.length) block.append(form('build', 'Build reviewed version', { version: ['Version', state.versions.map(v => [v, v])] }));
    else if (!active) block.append(p('Promote the first build before building another revision.', 'note'));
  }
  if (!artifacts.length) return;
  selected ??= active ?? artifacts[0].id;
  const picker = select(artifacts.map(row => [row.id, `${row.version} · ${row.state}`]), selected);
  picker.dataset.focus = 'picker';
  picker.onchange = () => { selected = picker.value; preview = null; render(); };
  const label = el('label', 'Inspect build', 'line');
  label.append(picker);
  const row = artifacts.find(item => item.id === selected);
  block.append(label, el('code', selected), metrics({ Size: `${row.bytes} B`, Fallback: versionOf(state, fallback) }));
  if (!creator) return;
  const data = { artifact: selected };
  if (['built', 'previewed', 'staged', 'active'].includes(row.state)) {
    block.append(p(row.state === 'active' ? 'Open the live local admission. Finish a session before retiring its build.' :
      'Open and play the private preview, refresh, then stage. Repeat with a fresh preview after staging.'));
  }
  block.append(actions(
    ['built', 'previewed', 'staged', 'active'].includes(row.state) && button(row.state === 'active' ? 'Private play link' : 'Private preview', 'preview', data),
    row.state === 'previewed' && !staged && button('Stage', 'stage', data),
    row.stageChecked && row.state === 'staged' && button('Promote build', 'promote', data),
    active === selected && fallback && !staged && button('Roll back build', 'rollback', data, 'stop'),
    row.state === 'draining' && button('Retire build', 'retire', data, 'quiet')));
  if (preview?.artifact === selected) {
    const link = el('a', `Open ${row.version} in a new tab`);
    Object.assign(link, { href: preview.url, target: '_blank', rel: 'noopener noreferrer' });
    const code = el('code', preview.pairing);
    code.tabIndex = 0;
    block.append(p('Enter this one-time pairing code in the preview tab. Do not share it.', 'note'), code, actions(link));
  }
}

function content() {
  const block = section('content', 'Content');
  const { catalog, cosmetics, featured, releases: { active } } = state;
  if (!active) return block.append(p('Promote a build to publish its first content version.'));
  block.append(p('Each version is immutable. Price is a local catalog value in cents, not a charge.'));
  block.append(form('publish', 'Publish version', {
    artifact: ['Active build', [[active, versionOf(state, active)]]], version: ['Content ID', `edition-${catalog.length + 1}`],
    points: ['Points / action', 3, 1, 1000], price: ['Price · USD cents', 125, 0, 1000000], cosmetic: ['Cosmetic', cosmetics.map(id => [id, title(id)])],
  }));
  for (const item of catalog) {
    const { price, cosmetic } = item.configuration;
    block.append(el('h3', `${item.version}${featured === item.version ? ' · Promoted' : ''}`, 'line'),
      p(`${versionOf(state, item.buildId)} · ${item.pointsPerUnit} points · ${cosmetic} · $${(price / 100).toFixed(2)}`));
    if (item.buildId === active && featured !== item.version) block.append(actions(button(`Promote ${item.version}`, 'feature', { version: item.version })));
  }
}

function sponsorship(block, room, input) {
  const { stage, agent, offer } = room;
  if (offer) {
    block.append(p(`One ${offer.activity} decision · ${offer.provider} / ${offer.servedModel}. Simulated ${offer.tariff}: up to ${offer.maximumLiabilityStroops} stroops of ${offer.capStroops} until ${time(offer.expiresAt)}. Stop remains available. Free play resumes after handback.`, 'note'),
      actions(button('Consent to one attempt', 'consent', { ...input, generation: offer.generation, revision: offer.revision })));
  }
  if (room.telemetry === 'stale') block.append(p('Stale telemetry. Do not retry. Stop, then investigate the original decision.', 'warning'));
  if (stage === 'cancelled') block.append(p('Stopped without a room submission. Do not resend. The operator can hand back the seat.', 'note'));
  if (agent) {
    block.append(el('h3', 'Sponsored activity'), p(`${agent.activity} · ${room.telemetry} at ${time(agent.at)} · Synthetic stroops only`),
      metrics({ Attempts: agent.attempts, Quota: agent.cap, Reserved: agent.reserved, Authorized: agent.authorized,
        Measurement: agent.status, Effect: agent.effect, Settlement: agent.phase, Refunded: agent.refunded }));
    if (agent.attempt) block.append(el('code', `Attempt ${agent.attempt} · Submission ${agent.submission ?? 'none observed'}`));
    if (agent.extraAttempts !== undefined) block.append(p(`Recovery: ${agent.extraAttempts} extra attempts · ${agent.recoveryTariff} extra tariff · ${agent.recoveryFees} settlement fees. No live spend.`, 'note'));
  } else if (room.telemetry === 'unavailable' && state.role !== 'player') block.append(p('Agent telemetry unavailable · No allocation.'));
  if (room.closed) return;
  const operator = state.role === 'operator';
  if (operator && stage === 'approved') block.append(p('Controlled interruption: meter one decision and pause before the game applies it.'));
  block.append(actions(
    operator && stage === 'approved' && !state.suspended && button('Run interrupted attempt', 'dispatch', input),
    (operator && stage === 'offered' || state.role !== 'creator' && ['approved', 'interrupted'].includes(stage)) && button('Stop', 'stop', input, 'stop'),
    operator && stage === 'stopped' && button('Investigate original', 'investigate', input),
    operator && stage === 'investigated' && button('Recover without replay', 'recover', input),
    operator && ['recovered', 'cancelled'].includes(stage) && !room.finished && button('Hand back to player', 'handback', input)));
}

function events() {
  const block = section('events', 'Events & rooms', true);
  const creator = state.role === 'creator', operator = state.role === 'operator';
  if (!state.events.length) block.append(p('No events scheduled. A promoted content version supplies the rules for the next season.'));
  const current = state.events.some(event => !['stopped', 'completed'].includes(event.status));
  if (creator && !current && !state.suspended && state.featured) {
    const index = state.events.length + 1;
    block.append(p(`Schedule a season and its event together. ${state.featured} will stay pinned. The local clock advances on turns and completion.`),
      form('schedule', 'Schedule event', { seasonId: ['Season ID', `season-${index}`], eventId: ['Event ID', `event-${index}`], duration: ['Seconds', 90, 60, 300] }));
  }
  for (const event of state.events.toReversed()) {
    const { eventId, room, status, content, stats } = event;
    const input = { eventId };
    const line = el('article', undefined, 'line');
    line.append(el('h3', `${eventId} · ${title(status)}`), p(`${event.seasonId} · ${event.opensAtUtc} → ${event.closesAtUtc}`, 'hint'),
      metrics({ 'Pinned content': content.version, 'Build ID': short(content.buildId), Cosmetic: content.configuration.cosmetic,
        Price: `$${(content.configuration.price / 100).toFixed(2)}`, Points: stats?.score ?? 'Unavailable', Confirmed: stats?.confirmedActions ?? 'Unavailable' }));
    if (room) {
      line.append(el('code', `Room ${room.roomId}`), metrics({ Seat: room.seatId, Controller: room.controller, Generation: room.generation,
        Turn: room.turn, State: room.closed ? 'Closed' : room.stage }));
      if (state.role === 'player' && !room.closed && !state.suspended) {
        line.append(p(`Beacon · Cell ${room.position} of 8. Push toward cell ${room.goal} or hold in place.`), actions(
          !room.joined && button('Join room', 'join', input),
          ...['push', 'hold'].map(choice => !room.finished && room.controller === 'Player' && button(title(choice), 'play', { ...input, choice, turn: room.turn })),
          !room.finished && room.joined && room.stage === 'local' && button('Delegate seat to local agent', 'delegate', input, 'quiet')));
      }
      sponsorship(line, room, input);
    }
    const safeToClose = !room || ['local', 'returned', 'free', 'recovered'].includes(room.stage);
    line.append(actions(
      creator && status === 'scheduled' && !state.suspended && button('Activate event', 'activate', input),
      creator && ['scheduled', 'open'].includes(status) && safeToClose && button('Stop event permanently', 'cancel', input, 'stop'),
      operator && status === 'open' && !room && !state.suspended && button('Open room', 'open', input),
      operator && status === 'open' && safeToClose && button('Advance to close & complete', 'complete', input, 'quiet')));
    block.append(line);
  }
}

function inventory() {
  if (state.role === 'operator') return;
  const player = state.role === 'player';
  const block = section('inventory', player ? 'My save' : 'Inventory & saves', player);
  if (player) {
    if (!state.save) {
      if (state.hasPlayer) return block.append(p('Your guest session expired.'), actions(button('Recover my guest save', 'return')));
      return block.append(p('Join a room to start your guest save.'));
    }
    const { inventory, revision, progress } = state.save;
    block.append(metrics({ Revision: revision, Score: progress.score ?? 0, ...inventory }),
      p('Return as the same guest, replacing the previous player session.'), actions(button('Recover my guest save', 'return', {}, 'quiet')));
    return;
  }
  if (!state.hasPlayer) return block.append(p('No players yet. A player must join before receiving inventory.'));
  block.append(p('Grant this project’s guest an item outside checkout. Reuse the same ID for an exact retry.'),
    form('grant', 'Grant inventory', { grantId: ['Grant ID', previous?.grantId ?? 'welcome'],
      itemId: ['Item', state.cosmetics.map(id => [id, title(id)])],
      quantity: ['Quantity', previous?.quantity ?? 1, 1, 99] }));
  for (const row of state.saves.toReversed()) block.append(p(`${time(row.at)} · r${row.revision} · ${row.source} · ${row.score} points`, 'line'));
}

function revenue() {
  const block = section('revenue', 'Season receipts', true);
  const sales = state.sales;
  block.append(p('Controlled checkout · simulated XLM stroops. Separate fixture buyer, not guest inventory or live revenue.', 'hint'));
  if (!sales) {
    block.append(p('No receipts. A creator can run two individually approved cosmetic orders for one scheduled season.'));
    if (state.role === 'creator' && !state.suspended) {
      for (const event of state.events) block.append(button(`Run two orders · ${event.seasonId}`, 'purchases', { eventId: event.eventId }));
    }
    return;
  }
  block.append(el('h3', `${sales.projectId} / ${sales.seasonId} · ${sales.itemId}`),
    metrics({ 'Gross · checkout': sales.revenueStroops, 'Archive fees': sales.feesStroops, 'Charges': sales.chargeCount,
      'Inventory grants': sales.grantCount, 'After retries': sales.inventory.afterRetries,
      ...Object.fromEntries(sales.split.map(row => [`${title(row.role)} split`, row.stroops])) }));
  for (const { orderId, receiptId, grant, verification } of sales.orders) {
    block.append(p(`Order ${orderId} · ${verification.initial} → ${verification.recovered} · ${verification.source}`, 'line'),
      el('code', `Receipt ${receiptId}`), p(`Inventory +${grant.quantity} · revision ${grant.revision} · duplicate retry refused`));
  }
  block.append(p(`Separate original proof · ${sales.proof.source} · ${sales.proof.status}. No purchase binding, ledger verification or payout.`, 'note'));
}

function costDetails(attempt) {
  const { costs, effect, increments } = attempt;
  const detail = el('details', undefined, 'line');
  detail.append(el('summary', `${attempt.decisionId} · ${effect.status}${effect.late ? ' (late)' : ''} · ${attempt.providerId} / ${attempt.servedModel}`),
    p(`Seat ${attempt.seatId} · generation ${attempt.generation} · ${attempt.requestGroupId} / ${attempt.requestGenerationId}`),
    el('code', `Attempt ${attempt.attemptId}`), el('code', `Submission ${effect.submissionId ?? 'none'}`),
    metrics({ 'Reserved · stroops': costs.reservationStroops, 'Catalog USD': costs.catalogEstimateUsd ?? 'Incomplete',
      'Reported USD': costs.providerReportedUsd ?? 'Incomplete', 'Invoice USD': 'Unknown', 'Recovered USD': 'Unknown', 'Unrecovered USD': 'Unknown' }));
  for (const step of increments) detail.append(p(`${step.sequence}. ${step.chunkId} · ${step.phase} · ${step.incrementStroops ?? '—'} measured · ${step.cumulativeStroops ?? '—'} cumulative stroops`),
    el('code', step.stepId));
  const lines = [...costs.catalog, ...costs.reported, ...costs.gateway, costs.providerActual, costs.other,
    ...costs.tariffs.flatMap(row => row.lines), ...costs.otherCosts];
  for (const line of lines) {
    const value = line.amount ?? line.lineCost ?? 'Unknown';
    detail.append(p(`${line.meter ?? line.kind} · ${line.quantity ?? '—'} ${line.unit} × ${line.rate ?? '—'} → ${value} ${line.currency} · ${line.payer} · ${line.provenance}`, 'line'));
  }
  return detail;
}

function incident() {
  if (state.role === 'creator') {
    const block = section('costs', 'Service exercise', true);
    block.append(p('Use separate sponsor, player and operator tabs. The creator cannot approve costs or dispatch.'));
    if (!state.hasIncident && !state.suspended) block.append(button('Prepare service room', 'incident'));
    return;
  }
  if (!state.incident && state.role !== 'sponsor') return;
  const block = section('costs', 'Service budget', true);
  if (!state.incident) return block.append(p('No service room. Ask the creator to prepare one, then refresh.'));
  const { terms, phase, report } = state.incident;
  const offer = terms[0];
  const operator = state.role === 'operator';
  block.append(p('Simulated stroops · separate controlled room. No live invoice, payment or conversion.', 'hint'),
    el('code', `${offer.projectId} / room ${offer.roomId}`),
    p(`${offer.providerId} / ${offer.servedModel} · ${offer.activity} · route ${offer.route} · ${offer.tariff}`),
    metrics({ 'Room cap': offer.capStroops, 'Seat': offer.seatId, 'Status': phase,
      ...Object.fromEntries(terms.map(o => [`${o.decisionId} maximum`, o.maximumLiabilityStroops])) }),
    p(`Sponsor: ${terms.every(o => o.consent.sponsor) ? 'approved' : 'waiting'} · Player: ${terms.every(o => o.consent.player) ? 'approved' : 'waiting'}`));
  if (phase === 'interrupted') block.append(p('Stale delivery. Measurement is not an accepted action. Stop before recovery; do not resend.', 'warning'));
  const ready = phase === 'offered' && !state.suspended;
  block.append(actions(
    ready && !operator && !terms.every(o => o.consent[state.role]) && button(state.role === 'sponsor' ? 'Fund and consent' : 'Consent to both decisions', 'approve'),
    ready && operator && terms.every(o => o.funded && o.consent.player && o.consent.sponsor) && button('Run metered incident', 'measure'),
    ['offered', 'interrupted'].includes(phase) && button('Stop service', 'revoke', {}, 'stop'),
    operator && phase === 'stopped' && button('Recover service without resend', 'resolve')));
  if (!report) return;
  const { charges, attempts } = report;
  const accepted = attempts.filter(row => row.effect.status === 'accepted').length;
  block.append(el('h3', 'Allocation journal · simulated stroops'),
    metrics({ Funded: charges.fundedStroops, Held: charges.heldStroops, Measured: charges.measuredStroops,
      Authorized: charges.authorizedStroops, Signed: charges.signedStroops ?? 'Not signed',
      Settled: charges.paidStroops ?? 'Pending', Returned: charges.returnedStroops ?? 'Pending',
      Fees: charges.feeStroops ?? 'Unknown', Unrecovered: charges.unrecoveredStroops ?? 'Unknown',
      'Confirmed effects': accepted, 'Settled / accepted': accepted && charges.paidStroops !== null ? `${charges.paidStroops} / ${accepted}` : 'Unavailable' }),
    p('Expand a decision for source lines. Catalog and gateway figures are estimates, not additional charges. Missing amounts are not zero.'),
    ...attempts.map(costDetails));
}

function render() {
  const focus = document.activeElement.dataset.focus;
  const sectionId = document.activeElement.closest('section')?.id;
  $('access').hidden = true;
  $('tools').hidden = false;
  projects.replaceChildren(...state.projects.map(id => new Option(title(id), id, false, id === state.project)));
  $('role').textContent = title(state.role);
  desk.replaceChildren();
  nav.replaceChildren();
  const hero = el('div', undefined, 'hero');
  hero.append(el('div', `Beacon / ${state.project}`, 'eyebrow'), el('h1', state.role === 'player' ? 'Player lounge' : 'Project overview'));
  if (state.releases) hero.append(metrics({ 'Live build': versionOf(state, state.releases.active), 'Active users': state.activeUsers,
    'Open events': state.events.filter(event => event.status === 'open').length, Admissions: state.suspended ? 'Suspended' : 'Enabled' }));
  if (state.suspended) hero.append(p('Suspended: new matches, play and dispatch are paused. Stop and recovery remain available.'));
  if (state.role === 'creator') hero.append(actions(state.suspended ? button('Resume project', 'resume', {}, 'quiet') : button('Suspend project', 'suspend', {}, 'quiet')));
  desk.append(hero);
  if (state.releases) releases();
  if (state.role === 'creator') content();
  if (state.role !== 'sponsor') {
    events();
    inventory();
  }
  if (state.releases) revenue();
  incident();
  if (state.audit) {
    const log = section('audit', 'Intervention log', state.role === 'operator');
    if (!state.audit.length) log.append(p('No interventions yet.'));
    for (const row of state.audit) {
      const line = el('div', undefined, 'log');
      line.append(el('time', time(row.at)), el('strong', `${title(row.role)} · ${row.action}`),
        el('span', `${row.target.length === 64 ? short(row.target) : row.target} · ${row.outcome} · ${row.elapsedMs} ms`));
      log.append(line);
    }
  }
  age();
  if (focus) ([...desk.querySelectorAll('[data-focus]')].find(item => item.dataset.focus === focus) ?? $(sectionId) ?? $('refresh')).focus({ preventScroll: true });
}

function age() {
  if (!state) return;
  const stale = Date.now() - state.sampledAt > 30_000;
  $('age').textContent = `${stale ? 'Stale' : 'Snapshot'} · ${time(state.sampledAt)} · Studio ends ${time(state.restartAt)}`;
  $('age').className = stale ? 'error' : '';
}
setInterval(age, 5000);
const messages = {
  restart_required: 'Studio expired. Export evidence in the terminal, quit and restart the local host.',
  telemetry_unavailable: 'Snapshot unavailable. Refresh to inspect the result. Do not repeat the action.',
  forbidden: 'Access not approved for this tab, role or project.', expired: 'Access expired. Request a new code.',
  malformed: 'Check the highlighted fields and use lowercase IDs.', conflict: 'That ID or window is already in use. Check the current record.',
  invalid_transition: 'Check the build state and complete a fresh preview before continuing.',
  unavailable: 'Not available in the current state. Refresh and check prerequisites.',
  pending_effect: 'Resolve the interrupted attempt before continuing.', draining: 'An event or admission is still using this build.',
  closed: 'This event or project is closed to that action.', stale: 'That decision has changed. Refresh before continuing.',
};
async function post(path, body) {
  const response = await fetch(path, { method: 'POST', credentials: 'omit', redirect: 'error',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body: JSON.stringify(body) });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error);
  return data;
}
function announce(text, error = false) {
  notice.className = error ? 'error' : '';
  notice.textContent = text;
}
async function run(action = 'state', input = {}) {
  if (busy) return;
  busy = true;
  projects.disabled = true;
  desk.setAttribute('aria-busy', 'true');
  announce('Working…');
  try {
    const { state: next, result, warning, restartAt } = await post('/api', { project: projects.value || undefined, action, ...input });
    if (warning) {
      desk.inert = true;
      announce(`${title(action)} · ${result?.status ?? 'Done'}. ${messages[warning]}`, true);
      return;
    }
    desk.inert = false;
    next.restartAt = restartAt;
    if (state?.project !== next.project) { selected = null; preview = null; previous = null; }
    if (action === 'build') selected = result.artifact;
    if (action === 'grant') previous = input;
    if (action === 'preview') preview = result;
    else if (action !== 'state') preview = null;
    state = next;
    render();
    if (action === 'dispatch' && result) {
      announce(`Attempt ${result.status}. No submission. Hand back the seat without retrying.`, true);
      return;
    }
    announce(result?.status === 'duplicate' ? 'Already granted. Inventory unchanged.' :
      action === 'state' ? 'Snapshot refreshed.' : `${title(action)} · Done`);
  } catch (error) {
    if (state) projects.value = state.project;
    if (error.message === 'restart_required') desk.inert = true;
    if (error.message === 'forbidden' && state && action === 'state') {
      desk.replaceChildren(); projects.replaceChildren(); state = null; preview = null; selected = null; previous = null;
      $('tools').hidden = true; $('access').hidden = false;
    }
    announce(action === 'join' && error.message === 'expired' ? 'Recover your guest save before joining this season.' :
      messages[error.message] ?? 'Telemetry unavailable. Refresh and investigate before retrying.', true);
  } finally { busy = false; projects.disabled = false; desk.removeAttribute('aria-busy'); }
}
async function request() {
  $('enter').disabled = true;
  $('challenge').textContent = 'Requesting code…';
  key = [...crypto.getRandomValues(new Uint8Array(32))].map(value => value.toString(16).padStart(2, '0')).join('');
  sessionStorage.setItem('desk', key);
  try {
    $('challenge').textContent = (await post('/request', {})).code;
    $('enter').disabled = false;
    announce('Waiting for terminal approval.');
  } catch (error) { announce(messages[error.message] ?? 'Could not request a code. Check the local host.', true); }
}
$('reset').onclick = request;
$('enter').onclick = $('refresh').onclick = projects.onchange = () => run();
if (key) { $('enter').disabled = false; $('challenge').textContent = 'Existing tab · Request a new code if expired.'; await run(); }
else await request();

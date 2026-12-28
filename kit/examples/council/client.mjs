import { createRoom, joinSeat } from '/bagle/client.mjs';
import { createGame, gameId, guestSeat, rules } from './game.mjs';

const ui = id => document.getElementById(id);
const show = (id, visible = true) => { ui(id).hidden = !visible; };
const text = (id, value) => { ui(id).textContent = value; };
const message = (id, value = '') => { text(id, value); show(id, Boolean(value)); };
const disable = (id, disabled = true) => { ui(id).disabled = disabled; };
const on = (id, event, callback) => { ui(id).addEventListener(event, callback); };
const choiceLabel = choice => choice === 'skip' ? 'Skip' : `Seat ${choice.slice(5)}`;
const guestTtl = 20_000;
const meetingId = '1';
let room;
let game;
let guest;
let mode;
let lease;
let castHandler;
let revokeRequest;
let activeView = '';
let attemptedView;
let guestSending = false;
 let downloadUrl;

function page(context, title, description, panel, focus = true) {
  text('context', context);
  text('title', title);
  text('description', description);
  for (const id of ['setup', 'controllers', 'invite', 'ballot', 'continue', 'replay']) show(id, id === panel);
  show('observations', false);
  message('error');
  if (focus) ui('title').focus();
}

function ballot(choices, handler, buttonLabel) {
  ui('choices').replaceChildren(...choices.map(choice => {
    const label = document.createElement('label');
    label.className = 'choice';
    const input = document.createElement('input');
    input.type = 'radio';
    input.name = 'choice';
    input.value = choice;
    label.append(input, choiceLabel(choice));
    return label;
  }));
  castHandler = handler;
  text('cast', buttonLabel);
  disable('cast');
  show('ballot');
}

on('ballot', 'change', () => disable('cast', guestSending));
on('ballot', 'submit', event => {
  event.preventDefault();
  const choice = new FormData(event.currentTarget).get('choice');
  if (!choice || ui('cast').disabled) return;
  disable('cast');
  void castHandler(choice);
});

function setup(focus) {
   if (downloadUrl) URL.revokeObjectURL(downloadUrl);
   show('download', false);
  show('evidence', false);
  show('seal-details', false);
  show('proof-details', false);
  message('notice');
  page('Host · Tonight’s meeting', 'Call the council', 'You have the final ballot as Seat 4. Give the first seat to a guest or let its local policy vote.', 'setup', focus);
}

on('setup', 'submit', async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button');
  if (button.disabled) return;
  button.disabled = true;
  mode = new FormData(event.currentTarget).get('mode');
  try {
    room = await createRoom({ gameId, rules, mode });
    game = createGame({ meetingId });
    page('Host · Stage 01', 'Who controls Seat 1?', 'The other five local policies will vote. Only Seat 1 can be replaced by a guest.', 'controllers');
  } catch {
    message('error', mode === 'local' ? 'Could not open a proof room. Try Free play or check the local prover.' : 'Could not open a room. Check that the Bagle launcher is running and try again.');
  } finally {
    button.disabled = false;
  }
});

on('offer', 'click', async () => {
  disable('offer');
  disable('policy');
  try {
    lease = await room.offer({ seat: guestSeat, controller: 'guest' });
    page('Host · Stage 01', 'Share the guest link', 'Open the ballot when your guest is ready. They will have 20 seconds. If they time out, disconnect, or the seat is returned, the local policy votes.', 'invite');
    ui('invite-url').value = lease.invite;
    disable('copy', false);
    disable('begin', false);
    disable('return', false);
  } catch {
    message('error', 'Could not create a guest link. Use the local policy or try again.');
  } finally {
    disable('offer', false);
    disable('policy', false);
  }
});

on('copy', 'click', async () => {
  try {
    await navigator.clipboard.writeText(ui('invite-url').value);
    message('notice', 'Guest link copied.');
  } catch {
    ui('invite-url').select();
    message('notice', 'The link is selected. Use your browser’s Copy command.');
  }
});

on('policy', 'click', () => {
  game.usePolicy();
  void lockSix('Seat 1 voted using its local policy.');
});

on('return', 'click', async () => {
  if (revokeRequest) return;
  const waiting = ui('begin').disabled;
  disable('begin');
  disable('return');
  revokeRequest = room.revoke(lease).then(() => true, () => false);
  const revoked = await revokeRequest;
  if (waiting) {
    if (!revoked && !ui('invite').hidden) message('notice', 'Seat 1 could not be returned while the ballot is being checked. Waiting for the decision.');
    return;
  }
  revokeRequest = undefined;
  if (!revoked) {
    message('error', 'Could not return Seat 1. Check the connection and try again.');
    disable('begin', false);
    disable('return', false);
    return;
  }
  game.usePolicy();
  await lockSix('Seat 1 was returned to its local policy.');
});

on('begin', 'click', async () => {
  disable('begin');
  disable('copy');
  const { revision, choices, observations } = game.readSeat(guestSeat);
  text('title', 'Waiting for Seat 1');
  text('description', 'The guest has 20 seconds to cast one ballot. If no ballot arrives, the local policy votes.');
  message('notice');
  let proposal;
  try {
    proposal = await room.decide({ lease, meetingId, revision, choices, observations, ttlMs: guestTtl });
  } catch {
    page('Host · Stage 01', 'Decision not confirmed', 'The room could not confirm delivery. No vote was applied by this council; start a new meeting to try again.', 'replay');
    return;
  }
  if (!proposal) {
    const revoked = await revokeRequest;
    game.usePolicy();
    await lockSix(revoked ? 'Seat 1 was returned to its local policy.' : 'No guest ballot arrived in time. Seat 1 used its local policy.');
    return;
  }
  disable('return');
  const accepted = game.tryApply(proposal);
  let recorded;
  try {
    await room.acknowledge(proposal.submissionId, accepted);
    recorded = true;
  } catch {
    recorded = false;
  }
  if (!accepted && !recorded) {
    page('Host · Stage 01', 'Decision not confirmed', 'The game rejected the guest ballot, but the room did not confirm the rejection. Start a new meeting to try again.', 'replay');
    return;
  }
  if (!accepted) game.usePolicy();
  const controller = accepted
    ? (recorded ? 'Guest ballot counted.' : 'Guest ballot counted by the game. The room did not confirm its acknowledgment.')
    : 'The guest ballot was no longer legal. Seat 1 used its local policy.';
  await lockSix(controller, recorded);
});

async function lockSix(controller, recorded = true) {
  page('Host · Stage 02', 'Six ballots locked', 'The final ballot cannot change any of the first six choices.', undefined);
  message('notice', controller);
  if (mode === 'free') {
    openFinal();
    return;
  }
  show('evidence');
  text('proof-status', 'Creating six commitments with the local prover…');
  if (!recorded) {
    cannotSeal('The game will not replace the counted guest ballot.');
    return;
  }
  let seal;
  try {
    seal = await room.seal({ meetingId, points: game.lockedPoints() });
  } catch {
    cannotSeal('The local prover could not commit the six ballots.');
    return;
  }
  text('proof-status', 'Six commitments created locally. This meeting is not anchored on Stellar.');
  text('seal-reference', `Context: ${seal.context}\nSeat 1: ${seal.commitments[0]}`);
  show('seal-details');
  openFinal();
}

function cannotSeal(reason) {
  page('Host · Stage 02', 'Not certified', `${reason} You can still cast the final ballot without a proof.`, 'continue');
  show('evidence', false);
}

on('abandon', 'click', () => {
   void room.abandon({ meetingId }).catch(() => message('notice', 'The room did not confirm cleanup. Any remaining witness expires automatically.'));
  mode = 'free';
  show('evidence');
  text('proof-status', 'Not certified.');
  openFinal();
});

function openFinal() {
  game.openFinalVote();
  const { choices } = game.readSeat(4);
  page('Host · Stage 03', 'Cast the final ballot', 'You are Seat 4. The other six choices are fixed. Choose another seat to appoint, or Skip.', 'ballot');
  ballot(choices, castFinal, 'Lock final ballot');
}

async function castFinal(choice) {
  if (!game.lockBallot(choice)) return;
  const { finalChoice, outcome } = game.result();
  const title = outcome ? `Seat ${outcome} is appointed` : 'No seat is appointed';
  page('Host · Verdict', title, outcome ? 'This seat received more votes than every other option.' : 'A tie or a leading Skip left the position vacant.', 'replay');
  if (mode !== 'local') return;
  disable('again');
  text('proof-status', 'Proving the verdict against the six locked commitments…');
  try {
    const proof = await room.prove({ meetingId, finalChoice, outcome });
    text('proof-status', 'Local proof ready. No payment or ledger record was created.');
     const record = { format: 'bagle/verdict/v1', networkPassphrase: 'local', contractId: 'local',
       gameId, roomId: room.roomId, meetingId, rules, proof: proof.proof, publicSignals: proof.publicSignals };
     const data = JSON.stringify(record, null, 2) + '\n';
     text('proof-data', data);
     downloadUrl = URL.createObjectURL(new Blob([data], { type: 'application/json' }));
     ui('download').href = downloadUrl;
     show('download');
    show('proof-details');
  } catch {
    text('proof-status', 'Not certified. The result stands, but the local prover could not produce a proof.');
  } finally {
    disable('again', false);
  }
}

on('again', 'click', async () => {
  disable('again');
  try {
    await room.close();
  } catch (error) {
    if (error.status !== 404 && error.status !== 409) {
      message('error', 'Could not confirm that the previous room closed. Check the connection and try again.');
      return;
    }
  } finally {
    disable('again', false);
  }
  room = game = lease = revokeRequest = undefined;
  ui('invite-url').value = '';
  text('proof-data', '');
  text('seal-reference', '');
  setup(true);
});

function guestView(view) {
  message('notice');
  if (view.status === 'accepted' || view.status === 'rejected') {
    const accepted = view.status === 'accepted';
    if (activeView !== view.status) {
      const description = accepted ? 'The game counted your ballot. You do not control the final vote.'
        : view.reason === 'timeout' ? 'The decision window closed. The local policy now controls Seat 1.'
          : 'The game did not count your ballot. You can close this tab.';
      page('Guest · Seat 1', accepted ? 'Guest ballot counted' : 'Ballot not accepted', description, undefined);
      activeView = view.status;
    }
    if (accepted && view.commitment) {
      text('proof-status', 'This commitment is associated with your accepted submission.');
      text('seal-reference', `Submission: ${view.submissionId}\nContext: ${view.context}\nSeat 1: ${view.commitment}`);
      show('evidence');
      show('seal-details');
    }
    return;
  }
  if (guestSending) return;
  const voting = view.status !== 'pending' && Array.isArray(view.choices) && view.deadline > Date.now();
   const ballotKey = voting ? `${view.generation}:${view.turn}` : null;
  const key = view.status === 'pending' || (voting && ballotKey === attemptedView) ? 'pending' : ballotKey ?? 'idle';
  if (key === activeView) return;
  activeView = key;
  if (key === 'pending' || key === 'idle') {
    const pending = key === 'pending';
    page('Guest · Seat 1', pending ? 'Ballot sent' : 'Waiting for the ballot', pending ? 'The game is checking your ballot. Do not send it again.' : 'The host controls when the 20-second ballot opens. An expired ballot is returned to the local policy.', undefined);
    return;
  }
  page('Guest · Seat 1', 'Cast your one ballot', 'Choose another seat to appoint, or Skip. You have until the host’s decision window closes.', 'ballot');
  ui('observations').replaceChildren(...view.observations.map(observation => {
    const li = document.createElement('li');
    li.textContent = observation;
    return li;
  }));
  show('observations');
  ballot(view.choices, async choice => {
    guestSending = true;
    attemptedView = ballotKey;
    activeView = 'pending';
    page('Guest · Seat 1', 'Sending ballot…', 'The game must check this choice before it counts.', undefined);
    try {
      await guest.propose(view, choice);
      page('Guest · Seat 1', 'Ballot sent', 'Waiting for the game to count your ballot. Do not send it again.', undefined);
    } catch {
      // Never resend a choice after an ambiguous or stale submission. Wait for the view to reconcile.
      page('Guest · Seat 1', 'Checking ballot status', 'The room did not confirm delivery. Wait for status to update.', undefined);
    } finally {
      guestSending = false;
    }
  }, 'Send guest ballot');
}

 function disconnected() {
   if (activeView === 'accepted') message('notice', 'The host has closed this meeting.');
   else page('Guest · Seat 1', 'This link is no longer active', 'The meeting ended or the seat was returned to its local policy. Ask the host for a new link.', undefined);
 }
async function pollGuest() {
  try {
    const view = await guest.view();
     if (view.status === 'rejected' && view.reason === 'disconnected') return disconnected();
     if (!guestSending) {
      guestView(view);
      if (view.status === 'rejected' || (view.status === 'accepted' && view.commitment)) return;
    }
  } catch (error) {
     if ([401, 403, 404, 409].includes(error.status)) return disconnected();
     message('notice', 'Connection interrupted. Checking the room again…');
  }
  setTimeout(pollGuest, 500);
}

async function boot() {
  const invite = location.hash;
  try {
    guest = await joinSeat({ invite });
  } catch {
    if (invite) {
      page('Guest · Seat 1', 'Could not join the meeting', 'This guest link could not be claimed. Ask the host for a new one.', undefined, false);
      return;
    }
  }
  if (guest) {
    text('intro', 'You’re taking the place of the local policy at Seat 1 for one ballot.');
    show('stages', false);
    page('Guest · Seat 1', 'Waiting for the ballot', 'The host controls when the ballot opens.', undefined, false);
    activeView = 'idle';
    void pollGuest();
    return;
  }
  setup(false);
  try {
    const response = await fetch('/bagle/v1/capabilities');
    if (!response.ok) throw new Error('Capabilities unavailable');
    const { local } = await response.json();
    disable('local-mode', local !== true);
    text('local-note', local === true ? 'Generate a private tally proof on this computer.' : 'Requires the local prover and its matching parameters.');
  } catch {
    text('local-note', 'Could not check for the local prover. Free play is still available.');
  }
}

 // Pasting a rematch invite into an existing guest tab only changes the fragment.
 addEventListener('hashchange', () => {
   if (!room && location.hash.startsWith('#bagle=')) location.reload();
 });
void boot();

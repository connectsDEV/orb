import { sdkSocketPeer } from './peer.mjs';
import { admissionRequest, seatControls } from './participant.mjs';

const id = name => document.getElementById(name);
const game = { gameId: 'beacon', definitionVersion: '2.1' };
const lane = Array.from({ length: 9 }, (_, i) => {
  const cell = document.createElement('li');
  cell.textContent = i;
  document.querySelector('ol').append(cell);
  return cell;
});
let session, membership;
const focused = () => !document.hidden && document.hasFocus();

function suspend(reason) {
  const old = session;
  session = undefined;
  if (old?.client.memberId) {
    membership = { memberId: old.client.memberId, after: old.client.cursor, authority: old.view?.authority };
  }
  old?.socket?.close();
  id('invite').value = '';
  id('session').hidden = true;
  id('entry').hidden = false;
  id('connect').disabled = false;
  id('status').textContent = reason;
  for (const field of ['intent', 'seat', 'turn', 'position', 'receipt']) id(field).textContent = '';
  for (const cell of lane) cell.removeAttribute('aria-current');
}
function checkFocus() {
  if (!focused()) suspend('Suspended. Use a fresh invitation to reconnect. No choice will be resent.');
}
window.addEventListener('blur', () => suspend('Suspended. Use a fresh invitation to reconnect. No choice will be resent.'));
document.addEventListener('visibilitychange', checkFocus);
window.addEventListener('pagehide', () => suspend('Disconnected.'));

function render(peer, snapshot) {
  const view = snapshot.result;
  const { authority, public: board } = view;
  const previous = peer.view ? peer.view.authority : membership?.authority;
  const controls = seatControls(snapshot, peer.offer, previous);
  if (!controls.keepReceipt) id('receipt').textContent = '';
  peer.view = view;
  id('entry').hidden = true;
  id('session').hidden = false;
  id('seat').textContent = authority ? `Your seat: ${authority.seatId} #${authority.generation}` : 'Spectating';
  id('turn').textContent = `Turn ${board.turn} of 15 · L: ${board.L} · R: ${board.R}`;
  for (const [index, cell] of lane.entries()) {
    if (index === board.position) cell.setAttribute('aria-current', 'true');
    else cell.removeAttribute('aria-current');
  }
  id('position').textContent = `Cell ${board.position}${board.winner ? ` · Winner: ${board.winner}` : ''}`;
  const intent = view.private?.intent;
  id('intent').textContent = intent ? `Your intent: ${intent.choice} (${intent.status})` : '';
  if (!controls.claim) peer.offer = undefined;
  id('claim').hidden = !controls.claim;
  id('push').disabled = !controls.push;
  id('hold').disabled = !controls.hold;
  id('revoke').disabled = !controls.revoke;
  id('status').textContent = 'Connected';
}

async function perform(peer, work) {
  if (session !== peer || peer.busy || !focused()) return;
  peer.busy = true;
  id('session').inert = true;
  try {
    await work();
    if (session !== peer) return;
    await peer.client.poll();
    if (session !== peer) return;
    const snapshot = await peer.client.request('snapshot', {});
    if (session === peer && focused()) render(peer, snapshot);
  } catch {
    if (session === peer) suspend('Connection or request refused. Check the room before reconnecting. No choice will be resent.');
  } finally {
    peer.busy = false;
    if (session === peer) id('session').inert = false;
  }
}

id('connect').onclick = () => {
  if (session || !focused()) return;
  let invite;
  try { invite = JSON.parse(id('invite').value); }
  catch { suspend('Check the operator invitation.'); return; }
  id('invite').value = '';
  const request = admissionRequest(invite, membership);
  if (!request) {
    suspend('An invitation for this membership is required.');
    return;
  }
  id('connect').disabled = true;
  const peer = {};
  session = peer;
  const socketUrl = `wss://${location.host}/browser/room`;
  peer.client = sdkSocketPeer({ url: location.origin, token: invite.handle, onEvent({ result: { name, value } }) {
    if (session !== peer) return;
    if (name === 'offer') peer.offer = value;
    if (name === 'outcome') id('receipt').textContent = `Your action: ${value.status}`;
  } }, () => ({
    socketUrl, handle: invite.handle,
    Socket: class extends WebSocket {
      constructor(url) {
        super(url);
        peer.socket = this;
        this.addEventListener('close', () => {
          if (session === peer) suspend('Connection closed. No choice will be resent.');
        });
      }
    },
    release() { invite = null; },
  }));
  void perform(peer, async () => {
    const reply = await peer.client.request(request.op, { ...game, ...request.data }, invite.scope);
    if (session !== peer) return;
    peer.offer = reply.result.offers.at(-1);
    await peer.client.request('observe', {});
  });
};

for (const button of ['claim', 'push', 'hold', 'revoke', 'refresh']) {
  id(button).onclick = () => {
    const peer = session;
    if (!peer?.view) return;
    void perform(peer, async () => {
      if (button === 'refresh') return;
      if (button === 'claim') {
        await peer.client.request('claim', { offerId: peer.offer.offerId });
        peer.offer = null;
      } else if (button === 'revoke') {
        await peer.client.request('revoke', peer.view.authority);
      } else {
        const { result } = await peer.client.request('action', {
          ...peer.view.authority, revision: peer.view.revision, key: crypto.randomUUID(), choice: button,
        });
        if (session === peer) id('receipt').textContent = `Your action: ${result.status}`;
      }
    });
  };
}
id('disconnect').onclick = () => suspend('Disconnected. Use a fresh invitation to resume.');

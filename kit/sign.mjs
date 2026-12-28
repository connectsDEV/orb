import { checkout } from '/bagle/client.mjs';

const ui = id => document.getElementById(id);
const message = text => { ui('message').textContent = text; };
const show = (id, visible) => { ui(id).hidden = !visible; };
const displayTime = seconds => new Date(seconds * 1000).toISOString();
const xlm = units => `${BigInt(units) / 10000000n}.${String(BigInt(units) % 10000000n).padStart(7, '0')} test XLM`;
let offer, order, token, wallet;
let busy = false;

function describe(id, rows) {
  ui(id).replaceChildren();
  for (const [label, value] of rows) {
    const dt = document.createElement('dt');
    const dd = document.createElement('dd');
    dt.textContent = label;
    dd.textContent = value;
    ui(id).append(dt, dd);
  }
}

async function action(work, failure) {
  if (busy) return;
  busy = true;
  const buttons = document.querySelectorAll('button');
  for (const button of buttons) button.disabled = true;
  try { await work(); }
  catch { message(failure); }
  finally {
    busy = false;
    for (const button of buttons) button.disabled = false;
     ui('sign').disabled = !wallet;
  }
}

async function request(path, data) {
  const response = await fetch('/bagle/v1/' + path, {
    method: data ? 'POST' : 'GET', cache: 'no-store', credentials: 'omit', redirect: 'error',
    headers: { Authorization: `Bearer ${token}`, ...(data && { 'Content-Type': 'application/json' }) },
    body: data && JSON.stringify(data),
  });
  if (!response.ok) throw new Error('Order unavailable.');
  return response.json();
}

function displayOrder(result) {
  order = result;
  const { address, hash, expiresAt, status, maxFeeStroops, unsignedXdr } = result;
  const confirmed = status === 'confirmed';
  const failed = status === 'failed';
   const prepared = status === 'prepared' && unsignedXdr && maxFeeStroops != null && expiresAt * 1000 > Date.now();
  show('order', true);
  show('prepare', failed && offer.expiresAt * 1000 > Date.now());
  show('approval', !!prepared);
   show('connect', !wallet && (failed || !!prepared));
   show('check', !confirmed && !failed);
   ui('status').textContent = { prepared: prepared ? 'Review before signing' : 'Not confirmed — reconciliation only',
     unconfirmed: 'Not confirmed', confirmed: 'Confirmed on testnet',
    failed: 'Not executed', conflict: 'Conflicting evidence — stop' }[status];
  const rows = [['Signer', address], ['Transaction hash', hash], ['Envelope expires', displayTime(expiresAt)]];
  if (maxFeeStroops != null) rows.push(['Maximum network fee', `${xlm(maxFeeStroops)} (${maxFeeStroops} stroops)`]);
  describe('summary', rows);
  ui('unsigned').value = prepared ? unsignedXdr : '';
  ui('signed').value = '';
  if (confirmed && result.receipt) {
    const bytes = JSON.stringify(result.receipt, null, 2) + '\n';
    ui('download').href = URL.createObjectURL(new Blob([bytes], { type: 'application/json' }));
    show('download', true);
    message(`Certificate SHA-256: ${result.receiptSha256}. Give this digest to the verifier separately.`);
  } else if (confirmed) message('Six locked. Return to the game to cast the final vote.');
  else if (failed) message('No certificate was granted. Check any network fees before requesting another quote.');
  else if (prepared) message('Compare the signer, amounts, fee and contract with your authorization before signing.');
  else message('Check again reconciles only this hash. It never submits a transaction.');
}

async function load() {
  const key = 'bagle/signer/v1:' + location.pathname + location.search;
  // checkout consumes the capability synchronously, before the first request.
  offer = await checkout({});
  token = sessionStorage.getItem(key);
  if (!token || offer.networkPassphrase !== 'Test SDF Network ; September 2015') throw new Error('Invalid offer.');
  const locking = offer.operation === 'seal';
  ui('title').textContent = locking ? 'Lock six ballots' : 'Certify the verdict';
  ui('purpose').textContent = locking ? 'Host only. This records six commitments. No payment to recipients.' :
    'The contract pays the two recipients only if it verifies this proof against the six locked commitments.';
  const terms = [['Meeting', `${offer.gameId} · ${offer.roomId} / ${offer.meetingId}`], ['Contract', offer.contractId], ['Context', offer.context]];
  if (locking) terms.push(['Host', offer.signerAddress]);
  else {
    terms.push(['Verdict', offer.publicSignals[9] === '0' ? 'No decision' : `Seat ${offer.publicSignals[9]}`]);
    for (const [i, payee] of offer.recipients.entries()) terms.push([`${i ? 'Artist' : 'Author'} · ${xlm(payee.stroops)}`, payee.address]);
  }
  describe('terms', terms);
  ui('statement').textContent = JSON.stringify({ commitments: offer.commitments, proof: offer.proof, publicSignals: offer.publicSignals }, null, 2);
  show('offer', true);
  if (offer.order) displayOrder(offer.order);
  else {
    message('No transaction has been prepared. Review the public details below.');
    show('prepare', true);
  }
}

ui('connect').onclick = () => action(async () => {
   const module = await import('/bagle/wallet.mjs');
   const address = await module.connect();
   if (order?.status === 'prepared' && address !== order.address) throw new Error('Different signer.');
   wallet = module;
   ui('address').value = address;
   message(order?.status === 'prepared' ? 'Wallet connected. Check the displayed fee and amounts before signing.' :
     'Check the selected address, then prepare for review.');
}, 'Varial is unavailable or not on testnet. You can prepare with a public address instead.');
ui('prepare').onsubmit = event => {
  event.preventDefault();
  void action(async () => displayOrder(await checkout({ token, address: ui('address').value.trim() })),
    'Quote unavailable. Check the signer, authorization, deployment and fee cap. Reload to recover the original order.');
};
async function submit(signedXdr) {
  if (!signedXdr || !order || order.status !== 'prepared') return;
  show('approval', false);
  ui('signed').value = '';
  message('Awaiting confirmation of this hash. Do not submit it elsewhere.');
  displayOrder(await request('submit', { orderId: order.orderId, signedXdr }));
}
const reconcile = 'Not confirmed. Check again for the original hash; never submit twice.';
ui('sign').onclick = () => action(async () => {
  if (!wallet) { message('Connect Varial before signing, or use manual signing.'); return; }
  let signed;
  try { signed = await wallet.sign(order); }
  catch { message('No signature received. Check the selected testnet account or sign manually.'); return; }
  await submit(signed);
}, reconcile);
ui('submit').onclick = () => action(() => submit(ui('signed').value.trim()), reconcile);
ui('check').onclick = () => action(async () => displayOrder(await request('orders/' + encodeURIComponent(order.orderId))), reconcile);
 addEventListener('hashchange', () => {
   if (location.hash.startsWith('#bagle-sign=')) location.reload();
 });
void action(load, 'This signer invitation is missing, invalid or expired. Ask the organizer for the original link.');

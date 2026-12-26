import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { hash, StrKey } from '@stellar/stellar-sdk';
import { CampaignBook } from './campaign.mjs';
import { buildSynthetic, openingEntries } from './fixtures/build-synthetic.mjs';
import { channelObservation, decodeTransfers } from './xdr.mjs';
import { openChannel } from './session.mjs';
import { ChannelJournal } from './journal.mjs';

const run = buildSynthetic();
const { chain, channel, transactions, entries } = run.ledger;
const { credits, routes, accounting } = run.operator;
const pins = {
  ...channel, networkPassphrase:chain.networkPassphrase, xlmSac:chain.xlmSac, resetAnchor:chain.resetAnchor,
  receivingContract:chain.receivingContract, authority:StrKey.encodeEd25519PublicKey(Buffer.alloc(32,0x66)),
  receiverCodeHash:Buffer.from(hash(Buffer.from('0061736d0100000000020152','hex'))).toString('hex'),
  campaignId:accounting.campaignId, routeId:routes[0].routeId, releaseId:run.manifest.runId,
};
const release = { chain, transaction:transactions[2], entries, coordinates:[accounting.release] };
const opening = { chain, transaction:transactions[3], entries:openingEntries(), coordinates:[accounting.movements[0].evidence] };
const closing = { chain, transaction:transactions[4], entries, coordinates:accounting.movements.slice(1).map(m=>m.evidence) };
const salt = '99'.repeat(32);

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bagle-channel-'));
  const [deposit] = decodeTransfers(chain,transactions[0],[credits[0].deposit]);
  const book = new CampaignBook(join(dir,'campaign.sqlite'),{...chain, allowedSources:[deposit.from],routes});
  book.credit(deposit);
  const path = join(dir,'state.sqlite');
  const sessions = [];
  function open(config=pins) {
    const session = openChannel(path,config,book);
    sessions.push(session);
    return session;
  }
  t.after(() => {
    for (const session of sessions) session.close();
    book.close();
    rmSync(dir,{recursive:true,force:true});
  });
  return {open,book,path};
}

test('an unsigned release can be prepared once and later confirmed; funding requires the pinned treasury and contract', t => {
  const {open, book} = setup(t);
  const session = open();
  assert.throws(() => session.prepareOpen(salt), /released/);
  assert.ok(session.prepareRelease().operationXdr);
  assert.equal(book.balance(pins.campaignId).reservedStroops, '100');
  assert.throws(() => session.prepareRelease(), /reserved/);
  assert.throws(() => session.observe('release',opening));
  session.observe('release',release);
  assert.equal(book.balance(pins.campaignId).releasedStroops,'100');
  assert.throws(() => session.prepareOpen('ab'.repeat(32)));
  assert.ok(session.prepareOpen(salt).operationXdr);
  session.close();
  const resumed = open();
  assert.throws(() => resumed.prepareOpen(salt));
  assert.throws(() => resumed.observe('open',{...opening,entries}), /snapshot|ledger|change|state|entry/i);
  resumed.observe('open',opening);
  assert.equal(resumed.status().phase,'active');
  assert.throws(() => resumed.observe('open',opening));
  assert.throws(() => open({...pins,refundDelay:'51'}),/pin/i);
  assert.throws(() => open({...pins,networkPassphrase:'other'}),/network|testnet/i);
  assert.throws(() => open({...pins,recipient:pins.authority}),/authorit|role/i);
});

test('false payment, wrong signature and uncertain metering do not permit a close', t => {
  const {open} = setup(t);
  const session = open();
  session.prepareRelease();
  session.observe('release',release);
  session.prepareOpen(salt);
  session.observe('open',opening);
  let pending = null;
  const meter = {
    sessionId:pins.releaseId,
    pendingAuthorization: () => pending,
    beginAuthorization: () => pending = {authorizationId:'22'.repeat(16),cumulativeStroops:'37',incrementStroops:'37'},
    snapshot: () => ({stopReason:null,heldStroops:'37',authorizedStroops:'0',capStroops:'100'}),
  };
  const request = session.request(meter);
  assert.throws(() => session.request(meter), /Outstanding/);
  assert.equal(request.challenge.request.channel,pins.instance);
  const credential = {challenge:request.challenge,payload:{action:'voucher',amount:'37',signature:'ee'.repeat(64)}};
  assert.throws(()=>session.accept(meter,credential),/signature/i);
  assert.equal(session.status().authorizedStroops,'0');
  assert.throws(()=>session.prepareClose(meter),/meter|pending/);
  assert.throws(()=>session.observe('close',closing));
});

test('captured close must use the exact authorized amount and signature; a real payout is not a refund', () => {
  // Locally encoded, unsigned fixture: check the observed operation against the supplied pair only.
  const pair = {cumulativeStroops:'37',signature:'00'.repeat(64)};
  assert.equal(channelObservation(pins,'close',closing,pair).transfer.amountStroops,'63');
  assert.throws(()=>channelObservation(pins,'close',closing,{...pair,signature:'ff'.repeat(64)}));
  assert.throws(()=>channelObservation(pins,'close',closing,{...pair,cumulativeStroops:'38'}));
  assert.throws(()=>channelObservation(pins,'close',{...closing,coordinates:closing.coordinates.slice(0,1)},pair));
});

// Exercise storage after the verification boundary with invented, non-redeemable bytes.
// voucher.test.mjs covers real signature verification with an upstream published vector.
function funded(path) {
  const journal = new ChannelJournal(path,pins);
  journal.reserve();
  journal.observe('release',{hash:'01'.repeat(32),ledger:92});
  journal.deploy();
  journal.observe('open',{hash:'02'.repeat(32),ledger:93});
  return journal;
}
const first = {authorizationId:'1'.repeat(32),incrementStroops:'37',cumulativeStroops:'37',signature:'11'.repeat(64)};
const last = {authorizationId:'2'.repeat(32),incrementStroops:'63',cumulativeStroops:'100',signature:'22'.repeat(64)};

test('highest verified pair is durable, monotonic, inseparable and sealed before close', t => {
  const {path} = setup(t);
  const original = funded(path);
  original.recordVerified(first);
  original.close();
  const resumed = new ChannelJournal(path,pins);
  try {
    assert.deepEqual(resumed.read().highest,first);
    assert.throws(()=>resumed.recordVerified(first),/increment|increasing|reuse/);
    assert.throws(()=>resumed.recordVerified({...last,cumulativeStroops:'36'}),/increment|increasing/);
    assert.throws(()=>resumed.recordVerified({...last,authorizationId:first.authorizationId}),/reuse/);
    assert.throws(()=>resumed.recordVerified({...last,cumulativeStroops:'101',incrementStroops:'64'}),/cap/);
    resumed.recordVerified(last);
    assert.deepEqual(resumed.read().highest,last);
    resumed.fence('100');
    assert.throws(()=>resumed.recordVerified(last));
    resumed.observe('close',{hash:'03'.repeat(32),ledger:94,effectiveAt:94,transfer:null});
    assert.equal(resumed.read().phase,'reconciled');
    assert.throws(()=>resumed.observe('close',{hash:'03'.repeat(32),ledger:94,effectiveAt:94}));
  } finally { resumed.close(); }
});

for (const [kind,paid,effective] of [['close','37',94],['close_start','0',144]]) {
  test(`${kind}: defer positive refund until the effective ledger and actual return`, t => {
    const {path} = setup(t);
    const journal = funded(path);
    try {
      if (paid!=='0') journal.recordVerified(first);
      journal.fence(paid);
      journal.observe(kind,{hash:'03'.repeat(32),ledger:94,effectiveAt:effective,transfer:null});
      assert.equal(journal.read().phase,'refund-pending');
      assert.throws(()=>journal.refund(effective-1));
      journal.refund(effective);
      assert.throws(()=>journal.observe('refund',{hash:'04'.repeat(32),ledger:effective,transfer:null}));
      journal.observe('refund',{hash:'04'.repeat(32),ledger:effective,transfer:{amountStroops:String(100-Number(paid))}});
      assert.equal(journal.read().phase,'reconciled');
    } finally { journal.close(); }
  });
}

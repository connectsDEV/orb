import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { externalActionText, externalConsentPolicyDigest, externalLinkText, openExternalConsentRegistry } from '@bagle/external-consent';

const keyPair = () => generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
const signText = (key, text) => sign('sha256', Buffer.from(text, 'utf8'), { key, dsaEncoding: 'ieee-p1363' });

function fixture(t, overrides = {}) {
  // Node test process only. Never export a private key, write it to disk, or hand it to the package or a worker.
  const { publicKey, privateKey } = keyPair();
  const dir = mkdtempSync(join(tmpdir(), 'bagle-external-consent-'));
  const path = join(dir, 'consent.sqlite');
  const registries = [];
  t.after(() => {
    for (const registry of registries) registry.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const actors = { owner: {}, creator: {}, walletOwner: {}, feePayer: {}, operator: {}, auditor: {} };
  const policy = { projectId: 'beacon', artifact: 'a'.repeat(64), account: 'local-account-beacon',
    recipient: 'local-recipient-harbor', asset: 'local-asset-token', feePayer: 'local-fee-payer-sponsor',
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('hex'), assetLimit: 2, feeLimit: 2,
    expiresAt: 3000, ...overrides };
  let now = 1000;
  function adapter(terms = policy) {
    const registry = openExternalConsentRegistry(path);
    registries.push(registry);
    const approval = { policy: terms, approvedDigest: externalConsentPolicyDigest(registry.id, terms) };
    const book = registry.openPolicy(approval, actors, () => now);
    return { registry, approval, book };
  }
  const first = adapter();
  const linkSignature = request => signText(privateKey, externalLinkText(request));
  const actionSignature = intent => signText(privateKey, externalActionText(intent));
  function establish(book = first.book, expiresAt = 2000) {
    const request = book.challenge(actors.walletOwner, 'session-one', expiresAt);
    return book.link(actors.walletOwner, request, linkSignature(request));
  }
  function issue(book, linkId, grantId = 'grant-one', obligation = 'obligation-one', expiresAt = 2500) {
    return book.issueGrant(actors.owner, { linkId, grantId, obligation, expiresAt });
  }
  function approvals(book, intent) {
    book.consent(actors.walletOwner, intent, actionSignature(intent));
    book.approveFee(actors.feePayer, intent);
  }
  return { ...first, path, actors, policy, adapter, establish, issue, approvals, linkSignature, actionSignature,
    now: () => now, setTime: value => { now = value; } };
}

test('fresh wallet link, exact one-unit consent and an independent fee approval release one local effect', t => {
  const f = fixture(t);
  const { book, actors } = f;
  const challenge = book.challenge(actors.walletOwner, 'session-one', 2000);
  const linkProof = f.linkSignature(challenge);
  assert.throws(() => f.issue(book, challenge.challenge), /verified session link/);
  const link = book.link(actors.walletOwner, challenge, linkProof);
  assert.throws(() => book.link(actors.walletOwner, challenge, linkProof), /unused session challenge/);
  const intent = f.issue(book, link);
  assert.throws(() => f.issue(book, link, 'grant-one', 'obligation-two'), /grant identity already used/);
  assert.equal(externalActionText(intent), `Bagle local action consent v1
Purpose: Approve one fictional action; no transaction or fee payment.
Network: bagle-fictional-external-consent-v1
Exercise: external-wallet-consent
Policy: ${book.scope}
Project: beacon
Build artifact: ${'a'.repeat(64)}
Smart account: local-account-beacon
Session: session-one
Exact link: ${link}
Grant: grant-one
Obligation: obligation-one
Operation: simulate-one-unit-transfer
Recipient: local-recipient-harbor
Asset: local-asset-token
Units: 1
Independent fee payer: local-fee-payer-sponsor
Maximum synthetic fee units: 1
USD cents: 0
Runs: 1
Issued (UTC): 1970-01-01T00:00:01.000Z
Expires (UTC, exclusive): 1970-01-01T00:00:02.500Z
`);
  assert.throws(() => book.reserve(actors.operator, intent), /separate action consent and fee approval/);
  assert.throws(() => book.consent(actors.walletOwner, intent, linkProof), /invalid local secp256k1/i);
  const actionProof = f.actionSignature(intent);
  assert.throws(() => book.consent(actors.walletOwner, intent, actionProof.subarray(1)), /invalid local secp256k1/i);
  book.consent(actors.walletOwner, intent, actionProof);
  assert.throws(() => book.consent(actors.walletOwner, intent, actionProof), /already recorded/);
  assert.throws(() => book.reserve(actors.operator, intent), /separate action consent and fee approval/);
  book.approveFee(actors.feePayer, intent);
  assert.throws(() => book.approveFee(actors.feePayer, intent), /already recorded/);
  assert.throws(() => book.dispatch(actors.operator, intent), /no unused exact reservation/i);
  book.reserve(actors.operator, intent);
  const reserved = book.audit(actors.auditor, intent.grantId);
  assert.equal(reserved.receipt, null);
  assert.equal(reserved.dispatchedUnits, 0);
  const effect = book.dispatch(actors.operator, intent);
  assert.equal(effect.artifact, 'a'.repeat(64));
  assert.equal(effect.obligation, 'obligation-one');
  assert.equal(effect.account, 'local-account-beacon');
  assert.equal(effect.recipient, 'local-recipient-harbor');
  assert.equal(effect.asset, 'local-asset-token');
  assert.equal(effect.feePayer, 'local-fee-payer-sponsor');
  assert.equal(effect.units, 1);
  assert.equal(effect.feeUnits, 1);
  assert.equal(effect.usdCents, 0);
  assert.match(effect.receipt, /^[0-9a-f]{64}$/);
  assert.deepEqual(book.audit(actors.auditor, intent.grantId).receipt, effect);
  book.reconcile(actors.operator, actors.auditor, intent.grantId, effect.receipt);
  assert.equal(book.audit(actors.auditor, intent.grantId).status, 'dispatched');
});

test('wrong key, altered signed domain and valid foreign or sibling grants cannot replace exact authority', t => {
  const f = fixture(t);
  const { book, actors } = f;
  const wrongKey = keyPair().privateKey;
  const challenge = book.challenge(actors.walletOwner, 'session-one', 2000);
  const proof = f.linkSignature(challenge);
  const anotherChallenge = book.challenge(actors.walletOwner, 'session-one', 2000);
  assert.throws(() => book.link(actors.walletOwner, anotherChallenge, proof), /invalid local secp256k1/i);
  assert.throws(() => book.link(actors.walletOwner, challenge, signText(wrongKey, externalLinkText(challenge))), /invalid local secp256k1/i);
  for (const fields of [{ account: 'local-account-other' }, { session: 'session-two' }, { artifact: 'b'.repeat(64) }]) {
    const altered = { ...challenge, ...fields };
    assert.throws(() => book.link(actors.walletOwner, altered, f.linkSignature(altered)), /exact unused session challenge/);
  }
  const other = f.adapter({ ...f.policy, projectId: 'elsewhere', account: 'local-account-other', artifact: 'b'.repeat(64),
    recipient: 'local-recipient-other', feePayer: 'local-fee-payer-other' }).book;
  assert.throws(() => other.link(actors.walletOwner, challenge, proof), /exact unused session challenge/);
  const link = book.link(actors.walletOwner, challenge, proof);
  const intent = f.issue(book, link);
  const sibling = f.issue(book, f.establish(), 'grant-two');
  const foreign = f.issue(other, f.establish(other));
  const actionProof = f.actionSignature(intent);
  assert.throws(() => book.consent(actors.walletOwner, intent, signText(wrongKey, externalActionText(intent))), /invalid local secp256k1/i);
  assert.throws(() => book.consent(actors.walletOwner, intent, f.actionSignature(sibling)), /invalid local secp256k1/i);
  assert.throws(() => book.consent(actors.walletOwner, intent, f.actionSignature(foreign)), /invalid local secp256k1/i);
  assert.throws(() => book.consent(actors.walletOwner, foreign, f.actionSignature(foreign)), /exact approved/);
  for (const fields of [{ artifact: 'c'.repeat(64) }, { recipient: 'local-recipient-other' }, { account: 'local-account-other' },
    { asset: 'local-asset-other' }, { feePayer: 'local-fee-payer-other' }, { obligation: 'changed-obligation' },
    { session: 'changed-session' }, { linkId: sibling.linkId }, { expiresAt: 2501 }]) {
    const altered = { ...intent, ...fields };
    assert.throws(() => book.consent(actors.walletOwner, altered, f.actionSignature(altered)), /exact approved/);
    assert.throws(() => book.approveFee(actors.feePayer, altered), /exact approved/);
  }
  for (const fields of [{ networkId: 'stellar-testnet' }, { exercise: 'treasury' }, { operation: 'transfer' }, { units: 2 },
    { runs: 2 }, { feeUnits: 2 }, { usdCents: 1 }, { extra: 'another-action' }, { recipient: 'local-recipient-a\nUnits: 2' }]) {
    assert.throws(() => book.consent(actors.walletOwner, { ...intent, ...fields }, actionProof), /invalid local one-unit/i);
  }
  assert.throws(() => book.link(actors.walletOwner, { ...challenge, networkId: 'stellar-testnet' }, proof), /invalid local link/i);
  f.approvals(other, foreign);
  assert.throws(() => book.reserve(actors.operator, foreign), /exact approved/);
  f.approvals(book, intent);
  book.reserve(actors.operator, intent);
  assert.throws(() => book.dispatch(actors.operator, sibling), /no unused exact reservation/i);
  assert.equal(book.audit(actors.auditor, intent.grantId).dispatchedUnits, 0);
});

test('host capabilities are separate, and no caller can silently repin a project', t => {
  const f = fixture(t);
  const { book, actors } = f;
  const request = book.challenge(actors.walletOwner, 'session-one', 2000);
  const proof = f.linkSignature(request);
  assert.throws(() => book.link(actors.feePayer, request, proof), /role required/);
  const linkId = book.link(actors.walletOwner, request, proof);
  const intent = f.issue(book, linkId);
  const actionProof = f.actionSignature(intent);
  assert.throws(() => book.issueGrant(actors.creator, { linkId, grantId: 'grant-two', obligation: 'obligation-two', expiresAt: 2500 }), /role required/);
  assert.throws(() => book.approveFee(actors.walletOwner, intent), /role required/);
  assert.throws(() => book.approveFee({ role: 'feePayer' }, intent), /role required/);
  assert.throws(() => book.consent(actors.operator, intent, actionProof), /role required/);
  assert.throws(() => book.reserve(actors.owner, intent), /role required/);
  assert.throws(() => book.dispatch(actors.auditor, intent), /role required/);
  assert.throws(() => book.stop(actors.auditor), /role required/);
  assert.throws(() => book.audit(actors.operator, intent.grantId), /role required/);
  f.approvals(book, intent);
  book.reserve(actors.operator, intent);
  for (const actor of [actors.owner, actors.creator, actors.walletOwner, actors.feePayer, { role: 'operator' }]) {
    assert.throws(() => book.dispatch(actor, intent), /role required/);
  }
  assert.throws(() => f.registry.openPolicy(f.approval, { ...actors, feePayer: actors.walletOwner }, f.now), /distinct trusted host/);
  assert.throws(() => f.registry.openPolicy({ ...f.approval, approvedDigest: 'f'.repeat(64) }, actors, f.now), /approval does not match/);
  assert.throws(() => f.adapter({ ...f.policy, artifact: 'c'.repeat(64) }), /different external consent policy/);
  assert.throws(() => f.adapter({ ...f.policy, projectId: 'other', feePayer: 'local-fee-payer-other' }), /account or fee payer already/i);
  assert.throws(() => f.adapter({ ...f.policy, projectId: 'other', account: 'local-account-other' }), /account or fee payer already/i);
  assert.equal(book.audit(actors.auditor, intent.grantId).dispatchedUnits, 0);
});

test('the exact link expires at dispatch, even after another fresh link for the same session', t => {
  const f = fixture(t);
  const { book, actors } = f;
  const oldChallenge = book.challenge(actors.walletOwner, 'session-one', 1050);
  const link = f.establish(book, 1100);
  f.setTime(1050);
  assert.throws(() => book.link(actors.walletOwner, oldChallenge, f.linkSignature(oldChallenge)), /challenge expired/);
  const intent = f.issue(book, link);
  f.approvals(book, intent);
  book.reserve(actors.operator, intent);
  f.setTime(1099);
  const freshLink = f.establish(book, 2200);
  const newGrant = f.issue(book, freshLink, 'grant-two');
  f.approvals(book, newGrant);
  f.registry.close();
  const recovered = f.adapter().book;
  f.setTime(1100);
  assert.throws(() => recovered.dispatch(actors.operator, intent), /exact session link expired/i);
  assert.throws(() => recovered.dispatch(actors.operator, { ...intent, linkId: freshLink }), /exact approved/);
  assert.throws(() => recovered.reserve(actors.operator, newGrant), /obligation already claimed/i);
  f.setTime(1099);
  assert.throws(() => recovered.dispatch(actors.operator, intent), /rewound/);
  const audit = recovered.audit(actors.auditor, intent.grantId);
  assert.equal(audit.claimedUnits, 1);
  assert.equal(audit.claimedFeeUnits, 1);
  assert.equal(audit.dispatchedUnits, 0);
});

test('independent grant and policy deadlines are exclusive', t => {
  const f = fixture(t, { expiresAt: 2200 });
  const { book, actors } = f;
  const link = f.establish(book, 2200);
  const intent = f.issue(book, link, 'grant-one', 'obligation-one', 1100);
  f.approvals(book, intent);
  book.reserve(actors.operator, intent);
  f.setTime(1100);
  assert.throws(() => book.dispatch(actors.operator, intent), /grant expired/);
  f.setTime(2200);
  assert.throws(() => book.challenge(actors.walletOwner, 'late-session', 2400), /policy expired/);
  assert.equal(book.audit(actors.auditor, intent.grantId).dispatchedUnits, 0);
});

test('Stop between reservation and dispatch is durable across adapters and isolated to one project', t => {
  const f = fixture(t);
  const { book, actors } = f;
  const intent = f.issue(book, f.establish());
  f.approvals(book, intent);
  book.reserve(actors.operator, intent);
  const alternate = f.adapter();
  alternate.book.stop(actors.creator);
  assert.throws(() => book.dispatch(actors.operator, intent), /stopped/);
  f.registry.close();
  alternate.registry.close();
  const recovered = f.adapter().book;
  assert.throws(() => recovered.dispatch(actors.operator, intent), /stopped/);
  const evidence = recovered.audit(actors.auditor, intent.grantId);
  assert.equal(evidence.stopped, true);
  assert.equal(evidence.claimedUnits, 1);
  assert.equal(evidence.receipt, null);
  assert.equal(evidence.dispatchedUnits, 0);
  const other = f.adapter({ ...f.policy, projectId: 'independent', account: 'local-account-independent',
    feePayer: 'local-fee-payer-independent' }).book;
  const otherIntent = f.issue(other, f.establish(other));
  f.approvals(other, otherIntent);
  other.reserve(actors.operator, otherIntent);
  assert.equal(other.dispatch(actors.operator, otherIntent).units, 1);
});

for (const reserveAhead of [false, true]) {
  test(`unacknowledged local effect blocks a distinct obligation at ${reserveAhead ? 'dispatch' : 'reservation'} after restart`, t => {
    const f = fixture(t);
    const { book, actors } = f;
    const first = f.issue(book, f.establish());
    const second = f.issue(book, f.establish(), 'grant-two', 'obligation-two');
    f.approvals(book, first);
    f.approvals(book, second);
    book.reserve(actors.operator, first);
    if (reserveAhead) book.reserve(actors.operator, second);
    book.dispatch(actors.operator, first); // Lose the reply; recover through independent audit.
    f.registry.close();
    const recovered = f.adapter().book;
    const proceed = reserveAhead ? recovered.dispatch : recovered.reserve;
    assert.throws(() => proceed(actors.operator, second), /unknown exposure/i);
    const evidence = recovered.audit(actors.auditor, first.grantId);
    assert.equal(evidence.status, 'unknown');
    assert.equal(evidence.unknown, 1);
    assert.equal(evidence.dispatchedUnits, 1);
    assert.throws(() => recovered.reconcile(actors.auditor, actors.auditor, first.grantId, evidence.receipt.receipt), /role required/);
    assert.throws(() => recovered.reconcile(actors.operator, actors.operator, first.grantId, evidence.receipt.receipt), /role required/);
    assert.throws(() => recovered.reconcile(actors.operator, actors.auditor, second.grantId, evidence.receipt.receipt), /unreconciled local effect/);
    assert.throws(() => recovered.reconcile(actors.operator, actors.auditor, first.grantId, 'f'.repeat(64)), /unreconciled local effect/);
    assert.deepEqual(recovered.reconcile(actors.operator, actors.auditor, first.grantId, evidence.receipt.receipt), evidence.receipt);
    assert.throws(() => recovered.reconcile(actors.operator, actors.auditor, first.grantId, evidence.receipt.receipt), /unreconciled local effect/);
    const reconciled = recovered.audit(actors.auditor, first.grantId);
    assert.equal(reconciled.unknown, 0);
    assert.equal(reconciled.claimedUnits, evidence.claimedUnits);
    assert.equal(reconciled.claimedFeeUnits, evidence.claimedFeeUnits);
    proceed(actors.operator, second);
    if (!reserveAhead) recovered.dispatch(actors.operator, second);
    assert.equal(recovered.audit(actors.auditor, second.grantId).dispatchedUnits, 2);
  });
}

for (const [name, limits, sameObligation, denial] of [
  ['two independent grants for the same obligation', {}, true, /obligation already claimed/i],
  ['two obligations competing for the last asset unit', { assetLimit: 1 }, false, /cumulative synthetic asset limit/i],
  ['two obligations competing for the last fee unit', { feeLimit: 1 }, false, /cumulative synthetic fee limit/i],
]) {
  test(`${name}: concurrent adapters commit one reservation, and recovery never redispatches it`, async t => {
    const f = fixture(t, limits);
    const { book, actors } = f;
    const first = f.issue(book, f.establish());
    const second = f.issue(book, f.establish(), 'grant-two', sameObligation ? 'obligation-one' : 'obligation-two');
    f.approvals(book, first);
    f.approvals(book, second);
    const barrier = new SharedArrayBuffer(4);
    const workers = [first, second].map(intent => new Worker(new URL('./reservation-worker.mjs', import.meta.url), {
      workerData: { path: f.path, approval: f.approval, barrier, intent, now: f.now() },
    }));
    let replies;
    try {
      const ready = await Promise.all(workers.map(worker => once(worker, 'message')));
      assert.deepEqual(ready, [['ready'], ['ready']]);
      const results = Promise.all(workers.map(worker => once(worker, 'message')));
      Atomics.store(new Int32Array(barrier), 0, 1);
      Atomics.notify(new Int32Array(barrier), 0);
      replies = (await results).flat();
    } finally {
      await Promise.all(workers.map(worker => worker.terminate()));
    }
    const winner = replies.find(result => result.status === 'reserved');
    assert.ok(winner);
    assert.match(replies.find(result => result !== winner).denial, denial);
    f.registry.close();
    const recovered = f.adapter();
    const chosen = [first, second].find(intent => intent.grantId === winner.grantId);
    const rejected = [first, second].find(intent => intent !== chosen);
    assert.throws(() => recovered.book.dispatch(actors.operator, rejected), /no unused exact reservation/i);
    const applied = recovered.book.dispatch(actors.operator, chosen);
    recovered.registry.close();
    const afterReplyLoss = f.adapter().book;
    assert.throws(() => afterReplyLoss.dispatch(actors.operator, chosen), /no unused exact reservation/i);
    assert.throws(() => afterReplyLoss.reserve(actors.operator, rejected), denial);
    const audit = afterReplyLoss.audit(actors.auditor, chosen.grantId);
    assert.deepEqual(audit.receipt, applied);
    assert.equal(audit.claimedUnits, 1);
    assert.equal(audit.claimedFeeUnits, 1);
    assert.equal(audit.dispatchedUnits, 1);
  });
}

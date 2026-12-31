import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { externalActionText, externalConsentPolicyDigest, externalLinkText, openExternalConsentRegistry } from '../index.mjs';
import { openEvmConsentCheck } from './index.mjs';

const requireKit = createRequire(new URL('../../../kit/package.json', import.meta.url));
const { hashTypedData } = requireKit('viem');
const { privateKeyToAddress, signTypedData } = requireKit('viem/accounts');
const domain = { name: 'Bagle Local Consent', version: '1', chainId: 31337,
  salt: `0x${createHash('sha256').update('bagle-fictional-external-consent-v1').digest('hex')}` };
const keyPair = () => generateKeyPairSync('ec', { namedCurve: 'secp256k1' });

function fixture(t) {
  const { publicKey, privateKey } = keyPair();
  const dir = mkdtempSync(join(tmpdir(), 'bagle-evm-consent-'));
  const path = join(dir, 'consent.sqlite');
  const opened = [];
  t.after(() => {
    for (const handle of opened) handle.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const actors = { owner: {}, creator: {}, walletOwner: {}, feePayer: {}, operator: {}, auditor: {} };
  const policy = { projectId: 'beacon', artifact: 'a'.repeat(64), account: 'local-account-beacon',
    recipient: 'local-recipient-harbor', asset: 'local-asset-token', feePayer: 'local-fee-payer-sponsor',
    publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('hex'), assetLimit: 1, feeLimit: 1,
    expiresAt: 3000 };
  let now = 1000;
  const clock = () => now;
  const host = openExternalConsentRegistry(path);
  opened.push(host);
  const approval = { policy, approvedDigest: externalConsentPolicyDigest(host.id, policy) };
  const book = host.openPolicy(approval, actors, clock);
  function operator() {
    const checker = openEvmConsentCheck(path, approval, clock);
    opened.push(checker);
    return checker;
  }
  const checker = operator();
  const textProof = (text, key = privateKey) => sign('sha256', Buffer.from(text, 'utf8'), { key, dsaEncoding: 'ieee-p1363' });
  function challenge(expiresAt = 2000) { return book.challenge(actors.walletOwner, 'session-one', expiresAt); }
  function link(request) { return book.link(actors.walletOwner, request, textProof(externalLinkText(request))); }
  function issue(linkId, grantId = 'grant-one', expiresAt = 2500) {
    return book.issueGrant(actors.owner, { obligation: 'obligation-one', grantId, linkId, expiresAt });
  }
  function consent(intent) { return book.consent(actors.walletOwner, intent, textProof(externalActionText(intent))); }
  return { actors, book, operator, checker, key: privateKey, textProof, challenge, link, issue, consent,
    setTime: value => { now = value; } };
}

async function vector(kind, request, key, typedDomain = domain) {
  const display = kind === 'SessionLink' ? externalLinkText(request) : externalActionText(request);
  const typed = { domain: typedDomain, types: { [kind]: [{ name: 'display', type: 'string' }] },
    primaryType: kind, message: { display } };
  // Only this disposable test key crosses from Node's signer to viem, in memory.
  const privateKey = `0x${Buffer.from(key.export({ format: 'jwk' }).d, 'base64url').toString('hex')}`;
  return { kind, display, address: privateKeyToAddress(privateKey).toLowerCase(), digest: hashTypedData(typed),
    signature: await signTypedData({ ...typed, privateKey }) };
}

function expected({ kind, address, digest }) {
  return { status: 'checked', kind, address, digest, authorization: 'held' };
}

test('typed session and distinct scoped action require confirmed original approvals and grant no authority', async t => {
  const f = fixture(t);
  const { actors, book, checker } = f;
  const request = f.challenge();
  const link = await vector('SessionLink', request, f.key);
  await assert.rejects(checker.check(link.kind, request, link.signature), /confirmed original host session link/);
  assert.throws(() => book.link(actors.walletOwner, request, Buffer.from(link.signature.slice(2), 'hex')), /invalid local secp256k1/i);
  const linkId = f.link(request);

  const intent = f.issue(linkId);
  const action = await vector('ScopedAction', intent, f.key);
  assert.notEqual(action.digest, link.digest);
  assert.notEqual(action.signature, link.signature);
  await assert.rejects(checker.check(action.kind, intent, action.signature), /confirmed original host action consent/);
  assert.throws(() => book.consent(actors.walletOwner, intent, Buffer.from(action.signature.slice(2), 'hex')), /invalid local secp256k1/i);
  f.consent(intent);
  await assert.rejects(checker.check(action.kind, intent, action.signature), /needs its own typed check/);
  assert.deepEqual(await checker.check(link.kind, request, link.signature), expected(link));
  assert.deepEqual(await checker.check(action.kind, intent, action.signature), expected(action));

  assert.throws(() => book.reserve(actors.operator, intent), /separate action consent and fee approval/);
  assert.throws(() => book.dispatch(actors.operator, intent), /no unused exact reservation/i);
  const audit = book.audit(actors.auditor, intent.grantId);
  assert.equal(audit.status, 'issued');
  assert.equal(audit.receipt, null);
  assert.equal(audit.claimedUnits, 0);

  const output = process.env.BAGLE_EXTERNAL_CONSENT_VECTORS;
  if (output) writeFileSync(output, `${JSON.stringify([link, action], null, 2)}\n`, { flag: 'wx', mode: 0o600 });
});

test('wrong signer, domain, type, layout and altered host fields cannot stand in for exact consent', async t => {
  const f = fixture(t);
  const { checker } = f;
  const request = f.challenge();
  f.link(request);
  const link = await vector('SessionLink', request, f.key);
  const wrongKey = keyPair().privateKey;
  const wrong = await vector(link.kind, request, wrongKey);
  await assert.rejects(checker.check(link.kind, request, wrong.signature), /does not match the pinned synthetic host key/);
  for (const replacement of [{ chainId: 1 }, { salt: `0x${'0'.repeat(64)}` }, { version: '2' }, { name: 'Other Consent' }]) {
    const wrongDomain = await vector(link.kind, request, f.key, { ...domain, ...replacement });
    await assert.rejects(checker.check(link.kind, request, wrongDomain.signature), /does not match the pinned synthetic host key/);
  }
  for (const invalid of [`${link.signature}\n`, link.signature.slice(0, -2) + '00', Buffer.from(link.signature.slice(2), 'hex')]) {
    await assert.rejects(checker.check(link.kind, request, invalid), /lowercase typed signature/);
  }
  await assert.rejects(checker.check('OtherKind', request, link.signature), /unsupported typed consent kind/i);
  const changedLink = { ...request, session: 'session-other' };
  const changedLinkProof = await vector(link.kind, changedLink, f.key);
  await assert.rejects(checker.check(link.kind, changedLink, changedLinkProof.signature), /original host session link/);
  assert.deepEqual(await checker.check(link.kind, request, link.signature), expected(link));

  const intent = f.issue(request.challenge);
  f.consent(intent);
  const action = await vector('ScopedAction', intent, f.key);
  await assert.rejects(checker.check(action.kind, intent, link.signature), /does not match the pinned synthetic host key/);
  await assert.rejects(checker.check(link.kind, request, action.signature), /does not match the pinned synthetic host key/);
  const wrongAction = await vector(action.kind, intent, wrongKey);
  await assert.rejects(checker.check(action.kind, intent, wrongAction.signature), /does not match the pinned synthetic host key/);
  for (const replacement of [{ artifact: 'b'.repeat(64) }, { account: 'local-account-other' },
    { grantId: 'grant-other' }, { obligation: 'obligation-other' }, { recipient: 'local-recipient-other' },
    { asset: 'local-asset-other' }, { feePayer: 'local-fee-payer-other' }, { expiresAt: intent.expiresAt - 1 }]) {
    const substitute = { ...intent, ...replacement };
    const proof = await vector(action.kind, substitute, f.key);
    await assert.rejects(checker.check(action.kind, substitute, proof.signature), /exact confirmed original host action consent/);
  }
  await assert.rejects(checker.check(action.kind, { ...intent, feeUnits: 2 }, action.signature), /invalid local one-unit action intent/i);
  await assert.rejects(checker.check(action.kind, { ...intent, scope: 'b'.repeat(64) }, action.signature), /outside the pinned host policy/);
  assert.deepEqual(await checker.check(action.kind, intent, action.signature), expected(action));
});

test('an exact replay loses across operator handles and reopening; a sibling cannot reuse either proof', async t => {
  const f = fixture(t);
  const request = f.challenge();
  f.link(request);
  const link = await vector('SessionLink', request, f.key);
  const outcomes = await Promise.allSettled([f.checker, f.operator()].map(checker => checker.check(link.kind, request, link.signature)));
  const accepted = outcomes.filter(result => result.status === 'fulfilled');
  const refused = outcomes.filter(result => result.status === 'rejected');
  assert.equal(accepted.length, 1);
  assert.deepEqual(accepted[0].value, expected(link));
  assert.equal(refused.length, 1);
  assert.match(refused[0].reason.message, /already recorded/);
  f.checker.close();
  const restarted = f.operator();
  await assert.rejects(restarted.check(link.kind, request, link.signature), /already recorded/);
  const sibling = f.challenge();
  f.link(sibling);
  await assert.rejects(restarted.check(link.kind, sibling, link.signature), /does not match the pinned synthetic host key/);
  const intent = f.issue(request.challenge);
  f.consent(intent);
  const action = await vector('ScopedAction', intent, f.key);
  assert.deepEqual(await restarted.check(action.kind, intent, action.signature), expected(action));
  restarted.close();
  const again = f.operator();
  await assert.rejects(again.check(action.kind, intent, action.signature), /already recorded/);
  const other = f.issue(request.challenge, 'grant-other');
  f.consent(other);
  await assert.rejects(again.check(action.kind, other, action.signature), /does not match the pinned synthetic host key/);
});

test('expiry is exclusive, the exact linked session must remain live, and Stop denies checks', async t => {
  const f = fixture(t);
  const { checker } = f;
  const request = f.challenge(2000);
  f.link(request);
  const link = await vector('SessionLink', request, f.key);
  await checker.check(link.kind, request, link.signature);
  const expired = f.issue(request.challenge, 'grant-short', 1800);
  f.consent(expired);
  const short = await vector('ScopedAction', expired, f.key);
  const longer = f.issue(request.challenge, 'grant-long');
  f.consent(longer);
  const long = await vector('ScopedAction', longer, f.key);
  const unconsumed = f.challenge(2000);
  f.link(unconsumed);
  const stale = await vector('SessionLink', unconsumed, f.key);
  f.setTime(1800);
  await assert.rejects(checker.check(short.kind, expired, short.signature), /typed consent request expired/i);
  f.setTime(1799);
  await assert.rejects(f.operator().check(short.kind, expired, short.signature), /rewound external consent clock/);
  f.setTime(2000);
  await assert.rejects(checker.check(stale.kind, unconsumed, stale.signature), /typed consent request expired/i);
  await assert.rejects(checker.check(long.kind, longer, long.signature), /exact host session link expired/i);
  const newRequest = f.challenge(2900);
  f.link(newRequest);
  const fresh = await vector('SessionLink', newRequest, f.key);
  f.book.stop(f.actors.owner);
  await assert.rejects(checker.check(fresh.kind, newRequest, fresh.signature), /original host policy is stopped/i);
});

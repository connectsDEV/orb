import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTournament, pins } from '@bagle/tournament';
import { CLAIM, SOURCE_NETWORK, TARGET_NETWORK, openAchievement } from '../platform/achievement/index.mjs';
import { contributorRoles, EXERCISE as CONTRIBUTION, openContributors } from '../platform/contributors/index.mjs';
import { externalActionText, externalConsentPolicyDigest, externalLinkText,
  openExternalConsentRegistry } from '../platform/external-consent/index.mjs';
import { openIdentity } from '../platform/identity/index.mjs';
import { createRoomHost, listenLoopback } from '../platform/room/node.mjs';
import { openSeason } from '../platform/season/index.mjs';
import { ARTIFACT, EXERCISE, PROJECT, routes } from '../platform/treasury/index.mjs';
import { openSkillAwardPreflight } from '../platform/treasury/award/preflight.mjs';
import { observeCctpReserve } from '../platform/treasury/cctp/preflight.mjs';
import { controlledOftPair, observeOftPreflight } from '../platform/treasury/oft/preflight.mjs';
import { cctpObservations, consentRoles, journalFixture, oftQuote, receipts, snapshot } from '../platform/treasury/rehearsal-fixtures.mjs';

const CLI = fileURLToPath(new URL('../platform/treasury/reconcile.mjs', import.meta.url));
const DAY = 86_400_000;
const ZERO = 'No external transaction, asset, fee or USD spend.';

function review(f, reading) {
  const { host, roles: { observer } } = f;
  if (reading.lane === 'cctp') return observeCctpReserve(host, observer, cctpObservations(reading));
  if (reading.lane === 'oft') return observeOftPreflight(host, observer, reading, oftQuote(reading, controlledOftPair));
  return host.observe(observer, reading);
}

function propose(f, { lane, obligation, direction }) {
  return f.host.propose(f.roles.proposer, { lane, obligation, direction });
}

function abstains(f, reading, reason) {
  const result = propose(f, reading);
  assert.equal(result.status, 'abstain');
  assert.equal(result.reason, reason);
  return result.reason;
}

function grantTerms(f, plan, id) {
  return { id, project: PROJECT, exercise: EXERCISE, artifact: ARTIFACT, planId: plan.planId,
    issuedAt: f.now, expiresAt: f.now + 60_000, fixtureEndsAt: f.now + 300_000 };
}

function approve(f, plan, grant) {
  f.host.grant(f.roles.owner, grantTerms(f, plan, grant));
  for (const role of consentRoles(plan)) f.host.consent(f.roles[role], grant, plan.planId);
}

function send(f, plan, grant) {
  assert.equal(plan.status, 'proposed');
  const { host, roles: { operator } } = f;
  assert.deepEqual(host.reserve(operator, plan.planId, grant),
    { operation: plan.operation, leg: plan.direction, status: 'reserved' });
  const envelope = host.dispatch(operator, plan.planId, grant);
  assert.equal(envelope.synthetic, true);
  return envelope;
}

function readOnlyCheck(f, plan, evidence, exitCode = 0, refusal) {
  const evidencePath = `${f.path}.evidence.json`;
  writeFileSync(evidencePath, JSON.stringify(evidence));
  const result = spawnSync(process.execPath, [CLI, f.path, plan.operation, plan.direction, evidencePath], { encoding: 'utf8' });
  assert.ifError(result.error);
  assert.equal(result.status, exitCode, result.stderr);
  if (refusal) {
    assert.match(result.stderr, refusal);
    return;
  }
  const { synthetic, ...report } = JSON.parse(result.stdout);
  assert.equal(synthetic, true);
  assert.equal(report.operation, plan.operation);
  return report;
}

function settle(f, plan, evidence, status) {
  const { host, roles: { auditor, observer, operator } } = f;
  const before = host.status(auditor, plan.operation);
  const observation = host.recordSettlement(observer, plan.operation, plan.direction, evidence);
  assert.deepEqual(host.status(auditor, plan.operation), before);
  const checked = host.audit(auditor, plan.operation, plan.direction, observation);
  assert.equal(checked.status, status);
  assert.throws(() => host.reconcile(auditor, plan.operation, plan.direction, observation), /role required/);
  assert.deepEqual(host.reconcile(operator, plan.operation, plan.direction, observation), checked);
  return checked;
}

function checkRailRefusals(f, reading) {
  const { host, roles: { observer } } = f;
  if (reading.lane === 'cctp') {
    const evidence = cctpObservations(reading);
    for (const [changes, reason] of [[{ destinationDomain: 999 }, /destination domain/],
      [{ mintRecipient: `0x${'33'.repeat(32)}` }, /mintRecipient/],
      [{ destinationCaller: `0x${'33'.repeat(32)}` }, /destinationCaller/],
      [{ hookData: '0x00' }, /recipient hook/], [{ maxFee: '1' }, /protocol fee/]]) {
      assert.throws(() => observeCctpReserve(host, observer, { ...evidence,
        burn: { ...evidence.burn, ...changes } }), reason);
    }
    assert.throws(() => review(f, { ...reading, targetAvailable: '10000001' }), /not representable/);
    const [trustline] = evidence.destination.account.balances;
    trustline.buying_liabilities = '0.0000001';
    assert.throws(() => observeCctpReserve(host, observer, evidence), /trustline capacity/);
    abstains(f, reading, 'failed-preflight');
    return 'Wrong domain, either forwarder binding, altered hook, protocol fee, insufficient trustline capacity and nonrepresentable remainder rejected.';
  }
  if (reading.lane === 'oft') {
    const wrongPeer = structuredClone(controlledOftPair);
    wrongPeer.stellar.peer = 'substitute-peer';
    const bad = observeOftPreflight(host, observer, reading, oftQuote(reading, wrongPeer));
    assert.deepEqual([bad.ready, bad.reason], [false, 'oft-path-mismatch']);
    f.now++;
    const fresh = { ...reading, at: f.now };
    const dust = oftQuote(fresh, controlledOftPair);
    dust.quote.amountLd = '10000001';
    const denied = observeOftPreflight(host, observer, fresh, dust);
    assert.deepEqual([denied.ready, denied.reason], [false, 'oft-dust']);
    abstains(f, reading, 'route-not-ready');
    return `${bad.reason} and ${denied.reason} fenced the lane.`;
  }
  for (const changes of [{ targetChain: 'substitute-chain' }, { targetId: 'different-token' },
    { targetManager: 'substitute-manager' }]) {
    assert.throws(() => host.observe(observer, { ...reading, route: { ...reading.route, ...changes } }), /not approved/);
  }
  assert.throws(() => host.observe(observer, { ...reading, target: { ...reading.target, epoch: 'wrong-reset' } }), /not approved/);
  host.observe(observer, { ...reading, targetAvailable: '0' });
  abstains(f, reading, 'not-an-exact-one-unit-shortfall');
  return 'Wrong chain, token ID, manager, reset epoch and more than one unit of shortfall rejected.';
}

function reserveRails(directory) {
  const f = journalFixture(join(directory, 'reserve.sqlite'));
  const report = [];
  const titles = { cctp: 'CCTP V2', oft: 'LayerZero OFT V2', its: 'Axelar ITS' };
  const unverified = { cctp: 'Arc and Stellar deployments, live forwarding and attestation',
    oft: 'Active Stellar/Sepolia peers, security settings, token and delivery',
    its: 'Matching test token ID, managers, reset epoch and delivery' };
  try {
    for (const lane of Object.keys(titles)) {
      const obligation = `${lane}-replenishment`;
      const covered = snapshot(lane, obligation, f.now, { targetAvailable: String(2n * BigInt(routes[lane].target.unit)) });
      review(f, covered);
      const coveredReason = abstains(f, covered, 'reserve-covered');
      const rejected = checkRailRefusals(f, snapshot(lane, obligation, ++f.now));
      const reading = snapshot(lane, obligation, ++f.now);
      review(f, reading);
      const plan = propose(f, reading);
      const grant = `${lane}-exact-grant`;
      approve(f, plan, grant);
      const envelope = send(f, plan, grant);
      assert.throws(() => f.host.dispatch(f.roles.operator, plan.planId, grant), /not dispatchable/);
      f.open();
      assert.deepEqual(f.host.status(f.roles.auditor, plan.operation).legs, [{ leg: 'forward', status: 'unknown' }]);
      abstains(f, reading, 'prior-delivery-unresolved');
      const alternate = snapshot(lane === 'its' ? 'oft' : 'its', `alternate-${lane}`, ++f.now);
      review(f, alternate);
      abstains(f, alternate, 'prior-delivery-unresolved');
      const pending = receipts(plan, envelope, ++f.now, 'pending');
      assert.equal(readOnlyCheck(f, plan, pending, 2).status, 'held');
      settle(f, plan, pending, 'held');
      const delivered = receipts(plan, envelope, ++f.now, 'delivered');
      const mismatched = { ...delivered, destination: { ...delivered.destination, spendable: false } };
      readOnlyCheck(f, plan, mismatched, 1, /No exact, spendable credit/);
      if (lane === 'cctp') {
        const { raw } = delivered.packet;
        readOnlyCheck(f, plan, { ...delivered, packet: { ...delivered.packet, raw: `${raw.slice(0, 216)}00${raw.slice(218)}` } },
          1, /CCTP wire identity, forwarding, amount or fee mismatch/);
        readOnlyCheck(f, plan, { ...delivered, packet: { ...delivered.packet, attested: false } }, 1, /matching attestation/);
      }
      const result = settle(f, plan, delivered, 'credited');
      assert.deepEqual(readOnlyCheck(f, plan, delivered), result);
      assert.deepEqual([result.sourceDebit, result.spendableCredit], [reading.source.unit, reading.target.unit]);
      assert.throws(() => f.host.recordSettlement(f.roles.observer, plan.operation, 'forward',
        { ...delivered, observedAt: ++f.now }), /terminal evidence cannot be replaced/);
      let recovery = '';
      if (lane === 'oft') {
        const direction = 'reverse';
        const tooSoon = snapshot(lane, obligation, f.now, { direction });
        review(f, tooSoon);
        abstains(f, tooSoon, 'rolling-debit-limit');
        // A later independently observed fixture surplus, not an automatic return of the previous credit.
        f.now = envelope.at + DAY + 1;
        const another = snapshot(lane, 'second-oft-replenishment', f.now);
        review(f, another);
        abstains(f, another, 'initial-dispatch-used');
        const fresh = snapshot(lane, obligation, ++f.now, { direction });
        review(f, fresh);
        const back = propose(f, fresh);
        assert.equal(back.operation, plan.operation);
        const returnGrant = 'separately-approved-oft-return';
        assert.throws(() => f.host.reserve(f.roles.operator, back.planId, grant), /Fresh exact grant/);
        approve(f, back, returnGrant);
        const returned = send(f, back, returnGrant);
        const proof = receipts(back, returned, ++f.now, 'delivered');
        const checked = readOnlyCheck(f, back, proof);
        assert.deepEqual(settle(f, back, proof, 'credited'), checked);
        assert.deepEqual([checked.sourceDebit, checked.spendableCredit], [fresh.source.unit, fresh.target.unit]);
        f.now = returned.at + DAY + 1;
        const repeat = snapshot(lane, 'oft-rebalance', f.now, { purpose: 'rebalance' });
        review(f, repeat);
        const cap = abstains(f, repeat, 'gross-principal-cap');
        recovery = ` Separately approved return after 24h: ${checked.sourceDebit} → ${checked.spendableCredit} local subunits, same operation; rebalance abstained (${cap}).`;
      }
      const fees = result.fees.map(({ kind, amount }) => `${kind}=${amount}`).join(', ');
      const precision = `${reading.source.network} ${reading.source.unit.length - 1} decimals → ${reading.target.network} ${reading.target.unit.length - 1} decimals`;
      report.push({ title: `Sponsor reserve — ${titles[lane]}`,
        outcome: `${coveredReason}; restart preserved unknown → held → ${result.status}, ${result.sourceDebit} → ${result.spendableCredit} local subunits (${precision}; operation ${result.operation}). CLI checked fixture fees in native subunits: ${fees}.${recovery}`,
        refusal: `${rejected} Unknown delivery blocked another rail; unspendable destination, second dispatch and terminal evidence replacement refused.`,
        limitation: `${unverified[lane]} remain unverified. ${ZERO}` });
      f.now++;
    }
    return report;
  } finally {
    f.close();
  }
}

function humanLimits(directory) {
  const f = journalFixture(join(directory, 'limits.sqlite'));
  const { roles: p, host } = f;
  try {
    const obligation = 'bound-reserve';
    const floor = snapshot('its', obligation, f.now, { purpose: 'rebalance', sourceAvailable: '29999999' });
    review(f, floor);
    const floorReason = abstains(f, floor, 'source-floor-after-fees');
    const reading = snapshot('its', obligation, ++f.now);
    assert.throws(() => host.observe(p.observer, { ...reading, fees: { ...reading.fees, 'stellar-execution': '1000001' } }), /fee cap/);
    review(f, reading);
    const plan = propose(f, reading);
    const terms = grantTerms(f, plan, 'exact-grant');
    assert.throws(() => host.grant(p.proposer, terms), /role required/);
    assert.throws(() => host.grant(p.owner, { ...terms, exercise: CONTRIBUTION }), /exact treasury exercise/);
    assert.throws(() => host.grant(p.owner, { ...terms, expiresAt: f.now + 900_001, fixtureEndsAt: f.now + 900_001 }), /outside its fixture window/);
    assert.throws(() => host.reserve(p.operator, plan.planId, terms.id), /Fresh exact grant/);
    host.grant(p.owner, { ...terms, id: 'expired-grant', expiresAt: f.now + 1 });
    for (const role of consentRoles(plan)) host.consent(p[role], 'expired-grant', plan.planId);
    f.now++;
    assert.throws(() => host.reserve(p.operator, plan.planId, 'expired-grant'), /Fresh exact grant/);
    host.grant(p.owner, terms);
    assert.throws(() => host.reserve(p.operator, plan.planId, terms.id), /must consent/);
    for (const role of consentRoles(plan)) host.consent(p[role], terms.id, plan.planId);
    host.withdraw(p['its:recipient'], terms.id, plan.planId);
    assert.throws(() => host.consent(p['its:recipient'], terms.id, plan.planId), /was withdrawn/);
    assert.throws(() => host.reserve(p.operator, plan.planId, terms.id), /must consent/);
    assert.throws(() => host.observe(p.observer, { ...reading, at: f.now - 60_001 }), /Fresh structured treasury evidence/);
    approve(f, plan, 'stop-check');
    assert.equal(host.reserve(p.operator, plan.planId, 'stop-check').status, 'reserved');
    host.stop(p.owner);
    f.open();
    assert.throws(() => f.host.dispatch(p.operator, plan.planId, 'stop-check'), /Treasury is stopped/);
    const stopped = f.host.status(p.auditor, plan.operation);
    assert.deepEqual(stopped, { stopped: true, legs: [{ leg: 'forward', status: 'reserved' }] });
    f.host.cancel(p.operator, plan.operation, 'forward');
    const cancelled = f.host.status(p.auditor, plan.operation).legs[0].status;
    assert.equal(cancelled, 'cancelled');
    return { title: 'Treasury human limits', outcome: `${floorReason}; owner Stop survived journal reopen and the unused reservation was ${cancelled}.`,
      refusal: 'Proposer grants, foreign scope, over-cap fee, stale evidence, expired or missing grant and withdrawn or missing consent were refused.',
      limitation: `Distinct trusted in-process fixture roles, not human identities or on-chain grants. ${ZERO}` };
  } finally {
    f.close();
  }
}

async function skillAward(directory) {
  const f = journalFixture(join(directory, 'award.sqlite'));
  const { roles: p, host } = f;
  const end = f.now + 10_000;
  const close = f.now + 5_000;
  try {
    const tournament = createTournament();
    const entries = await Promise.all(pins.map(pin => tournament.invite(pin.author).register(pin,
      grant => grant.kind === 'service' ? undefined : grant.id)));
    const award = openSkillAwardPreflight({ treasury: host, tournament, observer: p.observer, clock: () => f.now,
      policy: { awardId: 'free-beacon-award', lane: 'its', entries,
        enrollments: [{ registration: entries[0].registration, payee: routes.its.target.account }],
        resultDueAt: close - 1_000, disputeEndsAt: close, fixtureEndsAt: end } });
    const result = await tournament.play(entries);
    const altered = structuredClone(result);
    altered.legs[0].finish.winner = altered.legs[0].finish.winner === 'L' ? 'R' : 'L';
    assert.throws(() => award.publishResult(p.observer, altered), /Invalid tournament evidence/);
    award.publishResult(p.observer, result);
    assert.throws(() => award.publishResult(p.observer, result), /Duplicate result/);
    assert.throws(() => award.dispatch(p.operator, 'plan', 'award-grant'), /window remains open/);
    award.openChallenge(p.observer, 'fixture-objection');
    f.now = close;
    assert.throws(() => award.propose(p.proposer), /unresolved or upheld/);
    award.resolveChallenge(p.observer, 'fixture-objection', 'cleared');
    const unit = routes.its.target.unit;
    award.observe(p.observer, snapshot('its', award.obligation, ++f.now, { dueAt: end, purpose: 'verified-obligation',
      uncovered: unit, targetAvailable: String(2n * BigInt(unit)) }));
    const plan = award.propose(p.proposer);
    const grant = 'award-grant';
    award.grant(p.owner, { id: grant, planId: plan.planId, issuedAt: f.now, expiresAt: end });
    for (const role of consentRoles(plan)) award.consent(p[role], grant, plan.planId);
    assert.equal(award.reserve(p.operator, plan.planId, grant).status, 'reserved');
    award.openChallenge(p.observer, 'late-question');
    assert.throws(() => award.dispatch(p.operator, plan.planId, grant), /unresolved or upheld/);
    award.resolveChallenge(p.observer, 'late-question', 'cleared');
    const envelope = award.dispatch(p.operator, plan.planId, grant);
    assert.throws(() => award.dispatch(p.operator, plan.planId, grant), /not dispatchable/);
    f.now = end + 1;
    f.open();
    assert.deepEqual(f.host.status(p.auditor, plan.operation).legs, [{ leg: 'forward', status: 'unknown' }]);
    const pending = receipts(plan, envelope, f.now, 'pending');
    const held = settle(f, plan, pending, 'held');
    const proof = receipts(plan, envelope, ++f.now, 'delivered');
    const final = settle(f, plan, proof, 'credited');
    assert.deepEqual(readOnlyCheck(f, plan, proof), final);
    assert.equal(final.spendableCredit, unit);
    return { title: 'Free-entry skill award',
      outcome: `Played the pinned Beacon tournament; the one pre-enrolled eligible first place produced one reserved award, ${held.status} after reopen and ${final.status} for ${final.spendableCredit} fixture subunits (operation ${final.operation}).`,
      refusal: 'Altered and duplicate results, open dispute window, unresolved challenge after reservation and repeat dispatch were refused.',
      limitation: `No actual prize, stakes, legal or eligibility review, qualified rail or destination proof. ${ZERO}` };
  } finally {
    f.close();
  }
}

function contributorShare(directory) {
  const roles = Object.fromEntries(contributorRoles.map(role => [role, Object.freeze({})]));
  const project = 'contributor-fixture', artifact = 'a'.repeat(64);
  const participant = 'fixture-artist', payee = 'fixture-payee', obligation = 'cover-art';
  const scope = { project, artifact, exercise: CONTRIBUTION };
  const fees = { 'arc-approval': '0', 'arc-execution': '9000', 'stellar-execution': '120' };
  const destination = { network: 'stellar', epoch: 'fixture-stellar-1', account: 'fixture-artist-stellar',
    asset: 'fixture-stellar-native-usdc' };
  const source = { network: 'arc', epoch: 'fixture-arc-1', account: 'fixture-arc-payer', asset: 'fixture-arc-native-usdc' };
  let now = 1_000_000;
  const options = { path: join(directory, 'contribution.sqlite'), principals: roles, clock: () => now,
    policy: { project, artifact, participant, payee, fixtureEndsAt: now + 900_000,
      feeCaps: { arc: '9000', stellar: '120', sepolia: '0' } } };
  let book = openContributors(options);
  try {
    const terms = { ...scope, obligation, at: now, expiresAt: now + 60_000 };
    book.recordEntitlement(roles['entitlement-observer'], { ...terms, participant, work: 'fixture-work-cover-art',
      lane: 'cctp', sharedAmount: '1000000', eligible: true });
    book.recordPayee(roles['payee-observer'], { ...terms, payee, destination, eligible: true });
    book.recordQuote(roles['quote-observer'], { ...terms, lane: 'cctp', destination, source: source.account, fees });
    assert.throws(() => book.preview(roles.participant, obligation, { ...destination, account: 'unreviewed-account' }), /destination/);
    const preview = book.preview(roles.participant, obligation, destination);
    assert.equal(preview.amount, '10000000');
    assert.deepEqual(preview.destination, destination);
    assert.deepEqual(preview.delivery, { status: 'held', reason: 'no-qualified-rail' });
    book.approve(roles.owner, { ...scope, id: 'exact-share', preview: preview.id, issuedAt: now, expiresAt: now + 10_000 });
    for (const role of ['participant', 'payee', 'fee-payer', 'signer']) book.consent(roles[role], preview.id);
    const { attempt } = book.reserve(roles.operator, preview.id, 'exact-share');
    const began = book.begin(roles.operator, attempt);
    assert.equal(began.state, 'interrupted');
    book.close();
    book = openContributors(options);
    assert.equal(book.inspect(roles.auditor, obligation).state, began.state);
    assert.throws(() => book.begin(roles.operator, attempt), /reserved/);
    const pending = book.recordOutcome(roles['settlement-observer'], { ...scope, attempt, at: now, outcome: 'pending' });
    const held = book.reconcile(roles.operator, attempt, pending);
    assert.equal(held.state, 'pending');
    const fixtureCredit = { ...scope, attempt, outcome: 'received', at: ++now, preview: preview.id, source, destination,
      sourceBefore: '3000000', sourceAfter: '2000000', before: '9', after: '10000009', final: true, spendable: true,
      receipt: 'fixture-contributor-credit', fees: { ...fees, 'arc-execution': '8000' } };
    assert.throws(() => book.recordOutcome(roles['settlement-observer'], { ...fixtureCredit,
      destination: { ...destination, account: 'unreviewed-account' } }), /destination/);
    const checked = book.recordOutcome(roles['settlement-observer'], fixtureCredit);
    const result = book.reconcile(roles.operator, attempt, checked);
    assert.equal(result.state, 'fixture-received');
    assert.equal(result.delivery.reason, preview.delivery.reason);
    assert.throws(() => book.reconcile(roles.operator, attempt, checked), /unresolved/);
    const maxFees = preview.fees.map(({ kind, denomination, max }) => `${kind}=${max} ${denomination}`).join(', ');
    return { title: 'Earned contributor share',
      outcome: `Reviewed ${preview.amount} fixture subunits on ${preview.destination.network}, fee maxima ${maxFees}; ${began.state} persisted on reopen, then ${held.state} → ${result.state}; external delivery is ${result.delivery.status}.`,
      refusal: 'Changed destination, resend after interruption and duplicate settlement were refused.',
      limitation: `Synthetic entitlement, payee and readings only: ${result.delivery.reason}. ${ZERO}` };
  } finally {
    book.close();
  }
}

function externalWallet(directory) {
  const registry = openExternalConsentRegistry(join(directory, 'external.sqlite'));
  try {
    // Disposable synthetic signer stays in memory; no actual wallet or transaction signing API.
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'secp256k1' });
    const proof = text => sign('sha256', Buffer.from(text, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    const a = { owner: {}, creator: {}, walletOwner: {}, feePayer: {}, operator: {}, auditor: {} };
    const policy = { projectId: 'beacon', artifact: 'a'.repeat(64), account: 'local-account-beacon',
      recipient: 'local-recipient-harbor', asset: 'local-asset-token', feePayer: 'local-fee-payer-sponsor',
      publicKey: publicKey.export({ format: 'der', type: 'spki' }).toString('hex'), assetLimit: 2, feeLimit: 2, expiresAt: 3000 };
    let now = 1000;
    const book = registry.openPolicy({ policy, approvedDigest: externalConsentPolicyDigest(registry.id, policy) }, a, () => now);
    const challenge = book.challenge(a.walletOwner, 'fixture-wallet-session', 2000);
    const linkProof = proof(externalLinkText(challenge));
    const linkId = book.link(a.walletOwner, challenge, linkProof);
    assert.throws(() => book.link(a.walletOwner, challenge, linkProof), /unused session challenge/);
    const intent = book.issueGrant(a.owner, { linkId, grantId: 'separate-consent', obligation: 'fixture-action', expiresAt: 2500 });
    assert.throws(() => book.consent(a.walletOwner, intent, linkProof), /invalid local secp256k1/i);
    const altered = { ...intent, recipient: 'local-recipient-other' };
    assert.throws(() => book.consent(a.walletOwner, altered, proof(externalActionText(altered))), /exact approved/);
    book.consent(a.walletOwner, intent, proof(externalActionText(intent)));
    assert.throws(() => book.reserve(a.operator, intent), /separate action consent and fee approval/);
    book.approveFee(a.feePayer, intent);
    assert.equal(book.reserve(a.operator, intent).status, 'reserved');
    const effect = book.dispatch(a.operator, intent);
    assert.deepEqual([effect.units, effect.feeUnits, effect.usdCents], [1, 1, 0]);
    const unacknowledged = book.audit(a.auditor, intent.grantId);
    assert.equal(unacknowledged.status, 'unknown');
    assert.deepEqual(unacknowledged.receipt, effect);
    assert.throws(() => book.dispatch(a.operator, intent), /No unused exact reservation/);
    book.reconcile(a.operator, a.auditor, intent.grantId, effect.receipt);
    const audited = book.audit(a.auditor, intent.grantId);
    assert.equal(audited.status, 'dispatched');
    now = 2500;
    assert.throws(() => book.issueGrant(a.owner, { linkId, grantId: 'stale', obligation: 'fixture-expired', expiresAt: 2900 }),
      /Exact session link expired/);
    return { title: 'External wallet scoped action',
      outcome: `Synthetic session link, exact action consent and independent fee approval yielded ${audited.dispatchedUnits} reconciled fixture action.`,
      refusal: 'Replayed challenge, session proof substituted for action consent, changed recipient, absent fee approval, repeated dispatch and expired link were refused.',
      limitation: `No real wallet, Stellar signer, external verifier compatibility or fee payer proved. ${ZERO}` };
  } finally {
    registry.close();
  }
}

async function portableAchievement(directory) {
  const epoch = Date.UTC(2027, 0, 4);
  const utc = seconds => new Date(epoch + seconds * 1000).toISOString();
  let now = epoch;
  const clock = () => now;
  const identity = openIdentity({ storePath: join(directory, 'achievement.sqlite'), clock });
  let roomHost, loopback;
  try {
    const { projectId, administrator } = identity.host.createProject({ progressKeys: [], itemIds: [] });
    const admin = identity.host.openStaffSession(projectId, administrator.credential).sessionToken;
    const delegate = role => identity.host.openStaffSession(projectId, identity.host.grantRole(projectId, admin, role).credential);
    const jobs = delegate('operator');
    const issuer = delegate('achievement-issuer');
    const verifier = delegate('achievement-verifier');
    const operator = delegate('achievement-operator');
    const roles = { issuerId: issuer.staffId, verifierId: verifier.staffId, operatorId: operator.staffId };
    const content = { version: 'winter.v1', buildId: 'relay-local', gameId: 'relay', definitionVersion: 'relay/1',
      pointsPerUnit: 3, maxUnits: 1 };
    const nullSchema = { type: 'null' };
    let scored = false;
    let pending;
    // First-party one-baton fixture: publish a choice, acknowledge the applied action, then award points.
    roomHost = createRoomHost({ clock, games: [{ projectId, ...content, maxInputAgeMs: 100,
      schemas: { public: { type: 'integer' }, private: nullSchema, choice: { const: 'pass' }, input: nullSchema, events: {} },
      async exchange({ scope }) {
        return ({ version, op, messageId, data }) => {
          let result;
          switch (op) {
            case 'membership': result = { accepted: true }; break;
            case 'advance': result = { events: [] }; break;
            case 'project': result = { public: scored ? 1 : 0, private: null,
              choices: data.authority && !scored ? ['pass'] : [], decisionId: data.authority ? 'baton' : null,
              deadlineMs: data.authority ? epoch + 10_000 : null }; break;
            case 'submit':
              assert.equal(data.choice, 'pass');
              assert.equal(pending, undefined);
              pending = data.submissionId;
              result = { status: 'proposed' };
              break;
            case 'lookup': result = { status: data.submissionId !== pending ? 'unknown' : scored ? 'applied' : 'proposed' }; break;
            case 'checkpoint': result = { checkpointId: `relay:${data.tick}`, tick: data.tick }; break;
            default: assert.fail(op);
          }
          return { version, scope, messageId, result };
        };
      },
    }] });
    loopback = await listenLoopback(roomHost);
    const { creator, matches, operator: seasonOperator } = openSeason({ identity, roomHost, loopback });
    const seasonId = 'winter', eventId = 'relay.final';
    creator.publishContent(projectId, admin, content);
    creator.promoteContent(projectId, admin, content.version);
    creator.createSeason(projectId, admin, { seasonId, opensAtUtc: utc(0), closesAtUtc: utc(20) });
    creator.scheduleEvent(projectId, admin, { seasonId, eventId, opensAtUtc: utc(1), closesAtUtc: utc(10) });
    creator.activateEvent(projectId, admin, eventId);
    const player = identity.players.createGuest(projectId);
    const source = openAchievement({ identity, network: SOURCE_NETWORK });
    const target = openAchievement({ identity, network: TARGET_NETWORK });
    source.configure(projectId, admin, roles);
    const request = { projectId, seasonId, eventId, contentVersion: content.version, buildId: content.buildId,
      gameId: content.gameId, definitionVersion: content.definitionVersion, ...roles, schemaVersion: 1, claim: CLAIM,
      sourceNetwork: SOURCE_NETWORK, targetNetwork: TARGET_NETWORK, expiresAtMs: epoch + 60_000 };
    now = epoch + 2000;
    const match = await matches.create(projectId, jobs.sessionToken, eventId);
    const { client, reply } = await matches.join(match.scope, player.sessionToken);
    const { result: offer } = await match.client.request('offer', {
      seatId: 'runner', memberId: reply.result.memberId, expiresAtMs: now + 1000,
    });
    const { result: authority } = await client.request('claim', { offerId: offer.offerId });
    const { result: projection } = await client.request('snapshot', {});
    const { result: { submissionId } } = await client.request('action', {
      ...authority, revision: projection.revision, key: 'pass', choice: 'pass',
    });
    assert(pending && pending === submissionId, 'The game did not receive this pass.');
    scored = true;
    assert.equal((await roomHost.acknowledge(match.scope, pending, 'applied')).status, 'applied');
    const score = matches.recordScore(match.scope, submissionId, 1);
    assert.deepEqual(score, { status: 'recorded', points: 3 });
    assert.throws(() => source.consent(player.sessionToken, request), { code: 'not_earned' });
    now = epoch + 10_000;
    seasonOperator.completeEvent(projectId, jobs.sessionToken, eventId);
    const consent = source.consent(player.sessionToken, request);
    assert.throws(() => target.reserve(verifier.sessionToken, consent), { code: 'unissued' });
    const badge = source.issue(issuer.sessionToken, consent);
    assert.throws(() => target.reserve(verifier.sessionToken, { ...badge, eventId: 'different-event' }), { code: 'forbidden' });
    assert.throws(() => target.reserve(verifier.sessionToken, { ...badge, funds: 1 }), { code: 'malformed' });
    assert.deepEqual(target.reserve(verifier.sessionToken, badge), { status: 'reserved' });
    const credit = target.credit(operator.sessionToken, badge);
    assert.equal(credit.status, 'credited');
    assert.equal(target.credit(operator.sessionToken, badge).status, 'already_credited');
    assert.deepEqual(identity.players.readPlayer(projectId, player.sessionToken), { revision: 0, progress: {}, inventory: {} });
    return { title: 'Portable game achievement',
      outcome: `A completed local event recorded ${score.points} points; the consented achievement was ${credit.status} once by a separate fixture adapter.`,
      refusal: 'Not-yet-earned, unissued, altered and fund-bearing claims were refused; repeat credit had no effect.',
      limitation: `Source and destination are local adapters, not distinct networks. No transfer, inventory mutation, seat or admin grant. ${ZERO}` };
  } finally {
    try {
      await loopback?.close();
    } finally {
      try {
        await roomHost?.shutdown();
      } finally {
        identity.host.close();
      }
    }
  }
}

export async function run() {
  const directory = mkdtempSync(join(tmpdir(), 'bagle-entry-treasury-'));
  try {
    return [humanLimits(directory), ...reserveRails(directory), externalWallet(directory), await portableAchievement(directory),
      contributorShare(directory), await skillAward(directory)];
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

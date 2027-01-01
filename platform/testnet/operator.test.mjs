import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { authorize, authorizeRecovery, checkScope, pin, preparationGaps } from './authorization.mjs';

const now = Date.parse('2027-01-01T00:00:05.000Z');
function approved() {
  const issuedAt = '2027-01-01T00:00:00.000Z';
  const expiresAt = '2027-01-01T00:05:00.000Z';
  const limits = { runs: 1, assets: { XLM: '9007199254740993' }, fees: '10', usdMicros: '0' };
  const actions = [{ obligation: 'deposit-one', asset: 'XLM', amount: limits.assets.XLM, maxInclusionFee: '3', maxResourceFee: '7',
    minLedger: '300', maxLedger: '310', minTime: String(Date.parse(issuedAt) / 1000), maxTime: String(Date.parse(expiresAt) / 1000) }];
  const review = { issuedAt, expiresAt, limits, actions, operator: 'Shipyard', projectId: 'orbit', exercise: 'sponsor-routes',
    revision: 'a'.repeat(40), network: 'Test SDF Network ; September 2015', protocol: 30,
    rpc: 'https://soroban-testnet.stellar.org', friendbot: 'https://friendbot.stellar.org',
    resetAnchor: { ledger: '300', ledgerHash: 'f'.repeat(64) }, parameterHash: pin(actions), roles: { sponsorA: 'test-role-A' },
    stop: 'STOP', recovery: 'read original', retention: 'one day', disposal: 'delete after reconciliation',
    disclosure: 'redacted', rightsReview: 'test only' };
  const prepared = { reviewHash: pin(review), intents: actions, blockers: [] };
  const url = 'https://github.com/brianzilla/orbit/issues/140#issuecomment-123';
  const decision = { id: 'once', owner: 'brianzilla', operator: review.operator, exercise: review.exercise, revision: review.revision,
    issuedAt, expiresAt, limits, reviewHash: pin(review), preparedHash: pin(prepared), enabled: ['deposit-one'],
    phases: ['dispatch', 'observe'], url, consents: { sponsorA: { account: review.roles.sponsorA, source: url,
      expiresAt, reviewHash: pin(review), principal: 'brianzilla' } } };
  const trusted = pin(decision);
  const grant = { ...decision, decisionUrl: url, decisionHash: trusted };
  return { review, prepared, grant, decision, trusted };
}

test('an independent decision cannot follow a replacement package, operator, role or grant', () => {
  for (const alter of [
    f => { f.review.exercise = 'shared-fleet'; }, f => { f.review.roles.sponsorA = 'test-role-B'; },
    f => { f.review.resetAnchor.ledger = '301'; }, f => { f.prepared.intents[0].amount = '1'; },
    f => { f.grant.operator = 'self'; }, f => { f.grant.id = 'again'; }, f => { f.trusted = undefined; },
    f => { f.decision.consents = {}; f.grant.decisionHash = pin(f.decision); },
    f => {
      f.grant.expiresAt = f.decision.expiresAt = '2027-01-01T00:02:00.000Z';
      f.trusted = f.grant.decisionHash = pin(f.decision);
    },
  ]) {
    const f = approved();
    const authorizeRun = () => authorize(f.review, f.prepared, f.grant, f.decision, f.trusted, 'dispatch', now);
    assert.equal(authorizeRun().id, 'once');
    alter(f);
    assert.throws(authorizeRun, { code: /conflict|held/ });
  }
});

test('even a pinned decision needs current role consent, supported phases and unexpired scope', () => {
  for (const alter of [d => delete d.consents.sponsorA, d => { d.consents.sponsorA.account = 'other'; },
    d => { d.phases = ['dispatch']; }, d => { d.phases = ['observe']; }, d => { d.consents.sponsorA.expiresAt = d.issuedAt; }]) {
    const { review, prepared, grant, decision } = approved();
    alter(decision);
    grant.decisionHash = pin(decision);
    assert.throws(() => authorize(review, prepared, grant, decision, grant.decisionHash, 'dispatch', now), { code: 'held' });
  }
  const { review, prepared, grant, decision, trusted } = approved();
  assert.throws(() => authorize(review, prepared, grant, decision, trusted, 'dispatch', Date.parse(grant.expiresAt)), { code: 'held' });
});

test('a one-unit overrun, mainnet, changed endpoint or duplicate obligation is refused before preparation', () => {
  for (const change of [r => { r.actions[0].amount = '9007199254740994'; }, r => { r.actions[0].maxResourceFee = '8'; },
    r => { r.limits.usdMicros = '1'; }, r => { r.network = 'Public Global Stellar Network ; September 2015'; },
    r => { r.actions[0].minLedger = '1400'; r.actions[0].maxLedger = '1410'; },
    r => { r.rpc = 'https://unreviewed.invalid'; }, r => { r.actions.push({ ...r.actions[0], amount: '0', maxInclusionFee: '0', maxResourceFee: '0' }); }]) {
    const { review } = approved();
    checkScope(review);
    change(review);
    review.parameterHash = pin(review.actions);
    assert.throws(() => checkScope(review), { code: 'conflict' });
  }
});

test('a grant consumes one run, not the entire cumulative project allocation', () => {
  const { review, prepared, grant, decision } = approved();
  review.limits = { ...review.limits, runs: 2, fees: '20' };
  checkScope(review);
  decision.reviewHash = grant.reviewHash = decision.consents.sponsorA.reviewHash = prepared.reviewHash = pin(review);
  decision.preparedHash = grant.preparedHash = pin(prepared);
  grant.decisionHash = pin(decision);
  assert.equal(authorize(review, prepared, grant, decision, grant.decisionHash, 'dispatch', now).limits.runs, 1);
  grant.limits.runs = 2;
  grant.decisionHash = pin(decision);
  assert.throws(() => authorize(review, prepared, grant, decision, grant.decisionHash, 'dispatch', now), { code: 'conflict' });
});

test('non-routing preparation cannot imply readiness without independent consent, runtime and fee pins', () => {
  const { review } = approved();
  review.exercise = 'shared-fleet';
  const missing = preparationGaps(review);
  assert.ok(missing.includes('role identities and independent consent pins'));
  assert.ok(missing.includes('executable, lock and contract pins'));
  review.limits.fees = '9';
  assert.throws(() => preparationGaps(review), { code: 'conflict' });
});

test('a recovery grant allows original readback only and cannot re-enable the expired grant', () => {
  const { review, prepared, grant, decision, trusted } = approved();
  const later = Date.parse(grant.expiresAt) + 1;
  const read = { owner: decision.owner, operator: review.operator, phase: 'observe', grantId: grant.id, url: decision.url,
    reviewHash: pin(review), preparedHash: pin(prepared), issuedAt: grant.expiresAt, expiresAt: '2027-01-01T00:10:00.000Z' };
  const verify = () => authorizeRecovery(review, prepared, grant, read, pin(read), later);
  assert.equal(verify().id, grant.id);
  const audit = () => authorizeRecovery(review, prepared, grant, read, pin(read), later, 'audit');
  assert.throws(audit, { code: 'conflict' });
  read.phase = 'audit';
  assert.equal(audit().id, grant.id);
  assert.throws(verify, { code: 'conflict' });
  assert.throws(() => authorize(review, prepared, grant, decision, trusted, 'dispatch', later), { code: 'held' });
  read.phase = 'dispatch';
  assert.throws(verify, { code: 'conflict' });
  read.phase = 'observe';
  read.grantId = 'replacement';
  assert.throws(verify, { code: 'conflict' });
});

test('CLI has no default network action and does not echo malformed private inputs', () => {
  const cli = fileURLToPath(new URL('./operator.mjs', import.meta.url));
  for (const args of [[], ['dispatch', 'sensitive-path', 'untrusted'], ['--network', 'public', 'a'.repeat(64)]]) {
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 1);
    assert.equal(result.stdout.trim(), '{"status":"conflict"}');
    assert.ok(!result.stderr.includes('sensitive-path'));
  }
});

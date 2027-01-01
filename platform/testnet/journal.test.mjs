import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openJournal, readEvidence, readJournal } from './journal.mjs';

const now = Date.parse('2027-01-01T12:00:00.000Z');
const iso = value => new Date(value).toISOString();
const seconds = value => String(Math.floor(value / 1000));
const hash = character => character.repeat(64);
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const ceiling = (runs = 4, asset = '100', fees = '10') => ({ runs, assets: { XLM: asset }, fees, usdMicros: '0' });
const denied = (fn, code) => assert.throws(fn, { name: 'JournalError', code });

function approval(id, obligations, options = {}) {
  const review = {
    exercise: 'sponsor-routes', projectId: 'demo-project', network: 'Test SDF Network ; September 2015',
    resetAnchor: { ledger: '100', ledgerHash: hash('a') }, roles: { sponsor: 'GSponsor', treasury: 'GTreasury' },
    issuedAt: iso(now - 1000), expiresAt: iso(now + 7_200_000), limits: ceiling(),
    actions: obligations.map(obligation => ({
      obligation, kind: 'deposit', signer: 'GSponsor', feePayer: 'GSponsor', recipient: 'GTreasury', asset: 'XLM',
      amount: '30', maxInclusionFee: '2', maxResourceFee: '1', minLedger: '101', maxLedger: '200',
      minTime: seconds(now - 1000), maxTime: seconds(now + 7_200_000), intent: {}, ...options.action,
    })), ...options.review,
  };
  const grant = { id, reviewHash: digest(review), preparedHash: hash('b'), expiresAt: review.expiresAt, limits: { ...review.limits, runs: 1 }, ...options.grant };
  return [review, grant];
}

function evidence(review, action, transactionHash, overrides = {}) {
  return {
    network: review.network, resetAnchor: review.resetAnchor, outcome: 'applied', transactionHash,
    signer: action.signer, feePayer: action.feePayer, recipient: action.recipient, asset: action.asset,
    amount: action.amount, fees: '1', evidenceDigest: hash('c'), ledger: '133', ledgerHash: hash('d'),
    ledgerTime: seconds(now), ...overrides,
  };
}

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'bagle-journal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'journal.sqlite');
}

function usingJournal(path, run) {
  const journal = openJournal(path);
  try { return run(journal); } finally { journal.close(); }
}

test('reservation is bound to the exact approved review, limits and identity', t => {
  usingJournal(workspace(t), journal => {
    const [review, grant] = approval('grant-a', ['deposit']);
    denied(() => journal.reserve({ ...review, network: 'other network' }, grant, now), 'conflict');
    denied(() => journal.reserve({ ...review, resetAnchor: { ledger: '100', ledgerHash: hash('e') } }, grant, now), 'conflict');
    denied(() => journal.reserve({ ...review, actions: [{ ...review.actions[0], amount: '31' }] }, grant, now), 'conflict');
    denied(() => journal.reserve(...approval('grant-a', ['deposit'], { action: { signer: 'GOther' } }), now), 'conflict');
    denied(() => journal.reserve(...approval('grant-a', ['deposit'], { grant: { limits: ceiling(1, '29') } }), now), 'conflict');
    denied(() => journal.reserve(...approval('grant-a', ['deposit'], { grant: { limits: ceiling(1, '100', '2') } }), now), 'conflict');
    denied(() => journal.reserve(...approval('grant-a', ['deposit'], { grant: { expiresAt: iso(now - 1) } }), now), 'held');
    assert.equal(journal.read(grant.id), null);
    journal.reserve(review, grant, now);
    assert.equal(journal.read(grant.id).records[0].state, 'reserved');
    denied(() => journal.reserve(review, grant, now), 'conflict');
    denied(() => journal.reserve(...approval('grant-b', ['deposit'], { review: { exercise: 'another-lane' } }), now), 'conflict');
    denied(() => journal.reserve(...approval('grant-b', ['other'], { review: { projectId: 'other-project' } }), now), 'conflict');
    denied(() => journal.reserve(...approval('grant-b', ['other'], { review: { limits: ceiling(5, '101') } }), now), 'conflict');
  });
});

test('unknown survives closing the dispatcher and fences sign and send until matching settlement', t => {
  const path = workspace(t);
  const [review, grant] = approval('grant-a', ['deposit', 'release']);
  const [otherReview, otherGrant] = approval('grant-b', ['second-run']);
  const original = hash('1');
  usingJournal(path, journal => {
    journal.reserve(review, grant, now);
    journal.retain(grant.id, 'authorization', hash('e'));
    journal.reserve(otherReview, otherGrant, now);
    journal.retain(otherGrant.id, 'authorization', hash('f'));
    denied(() => journal.claim(grant.id, 'release', hash('2'), now), 'held');
    journal.claim(grant.id, 'deposit', original, now);
    usingJournal(path, foreign => denied(() => foreign.check(grant.id, 'deposit', now), 'held'));
    journal.check(grant.id, 'deposit', now);
    denied(() => journal.check(grant.id, 'deposit', now), 'held');
  });
  usingJournal(path, journal => {
    const [record] = journal.read(grant.id).records;
    assert.deepEqual([record.state, record.expectedHash, record.sendAuthorizedAt], ['unknown', original, now]);
    denied(() => journal.claim(grant.id, 'deposit', original, now), 'held');
    denied(() => journal.check(grant.id, 'deposit', now), 'held');
    denied(() => journal.claim(otherGrant.id, 'second-run', hash('2'), now), 'held');
    denied(() => journal.reserve(...approval('grant-c', ['new-run']), now), 'held');
    const included = evidence(review, review.actions[0], original);
    for (const patch of [
      { transactionHash: hash('2') }, { recipient: 'GOther' }, { fees: '4' }, { amount: '31' }, { ledger: '201' },
      { network: 'other-network' }, { resetAnchor: { ledger: '100', ledgerHash: hash('e') } },
      { outcome: 'not-applied', amount: '0', fees: '0' }, { outcome: 'applied', ledgerHash: 'unverified' },
    ]) denied(() => journal.settle(grant.id, 'deposit', { ...included, ...patch }, now), 'conflict');
    assert.equal(journal.read(grant.id).records[0].state, 'unknown');
    assert.equal(journal.settle(grant.id, 'deposit', included, now).state, 'applied');
    assert.deepEqual(journal.settle(grant.id, 'deposit', included, now).settlement, {
      ...included, grantId: grant.id, reviewHash: grant.reviewHash, preparedHash: grant.preparedHash,
    });
    denied(() => journal.settle(grant.id, 'deposit', { ...included, ledgerHash: hash('e') }, now), 'conflict');
    denied(() => journal.claim(grant.id, 'release', original, now), 'conflict');
    journal.claim(grant.id, 'release', hash('2'), now);
    assert.equal(journal.read(grant.id).records[1].state, 'unknown');
  });
});

test('stop between reservation and claim or claim and send survives reopening and permits readback only', t => {
  const path = workspace(t);
  const [review, grant] = approval('grant-a', ['deposit', 'follow-up']);
  usingJournal(path, journal => {
    journal.reserve(review, grant, now);
    journal.retain(grant.id, 'authorization', hash('e'));
    journal.claim(grant.id, 'deposit', hash('1'), now);
    usingJournal(path, another => another.stop());
    denied(() => journal.check(grant.id, 'deposit', now), 'held');
    denied(() => journal.claim(grant.id, 'follow-up', hash('2'), now), 'held');
  });
  usingJournal(path, journal => {
    const read = journal.read(grant.id);
    assert.equal(read.stopped, true);
    assert.deepEqual(read.records.map(record => record.state), ['unknown', 'canceled']);
    denied(() => journal.reserve(...approval('grant-b', ['another']), now), 'held');
    const missing = evidence(review, review.actions[0], hash('1'), { outcome: 'not-applied', amount: '0', fees: '0', ledger: '201' });
    assert.equal(journal.settle(grant.id, 'deposit', missing, now).state, 'not-applied');
  });
});

test('expiry is rechecked between phases, with a one-hour limit after the first claim', t => {
  usingJournal(workspace(t), journal => {
    const [review, grant] = approval('grant-a', ['deposit'], { grant: { expiresAt: iso(now + 1000) } });
    journal.reserve(review, grant, now);
    journal.retain(grant.id, 'authorization', hash('e'));
    denied(() => journal.claim(grant.id, 'deposit', hash('1'), now + 1000), 'held');
    const [shortReview, shortGrant] = approval('grant-short', ['short-deposit'], { grant: { expiresAt: iso(now + 2000) } });
    journal.reserve(shortReview, shortGrant, now + 1000);
    journal.retain(shortGrant.id, 'authorization', hash('f'));
    journal.claim(shortGrant.id, 'short-deposit', hash('1'), now + 1000);
    denied(() => journal.check(shortGrant.id, 'short-deposit', now + 2000), 'held');
    const absent = evidence(shortReview, shortReview.actions[0], hash('1'), {
      outcome: 'not-applied', amount: '0', fees: '0', ledger: '201', ledgerTime: seconds(now + 2000),
    });
    journal.settle(shortGrant.id, 'short-deposit', absent, now + 2000);
    const [lateReview, lateGrant] = approval('grant-b', ['other-deposit', 'follow-up']);
    journal.reserve(lateReview, lateGrant, now + 2000);
    journal.retain(lateGrant.id, 'authorization', hash('f'));
    journal.claim(lateGrant.id, 'other-deposit', hash('2'), now + 2000);
    denied(() => journal.check(lateGrant.id, 'other-deposit', now + 3_602_000), 'held');
    assert.equal(journal.read(lateGrant.id).records[0].sendAuthorizedAt, null);
  });
});

test('failed inclusion spends actual fees, releases reserved principal and cancels dependent work', t => {
  usingJournal(workspace(t), journal => {
    const limits = ceiling(3, '60', '6');
    const [review, grant] = approval('grant-a', ['deposit', 'follow-up'], { review: { limits } });
    journal.reserve(review, grant, now);
    journal.retain(grant.id, 'authorization', hash('e'));
    denied(() => journal.reserve(...approval('grant-b', ['other'], { review: { limits } }), now), 'held');
    journal.claim(grant.id, 'deposit', hash('1'), now);
    journal.check(grant.id, 'deposit', now);
    const failed = evidence(review, review.actions[0], hash('1'), { outcome: 'failed', amount: '0', fees: '1' });
    journal.settle(grant.id, 'deposit', failed, now);
    assert.deepEqual(journal.read(grant.id).records.map(record => record.state), ['failed', 'canceled']);
    denied(() => journal.reserve(...approval('grant-b', ['other', 'next'], { review: { limits } }), now), 'held');
    journal.reserve(...approval('grant-b', ['other', 'next'], { review: { limits }, action: { maxResourceFee: '0' } }), now);
    denied(() => journal.reserve(...approval('grant-c', ['new'], { review: { limits } }), now), 'held');
  });
});

test('principal limits use exact units above the safe JavaScript number range', t => {
  usingJournal(workspace(t), journal => {
    const limits = ceiling(2, '9007199254740992');
    const options = { review: { limits }, action: { amount: '9007199254740991' } };
    journal.reserve(...approval('grant-a', ['deposit'], options), now);
    denied(() => journal.reserve(...approval('grant-b', ['other'], { review: { limits }, action: { amount: '2' } }), now), 'held');
    journal.reserve(...approval('grant-b', ['other'], { review: { limits }, action: { amount: '1' } }), now);
  });
});

test('Friendbot receipt is independently bound before learning the originally unknown hash', t => {
  usingJournal(workspace(t), journal => {
    const [review, grant] = approval('grant-a', ['fund', 'deposit']);
    Object.assign(review.actions[0], {
      kind: 'fund', signer: null, feePayer: null, recipient: 'GSponsor', maxInclusionFee: '0', maxResourceFee: '0',
    });
    grant.reviewHash = digest(review);
    journal.reserve(review, grant, now);
    journal.retain(grant.id, 'authorization', hash('e'));
    denied(() => journal.claim(grant.id, 'fund', hash('1'), now), 'conflict');
    journal.claim(grant.id, 'fund', null, now);
    journal.check(grant.id, 'fund', now);
    const reported = evidence(review, review.actions[0], hash('1'));
    denied(() => journal.settle(grant.id, 'fund', { ...reported, recipient: 'GTreasury' }, now), 'conflict');
    denied(() => journal.settle(grant.id, 'fund', { ...reported, transactionHash: null }, now), 'conflict');
    journal.settle(grant.id, 'fund', reported, now);
    denied(() => journal.claim(grant.id, 'deposit', hash('1'), now), 'conflict');
    journal.claim(grant.id, 'deposit', hash('2'), now);
  });
});

test('confirmed failed Friendbot releases project exposure but keeps the independent service fee', t => {
  usingJournal(workspace(t), journal => {
    const limits = ceiling(2, '60', '3');
    const [review, grant] = approval('grant-a', ['fund', 'dependent'], { review: { limits } });
    Object.assign(review.actions[0], {
      kind: 'fund', signer: null, feePayer: null, recipient: 'GSponsor', maxInclusionFee: '0', maxResourceFee: '0',
    });
    grant.reviewHash = digest(review);
    journal.reserve(review, grant, now);
    journal.retain(grant.id, 'authorization', hash('e'));
    journal.claim(grant.id, 'fund', null, now);
    journal.check(grant.id, 'fund', now);
    const reported = evidence(review, review.actions[0], hash('1'), { outcome: 'failed', fees: '100' });
    denied(() => journal.settle(grant.id, 'fund', reported, now), 'conflict');
    const settled = journal.settle(grant.id, 'fund', { ...reported, amount: '0' }, now);
    assert.equal(settled.settlement.fees, '100');
    assert.deepEqual(journal.read(grant.id).records.map(record => record.state), ['failed', 'canceled']);
    journal.reserve(...approval('grant-b', ['other'], { review: { limits }, action: { amount: '60' } }), now);
  });
});

test('audit reopens the original evidence atomically retained at each operation boundary', t => {
  const path = workspace(t);
  assert.equal(readJournal(path, 'grant-a'), null);
  assert.equal(readEvidence(path, 'grant-a', 'opening'), undefined);
  assert.equal(existsSync(path), false);
  const [review, grant] = approval('grant-a', ['deploy', 'deposit']);
  review.actions[0].kind = 'deploy';
  grant.reviewHash = digest(review);
  const payloads = { opening: { ledger: '144', label: 'pooled €' }, closing: { ledger: '176', entries: [] }, cut: { counts: ['1', '0'] } };
  const pins = { authorization: hash('a'), ...Object.fromEntries(Object.entries(payloads).map(([kind, value]) => [kind, digest(value)])) };
  usingJournal(path, journal => {
    journal.reserve(review, grant, now);
    denied(() => journal.claim(grant.id, 'deploy', hash('1'), now), 'held');
    denied(() => journal.retain(grant.id, 'authorization', pins.authorization, payloads.opening), 'conflict');
    journal.retain(grant.id, 'authorization', pins.authorization);
    denied(() => journal.retain(grant.id, 'opening', pins.opening, payloads.opening), 'held');
    journal.claim(grant.id, 'deploy', hash('1'), now);
    journal.check(grant.id, 'deploy', now);
    journal.settle(grant.id, 'deploy', evidence(review, review.actions[0], hash('1')), now);
    denied(() => journal.claim(grant.id, 'deposit', hash('2'), now), 'held');
    denied(() => journal.retain(grant.id, 'opening', pins.opening, { ledger: '145' }), 'conflict');
    denied(() => journal.retain(grant.id, 'opening', pins.opening), 'conflict');
    assert.equal(journal.evidence(grant.id, 'opening'), undefined);
    assert.equal(journal.read(grant.id).pins.opening, undefined);
    journal.retain(grant.id, 'opening', pins.opening, payloads.opening);
    denied(() => journal.retain(grant.id, 'closing', pins.closing, payloads.closing), 'held');
    denied(() => journal.retain(grant.id, 'cut', pins.cut, payloads.cut), 'held');
    journal.claim(grant.id, 'deposit', hash('2'), now);
    journal.check(grant.id, 'deposit', now);
    journal.settle(grant.id, 'deposit', evidence(review, review.actions[1], hash('2')), now);
    journal.stop();
    journal.retain(grant.id, 'closing', pins.closing, payloads.closing);
    journal.retain(grant.id, 'cut', pins.cut, payloads.cut);
  });
  const original = readFileSync(path);
  const audit = readJournal(path, grant.id);
  assert.equal(readJournal(path, 'missing'), null);
  assert.deepEqual(audit.pins, pins);
  for (const [kind, payload] of Object.entries(payloads)) assert.deepEqual(readEvidence(path, grant.id, kind), payload);
  assert.deepEqual(readFileSync(path), original);
  for (const row of audit.records) {
    assert.deepEqual([row.settlement.grantId, row.settlement.reviewHash, row.settlement.preparedHash],
      [grant.id, grant.reviewHash, grant.preparedHash]);
  }
  usingJournal(path, journal => {
    assert.equal(journal.retain(grant.id, 'authorization', pins.authorization), pins.authorization);
    denied(() => journal.retain(grant.id, 'authorization', hash('f')), 'conflict');
    for (const [kind, payload] of Object.entries(payloads)) {
      assert.deepEqual(journal.evidence(grant.id, kind), payload);
      assert.equal(journal.retain(grant.id, kind, pins[kind], payload), pins[kind]);
      const replacement = { ledger: '200' };
      denied(() => journal.retain(grant.id, kind, digest(replacement), replacement), 'conflict');
    }
  });

  const db = new DatabaseSync(path);
  try {
    db.prepare("UPDATE testnet_pin SET payload = ? WHERE grant_id = ? AND kind = 'opening'").run('{}', grant.id);
  } finally {
    db.close();
  }
  denied(() => readEvidence(path, grant.id, 'opening'), 'conflict');
  usingJournal(path, journal => denied(() => journal.evidence(grant.id, 'opening'), 'conflict'));
});

test('competing processes cannot both consume the last project run', async t => {
  const path = workspace(t);
  usingJournal(path, () => {});
  const script = `
    process.once('message', async input => {
      const { openJournal } = await import(input.moduleUrl);
      const journal = openJournal(input.path);
      process.once('message', () => {
        let result = 'reserved';
        try {
          journal.reserve(...input.approval, input.now);
        } catch (error) {
          result = error.code ?? 'unexpected';
        } finally {
          journal.close();
        }
        process.send(result, () => process.disconnect());
      });
      process.send('ready');
    });
  `;
  const contenders = ['grant-a', 'grant-b'].map(id => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
    const { promise: started, resolve: ready, reject: failReady } = Promise.withResolvers();
    const finished = new Promise((resolve, reject) => {
      let result;
      child.on('message', message => { if (message === 'ready') ready(); else result = message; });
      child.on('error', error => { failReady(error); reject(error); });
      child.on('exit', code => {
        if (code === 0 && result !== undefined) resolve(result);
        else {
          const error = new Error(`journal race child exited ${code} without a result`);
          failReady(error);
          reject(error);
        }
      });
    });
    child.send({
      moduleUrl: new URL('./journal.mjs', import.meta.url).href, path, now,
      approval: approval(id, [id], { review: { limits: ceiling(1) } }),
    });
    return { child, started, finished };
  });
  const results = Promise.all(contenders.map(({ finished }) => finished));
  try {
    await Promise.race([Promise.all(contenders.map(({ started }) => started)), results]);
    for (const { child } of contenders) child.send('reserve');
    assert.deepEqual((await results).sort(), ['held', 'reserved']);
  } finally {
    for (const { child } of contenders) if (child.connected) child.kill();
  }
  usingJournal(path, journal => {
    const reservations = [journal.read('grant-a'), journal.read('grant-b')].filter(Boolean);
    assert.equal(reservations.length, 1);
    assert.equal(reservations[0].records[0].state, 'reserved');
    const renewed = approval('grant-c', ['later'], {
      review: { limits: ceiling(1), expiresAt: iso(now + 14_400_000) },
      action: { maxTime: seconds(now + 14_400_000) },
    });
    denied(() => journal.reserve(...renewed, now + 7_200_000), 'held');
  });
});

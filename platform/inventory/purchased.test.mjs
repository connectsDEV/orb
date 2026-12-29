import assert from 'node:assert/strict';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import { deployment, participants, rpcTransaction } from '../../kit/ledger-fixture.mjs';
import { verdictEventSchema, verdictProfile } from '../../kit/products.mjs';
import { Networks, StrKey, ordinaryRecord, signed } from '../checkout/fixture.mjs';
import { openIdentity } from '../identity/index.mjs';
import { openPurchasedInventory } from './index.mjs';

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'bagle-purchased-inventory-'));
  const parties = participants();
  const { pins, payer } = parties;
  const installed = deployment(parties);
  const events = [{ id: 'ballot', version: 1, schema: verdictEventSchema }];
  const observations = new Map();
  const reads = [];
  const principals = new Map();
  const buyerParticipants = new Map();
  const storePath = join(directory, 'identity.sqlite');
  const backupPath = join(directory, 'identity-backup.sqlite');
  const opened = new Set();
  let now = 1_000;
  let fixtureReads = 0;

  function identity() { return openIdentity({ storePath, clock: () => now * 1_000 }); }
  function open(identityStore = identity(), bindings = buyerParticipants) {
    const { host, players } = identityStore;
    const { checkout, bindCosmetic } = openPurchasedInventory({
      identityHost: host, buyerParticipants: bindings, checkoutOptions: {
        directory, principals, clock: () => now,
        fixtureRead({ projectId, buildId, method, params }) {
          fixtureReads++;
          switch (method) {
            case 'getNetwork': return { passphrase: Networks.TESTNET };
            case 'getHealth': return { status: 'healthy' };
            case 'getLatestLedger': return { id: 'dd'.repeat(32), sequence: 15, closeTime: now };
            case 'getLedgerEntries': return installed.ledgerEntries(params.keys);
            case 'getTransaction': {
              if (params.hash === pins.deployHash) return rpcTransaction(installed.record);
              reads.push({ projectId, buildId, hash: params.hash });
              return observations.get(params.hash) ?? { status: 'NOT_FOUND' };
            }
            default: assert.fail(`Unexpected fixture method ${method}; no dispatch is allowed`);
          }
        },
      },
    });
    const store = { host, players, checkout, bindCosmetic, async close() {
      await checkout.close();
      host.close();
      opened.delete(store);
    } };
    opened.add(store);
    return store;
  }
  t.after(async () => {
    try { await Promise.all([...opened].map(store => store.close())); }
    finally { await rm(directory, { recursive: true, force: true }); }
  });

  const identityStore = identity();
  const { host, players } = identityStore;
  function provision() {
    const { projectId } = host.createProject({ progressKeys: ['visits'], itemIds: ['lantern'] });
    const guest = players.createGuest(projectId);
    const otherGuest = players.createGuest(projectId);
    const members = { owner: ['owner', null], creator: ['creator', null], operator: ['operator', null],
      author: ['payee', pins.author], artist: ['payee', pins.artist], buyer: ['buyer', payer.publicKey()],
      otherBuyer: ['buyer', StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 93))],
      sponsor: ['sponsor', StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 91))] };
    const actors = Object.fromEntries(Object.entries(members).map(([principalId, [role, address]]) => {
      const credential = {};
      principals.set(credential, { principalId, projectId, role, address });
      return [principalId, credential];
    }));
    buyerParticipants.set(actors.buyer, guest.participantId);
    buyerParticipants.set(actors.otherBuyer, otherGuest.participantId);
    return { projectId, guest, otherGuest, actors };
  }
  const primary = provision();
  const other = provision();
  const free = players.createGuest(primary.projectId);
  const store = open(identityStore);
  const recipients = [{ address: pins.author, stroops: '30000' }, { address: pins.artist, stroops: '25000' }];
  function configure({ projectId, actors }, version = 1, proven = false, itemId = 'lantern') {
    const buildId = proven ? 'certification' : 'reviewed';
    store.checkout.pinRelease(actors.owner, { projectId, buildId, buildDigest: 'a4'.repeat(32),
      release: pins, maxPriceStroops: '150000', maxFeeStroops: 200, aggregateFeeStroops: 1_000,
      expiresAt: 1_400, events: proven ? events : [] });
    const key = { projectId, buildId, productId: proven ? 'certificate' : itemId, version };
    const terms = store.checkout.pinProduct(actors.creator, key, proven ? {
      kind: 'proven', profile: verdictProfile, event: { id: 'ballot', version: 1 },
      recipients: [{ address: pins.author, stroops: '80000' }, { address: pins.artist, stroops: '20000' }],
    } : { kind: 'ordinary', recipients });
    store.checkout.acceptSplit(actors.author, key, terms.pin);
    store.checkout.acceptSplit(actors.artist, key, terms.pin);
    return { key, terms };
  }
  const { key, terms } = configure(primary);
  const cosmetic = store.bindCosmetic(primary.actors.creator, key);
  return { ...primary, store, other, free, open, key, terms, cosmetic, recipients, configure, observations, reads,
    backupPath, restoreIdentity: () => copyFile(backupPath, storePath),
    advance(seconds) { now += seconds; },
    fixtureReads: () => fixtureReads,
    async raceFulfillment(orderId, purchaseNumber, ...sessions) {
      const barrier = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
      const gate = new Int32Array(barrier);
      const workers = sessions.map(sessionToken => {
        const worker = new Worker(new URL('./fulfill-worker.mjs', import.meta.url), { workerData: {
          barrier, storePath, directory, now, principals, buyerParticipants, creator: primary.actors.creator,
          key, sessionToken, orderId, purchaseNumber,
        } });
        const ready = Promise.withResolvers();
        let result;
        worker.on('message', message => {
          if (message.ready) ready.resolve();
          else result = message.result;
        });
        const completed = new Promise((resolve, reject) => {
          worker.once('error', reject);
          worker.once('exit', code => {
            if (code === 0 && result) resolve(result);
            else reject(new Error(`Fulfillment worker exited before returning a result (${code}).`));
          });
        });
        return { worker, ready: Promise.race([ready.promise, completed]), completed };
      });
      const outcomes = Promise.all(workers.map(({ completed }) => completed));
      try {
        await Promise.race([Promise.all(workers.map(({ ready }) => ready)), outcomes]);
        Atomics.store(gate, 0, 1);
        Atomics.notify(gate, 0);
        return await outcomes;
      } finally {
        await Promise.all(workers.map(({ worker }) => worker.terminate()));
      }
    },
    async prepare(purchaseNumber, sequence, sessionToken = primary.guest.sessionToken) {
      const { quote } = await cosmetic.prepare(sessionToken, primary.actors.buyer, purchaseNumber,
        { sequence, feeStroops: 200 });
      return { quote, signedXdr: signed(quote, payer) }; // Existing #115 offline fixture key only.
    },
  };
}

const approve = (f, quote) => f.store.checkout.approve(f.actors.buyer, f.key, quote.orderId, quote.digest);
const execute = (f, quote, signedXdr, store = f.store) =>
  store.checkout.execute(f.actors.operator, f.key, quote.orderId, { resume: null, signedXdr });

test('two separately approved ordinary orders survive exit and reconcile once each across simultaneous sessions', async t => {
  const f = await fixture(t);
  const { store, projectId, actors, guest, key, cosmetic, observations, reads } = f;
  const { players, host } = store;
  host.savePlayer(projectId, f.free.sessionToken, 0, { progress: { visits: 1 }, inventory: {} });
  assert.deepEqual(players.readPlayer(projectId, f.free.sessionToken), {
    revision: 1, progress: { visits: 1 }, inventory: {},
  });

  const first = await f.prepare('1', '10');
  const second = await f.prepare('2', '11');
  const { quote: a } = first;
  const { quote: b } = second;
  assert.notEqual(a.orderId, b.orderId);
  assert.notEqual(a.hash, b.hash);
  assert.notEqual(a.context, b.context);
  for (const quote of [a, b]) {
    assert.equal(quote.priceStroops, '55000');
    assert.equal(quote.networkPassphrase, Networks.TESTNET);
    assert.deepEqual(quote.recipients, f.recipients);
  }
  assert.throws(() => store.checkout.approve(actors.buyer, key, b.orderId, a.digest), /exact quote/);
  await assert.rejects(execute(f, b, second.signedXdr), /unused/);
  approve(f, a);
  approve(f, b);

  assert.equal((await execute(f, a, first.signedXdr)).status, 'unconfirmed');
  assert.deepEqual(cosmetic.fulfill(guest.sessionToken, a.orderId, '1'), {
    orderId: a.orderId, status: 'unconfirmed', evidence: 'unaudited-offline-fixture',
  });
  assert.deepEqual(players.readPlayer(projectId, guest.sessionToken).inventory, {});
  assert.equal(host.inventoryGrant(projectId, guest.sessionToken, 'purchase', a.orderId), null);

  f.advance(1);
  observations.set(b.hash, ordinaryRecord(b, second.signedXdr));
  assert.equal((await execute(f, b, second.signedXdr)).status, 'confirmed');
  assert.equal(cosmetic.fulfill(guest.sessionToken, b.orderId, '2').status, 'granted');
  assert.deepEqual(players.readPlayer(projectId, guest.sessionToken).inventory, { lantern: 1 });
  const recovery = players.prepareRecoveryCode(projectId, guest.sessionToken, 'link-new-account').recoveryCode;
  const linked = players.linkGuest(projectId, guest.sessionToken, {
    consent: 'link-guest', target: 'new-account', replacementCode: recovery,
  });
  await store.close();

  // Restart after expiry: status/receipt lookup remains available, but a resend does not.
  f.advance(181);
  const firstStore = f.open();
  const secondStore = f.open();
  const otherSession = secondStore.players.openAccountSession(projectId, recovery, 'open-account-session');
  assert.notEqual(otherSession.sessionToken, linked.sessionToken);
  assert.equal(otherSession.participantId, guest.participantId);
  const one = firstStore.bindCosmetic(actors.creator, key);
  const two = secondStore.bindCosmetic(actors.creator, key);
  const reconcile = (target, orderId) => target.checkout.reconcile(actors.operator, key, orderId, null);
  assert.deepEqual(firstStore.players.readPlayer(projectId, linked.sessionToken).inventory, { lantern: 1 });
  assert.equal((await reconcile(firstStore, a.orderId)).status, 'unconfirmed');
  assert.equal(one.fulfill(linked.sessionToken, a.orderId, '1').status, 'unconfirmed');
  observations.set(a.hash, ordinaryRecord(a, first.signedXdr));
  const recovered = await reconcile(firstStore, a.orderId);
  assert.equal(recovered.status, 'confirmed');
  assert.equal(recovered.entitlement.fixtureReceipt, a.hash);
  assert.equal(recovered.entitlement.ledgerInclusion, 'not checked');
  assert.equal(firstStore.host.inventoryGrant(projectId, linked.sessionToken, 'purchase', a.orderId), null);
  const race = await f.raceFulfillment(a.orderId, '1', linked.sessionToken, otherSession.sessionToken);
  assert.deepEqual(race.map(result => result.status).sort(), ['duplicate', 'granted']);

  // Successful reconciliation and fulfillment retries need no new payment observation or execute.
  const observedBeforeRetries = f.fixtureReads();
  for (const [purchaseNumber, { quote, signedXdr }, revision] of [['1', first, 2], ['2', second, 1]]) {
    const result = await reconcile(secondStore, quote.orderId);
    assert.equal(result.entitlement.fixtureReceipt, quote.hash);
    assert.equal(two.fulfill(otherSession.sessionToken, quote.orderId, purchaseNumber).status, 'duplicate');
    await assert.rejects(execute(f, quote, signedXdr, firstStore), /unused/);
    assert.deepEqual(secondStore.host.inventoryGrant(projectId, otherSession.sessionToken, 'purchase', quote.orderId), {
      source: 'purchase', grantId: quote.orderId, itemId: 'lantern', quantity: 1, revision,
      evidence: { receiptId: quote.hash, payer: quote.payer, productPin: f.terms.pin, context: quote.context },
    });
  }
  assert.equal(f.fixtureReads(), observedBeforeRetries);
  assert.deepEqual(reads.map(read => read.hash), [a.hash, b.hash, a.hash, a.hash]);
  const save = firstStore.players.readPlayer(projectId, linked.sessionToken);
  assert.deepEqual(save.inventory, { lantern: 2 });
  firstStore.host.saveProgress(projectId, linked.sessionToken, save.revision, { visits: 2 });
  assert.deepEqual(secondStore.players.readPlayer(projectId, otherSession.sessionToken).inventory, { lantern: 2 });
  assert.deepEqual(secondStore.players.readPlayer(projectId, otherSession.sessionToken).progress, { visits: 2 });
});

test('only an ordinary order for the bound payer, participant, product version and project can grant a cosmetic', async t => {
  const f = await fixture(t);
  const { store, actors, guest, key, cosmetic, projectId, observations } = f;
  const v2 = f.configure(f, 2);
  const undeclared = f.configure(f, 1, false, 'unlisted-cosmetic');
  const verdict = f.configure(f, 1, true);
  const foreign = f.configure(f.other);
  assert.throws(() => store.bindCosmetic(actors.sponsor, key), /creator/);
  assert.throws(() => store.bindCosmetic(actors.creator, verdict.key), /ordinary/);
  assert.throws(() => store.bindCosmetic(f.other.actors.creator, key), /creator/);
  const readsBeforeBind = f.fixtureReads();
  assert.throws(() => store.bindCosmetic(actors.creator, undeclared.key), /declared project item/);
  assert.equal(f.fixtureReads(), readsBeforeBind);
  await assert.rejects(cosmetic.prepare(guest.sessionToken, actors.sponsor, '1',
    { sequence: '10', feeStroops: 200 }), /Wrong checkout buyer/);

  await assert.rejects(cosmetic.prepare(guest.sessionToken, actors.otherBuyer, '1',
    { sequence: '10', feeStroops: 200 }), /Wrong checkout buyer/);
  const { quote, signedXdr } = await f.prepare('1', '10');
  const failed = await f.prepare('2', '11');
  const replay = await f.prepare('3', '12');
  approve(f, quote);
  approve(f, failed.quote);
  approve(f, replay.quote);
  f.advance(1);
  observations.set(quote.hash, ordinaryRecord(quote, signedXdr));
  observations.set(failed.quote.hash, ordinaryRecord(failed.quote, failed.signedXdr, { failed: true }));
  // Relabeling the first receipt with a different order hash still fails its exact envelope check.
  observations.set(replay.quote.hash, ordinaryRecord(quote, signedXdr, { txHash: replay.quote.hash }));
  assert.equal((await execute(f, quote, signedXdr)).status, 'confirmed');
  assert.equal((await execute(f, failed.quote, failed.signedXdr)).status, 'failed');
  assert.equal((await execute(f, replay.quote, replay.signedXdr)).status, 'conflict');
  assert.equal(cosmetic.fulfill(guest.sessionToken, failed.quote.orderId, '2').status, 'failed');
  assert.equal(cosmetic.fulfill(guest.sessionToken, replay.quote.orderId, '3').status, 'conflict');
  assert.throws(() => cosmetic.fulfill(f.otherGuest.sessionToken, quote.orderId, '1'), /Wrong checkout order/);
  assert.throws(() => cosmetic.fulfill(f.free.sessionToken, quote.orderId, '1'), /buyer/);
  assert.throws(() => cosmetic.fulfill(f.other.guest.sessionToken, quote.orderId, '1'), { code: 'forbidden' });
  assert.throws(() => cosmetic.fulfill(guest.sessionToken, quote.orderId, '2'), /Wrong participant or purchase context/);
  assert.throws(() => cosmetic.fulfill(guest.sessionToken, { status: 'confirmed', providerCharge: 'paid' }, '1'),
    /Invalid checkout order/);
  assert.throws(() => store.bindCosmetic(actors.creator, v2.key).fulfill(guest.sessionToken, quote.orderId, '1'),
    /Wrong checkout order/);
  assert.throws(() => store.bindCosmetic(f.other.actors.creator, foreign.key)
    .fulfill(f.other.guest.sessionToken, quote.orderId, '1'), /Wrong checkout order/);
  const rebound = f.open(undefined, new Map([[actors.buyer, f.otherGuest.participantId]]));
  assert.throws(() => rebound.bindCosmetic(actors.creator, key).fulfill(f.otherGuest.sessionToken, quote.orderId, '1'),
    /Wrong participant or purchase context/);
  assert.deepEqual(store.players.readPlayer(projectId, guest.sessionToken).inventory, {});
  assert.equal(cosmetic.fulfill(guest.sessionToken, quote.orderId, '1').status, 'granted');
  assert.deepEqual(store.players.readPlayer(projectId, f.otherGuest.sessionToken).inventory, {});
});

test('an identity backup replays only its missing grant; deleted accounts cannot redeem a retained order', async t => {
  const f = await fixture(t);
  const { store, actors, projectId, guest, key, cosmetic, observations, reads } = f;
  const recovery = store.players.prepareRecoveryCode(projectId, guest.sessionToken, 'link-new-account').recoveryCode;
  const { sessionToken } = store.players.linkGuest(projectId, guest.sessionToken, {
    consent: 'link-guest', target: 'new-account', replacementCode: recovery,
  });

  const orders = [];
  for (const [purchaseNumber, sequence] of [['1', '10'], ['2', '11']]) {
    const { quote, signedXdr } = await f.prepare(purchaseNumber, sequence, sessionToken);
    approve(f, quote);
    observations.set(quote.hash, ordinaryRecord(quote, signedXdr, { createdAt: quote.exposedAt + 1 }));
    f.advance(1);
    assert.equal((await execute(f, quote, signedXdr)).status, 'confirmed');
    assert.equal(cosmetic.fulfill(sessionToken, quote.orderId, purchaseNumber).status, 'granted');
    orders.push({ purchaseNumber, quote });
    if (purchaseNumber === '1') await store.host.backup(f.backupPath);
  }
  const beforeRollback = store.players.readPlayer(projectId, sessionToken);
  assert.deepEqual(beforeRollback.inventory, { lantern: 2 });
  await store.close();

  // Only identity rolls back. Checkout keeps both independently confirmed order outcomes.
  observations.clear();
  const observedBeforeReplay = reads.length;
  await f.restoreIdentity();
  const restored = f.open();
  const returning = restored.players.openAccountSession(projectId, recovery, 'open-account-session');
  const restoredCosmetic = restored.bindCosmetic(actors.creator, key);
  assert.deepEqual(restored.players.readPlayer(projectId, returning.sessionToken).inventory, { lantern: 1 });

  for (const { purchaseNumber, quote } of orders) {
    const result = await restored.checkout.reconcile(actors.operator, key, quote.orderId, null);
    assert.equal(result.entitlement.fixtureReceipt, quote.hash);
    const grant = restoredCosmetic.fulfill(returning.sessionToken, quote.orderId, purchaseNumber);
    if (purchaseNumber === '1') {
      assert.equal(grant.status, 'duplicate');
      assert.equal(grant.revision, 1);
    } else {
      assert.equal(grant.status, 'granted');
      assert.ok(grant.revision > beforeRollback.revision);
    }
    assert.deepEqual(restoredCosmetic.fulfill(returning.sessionToken, quote.orderId, purchaseNumber), {
      ...grant, status: 'duplicate',
    });
    assert.deepEqual(restored.host.inventoryGrant(projectId, returning.sessionToken, 'purchase', quote.orderId), {
      source: 'purchase', grantId: quote.orderId, itemId: 'lantern', quantity: 1, revision: grant.revision,
      evidence: { receiptId: quote.hash, payer: quote.payer, productPin: f.terms.pin, context: quote.context },
    });
  }
  assert.throws(() => restored.host.saveProgress(projectId, returning.sessionToken, beforeRollback.revision,
    { visits: 1 }), { code: 'stale' });
  assert.deepEqual(restored.players.readPlayer(projectId, returning.sessionToken).inventory, beforeRollback.inventory);
  assert.equal(reads.length, observedBeforeReplay);

  restored.players.deleteAccount(recovery, 'delete-account');
  await restored.close();
  const afterDeletion = f.open();
  const afterDeletionCosmetic = afterDeletion.bindCosmetic(actors.creator, key);
  assert.throws(() => afterDeletion.players.openAccountSession(projectId, recovery, 'open-account-session'), { code: 'forbidden' });
  for (const { purchaseNumber, quote } of orders) {
    assert.throws(() => afterDeletionCosmetic.fulfill(returning.sessionToken, quote.orderId, purchaseNumber), { code: 'forbidden' });
  }

  const replacement = afterDeletion.players.createGuest(projectId);
  const rebound = f.open(undefined, new Map([[actors.buyer, replacement.participantId]]));
  const reboundCosmetic = rebound.bindCosmetic(actors.creator, key);
  for (const { purchaseNumber, quote } of orders) {
    assert.throws(() => reboundCosmetic.fulfill(replacement.sessionToken, quote.orderId, purchaseNumber),
      /Wrong participant or purchase context/);
  }
  assert.deepEqual(rebound.players.readPlayer(projectId, replacement.sessionToken).inventory, {});
  await rebound.close();
  await afterDeletion.close();

  // The original backup still contains the account. The current identity safety
  // fence must deny serving it, rather than resurrect its credentials or grants.
  await f.restoreIdentity();
  assert.throws(() => f.open(), { code: 'unsafe_restore' });
  assert.equal(reads.length, observedBeforeReplay);
});

test('withdrawal and Stop cancel unused orders without erasing already claimed unknowns', async t => {
  const f = await fixture(t);
  const { store, actors, key, terms, guest, cosmetic, observations } = f;
  const claimed = await f.prepare('1', '10');
  const withdrawn = await f.prepare('2', '11');
  approve(f, claimed.quote);
  approve(f, withdrawn.quote);
  assert.equal((await execute(f, claimed.quote, claimed.signedXdr)).status, 'unconfirmed');
  store.checkout.withdrawSplit(actors.artist, key, terms.pin);
  assert.equal(cosmetic.fulfill(guest.sessionToken, withdrawn.quote.orderId, '2').status, 'cancelled');
  await assert.rejects(execute(f, withdrawn.quote, withdrawn.signedXdr), /unused/);
  store.checkout.acceptSplit(actors.artist, key, terms.pin);
  const stopped = await f.prepare('3', '12');
  approve(f, stopped.quote);
  store.checkout.stop(actors.creator, f.projectId);
  assert.equal(cosmetic.fulfill(guest.sessionToken, stopped.quote.orderId, '3').status, 'cancelled');
  await assert.rejects(execute(f, stopped.quote, stopped.signedXdr), /stopped/);
  assert.equal(cosmetic.fulfill(guest.sessionToken, claimed.quote.orderId, '1').status, 'unconfirmed');
  f.advance(1);
  observations.set(claimed.quote.hash, ordinaryRecord(claimed.quote, claimed.signedXdr));
  assert.equal((await store.checkout.reconcile(actors.operator, key, claimed.quote.orderId, null)).status, 'confirmed');
  assert.equal(cosmetic.fulfill(guest.sessionToken, claimed.quote.orderId, '1').status, 'granted');
  assert.deepEqual(store.players.readPlayer(f.projectId, guest.sessionToken).inventory, { lantern: 1 });
});

import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { channel as clientChannel } from '@stellar/mpp/channel/client';
import { channel as serverChannel } from '@stellar/mpp/channel/server';
import { Challenge, Credential } from 'mppx';
import { rpcUrl } from './local-rpc.mjs';
import { meteringApprovalDigest } from '../index.mjs';

const network = 'stellar:testnet'; // The isolated ledger uses the SDK's test passphrase.
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function requireMatch(ok) {
  if (!ok) throw new Error('Metered channel binding mismatch.');
}

function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = work();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

// SDK stores are separate. A client high-water mark is not a service receipt.
function storage(db, role) {
  const get = key => JSON.parse(db.prepare('SELECT value FROM sdk WHERE role=? AND key=?').get(role, key)?.value ?? 'null');
  const put = (key, value) => db.prepare('INSERT OR REPLACE INTO sdk VALUES(?,?,?)').run(role, key, JSON.stringify(value));
  const remove = key => db.prepare('DELETE FROM sdk WHERE role=? AND key=?').run(role, key);
  return {
    get, put, delete: remove,
    update(key, change) {
      return transaction(db, () => {
        const next = change(get(key));
        if (next.op === 'set') put(key, next.value);
        else if (next.op === 'delete') remove(key);
        else requireMatch(next.op === 'noop');
        return next.result;
      });
    },
  };
}

// One controlled allocation and one ephemeral signer per local channel. A lost
// reply fences the next handoff; the operator never signs a replacement.
export function openChannel({ path, host, key, meter, principals, registryId, approval }) {
  const { pins } = host;
  const { channel, recipient, currency, funder } = pins;
  const { signer, operator, auditor, observer, sponsor } = principals;
  meter.checkChannelRoles({ signer, operator, auditor, observer });
  const book = meter.snapshot(auditor);
  requireMatch(book.approvalDigest === meteringApprovalDigest(registryId, approval) &&
    approval.allocationId === channel && approval.fundingId === currency &&
    approval.recipientId === recipient && approval.returnRecipientId === funder &&
    approval.sponsorId === key.publicKey() && key.rawPublicKey().toString('hex') === pins.commitmentKey &&
    approval.capStroops === pins.balance);
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS sdk(role TEXT, key TEXT, value TEXT, PRIMARY KEY(role,key));
    CREATE TABLE IF NOT EXISTS handoffs(id TEXT PRIMARY KEY, binding TEXT, receipt TEXT);
    CREATE TABLE IF NOT EXISTS local_channel_evidence(
      approval TEXT, kind TEXT, observation TEXT NOT NULL, PRIMARY KEY(approval,kind)
    );`);
  const server = serverChannel({ channel, recipient, currency, network, rpcUrl, decimals: 0, checkOnChainState: false,
    commitmentKey: key.publicKey(), store: storage(db, 'server') });
  const clientStore = storage(db, 'client');

  const { approvalDigest, allocationId, capStroops } = book;
  // v2 can recompute this commitment without exporting the challenge itself.
  // Preserve the binding of already-issued v1 offers.
  const bindingFor = approval.service ? (intent, header) => hash([intent, hash(header)]) : (intent, header) => hash([intent, header]);
  function retain(kind, observation) {
    db.prepare('INSERT OR IGNORE INTO local_channel_evidence VALUES(?,?,?)')
      .run(approvalDigest, kind, JSON.stringify(observation));
    requireMatch(isDeepStrictEqual(observed(kind), observation));
  }
  function observed(kind) {
    return JSON.parse(db.prepare('SELECT observation FROM local_channel_evidence WHERE approval=? AND kind=?')
      .get(approvalDigest, kind)?.observation ?? 'null');
  }
  async function fund(actor) {
    requireMatch(actor === sponsor);
    await host.checkState(capStroops);
    const deposit = await host.call({ op: 'state' });
    requireMatch(isDeepStrictEqual(deposit, { balance: capStroops, paid: '0', returned: '0', closed: false }));
    retain('deposit', { ...deposit, evidenceId: hash(['deposit', approvalDigest, allocationId, currency, deposit]) });
    meter.fund(actor);
  }

  function pending(intent) {
    const book = meter.snapshot(auditor);
    const step = book.steps.find(row => row.stepId === intent.authorizationId);
    requireMatch(step?.phase === 'authorization-unknown' && isDeepStrictEqual(step.authorization, intent));
    return book;
  }

  async function challenge(actor, step) {
    requireMatch(actor === signer);
    const intent = meter.beginAuthorization(actor, step);
    const request = await server.request({ request: { channel, amount: intent.incrementStroops, externalId: intent.authorizationId } });
    const issued = Challenge.from({ id: intent.authorizationId, method: 'stellar', intent: 'channel', realm: 'bagle.local', request });
    const header = Challenge.serialize(issued);
    const binding = bindingFor(intent, header);
    // Leave the registry intent fenced if any part of SDK publication fails.
    // A reader may see no offer, or the exact validated offer and its proof.
    return transaction(db, () => {
      db.prepare('INSERT INTO handoffs VALUES(?,?,NULL)').run(intent.authorizationId, binding);
      const { request: verified } = validate({ intent, header });
      retain(intent.authorizationId, { challengeDigest: hash(header), binding,
        intentDigest: hash(intent), channel: verified.channel, externalId: verified.externalId,
        amount: verified.amount, previous: verified.methodDetails.cumulativeAmount });
      return { intent, header };
    });
  }

  function validate({ intent, header }) {
    const issued = Challenge.deserialize(header);
    const { request } = issued;
    const row = db.prepare('SELECT binding FROM handoffs WHERE id=?').get(intent.authorizationId);
    requireMatch(row?.binding === bindingFor(intent, header) && request.channel === channel &&
      request.methodDetails.network === network && request.methodDetails.cumulativeAmount === intent.previousCumulativeStroops &&
      request.amount === intent.incrementStroops && request.externalId === intent.authorizationId);
    return issued;
  }

  async function authorize(actor, offer) {
    requireMatch(actor === signer);
    const { intent } = offer;
    const issued = validate(offer);
    const book = pending(intent);
    requireMatch(!book.stopped && book.authorizedStroops === intent.previousCumulativeStroops &&
      BigInt(intent.cumulativeStroops) <= BigInt(pins.balance));
    // Claim before crossing the async boundary. No second client or retry may
    // produce another credential, even if the first outcome remains unknown.
    requireMatch(db.prepare("UPDATE handoffs SET receipt='pending' WHERE id=? AND receipt IS NULL").run(intent.authorizationId).changes === 1);
    await host.checkState(intent.cumulativeStroops);
    const client = clientChannel({ network, rpcUrl, allowedChannels: [channel], commitmentKey: key,
      store: clientStore, onProgress(event) {
        if (event.type === 'signing') meter.checkAuthorization(signer, intent);
      } });
    return client.createCredential({ challenge: issued, context: { cumulativeAmount: intent.cumulativeStroops } });
  }

  async function verify(actor, offer, header) {
    requireMatch(actor === observer);
    const issued = validate(offer);
    const { intent } = offer;
    pending(intent);
    const credential = Credential.deserialize(header);
    requireMatch(isDeepStrictEqual(credential.challenge, issued) && credential.payload.action === 'voucher' &&
      credential.payload.amount === intent.cumulativeStroops);
    await host.checkState(intent.cumulativeStroops);
    const receipt = await server.verify({ credential });
    requireMatch(receipt.status === 'success' && receipt.method === 'stellar' && receipt.externalId === intent.authorizationId &&
      receipt.reference === issued.request.methodDetails.reference);
    transaction(db, () => {
      retain(`verified:${intent.authorizationId}`, hash(header));
      requireMatch(db.prepare("UPDATE handoffs SET receipt=? WHERE id=? AND receipt='pending'").run(hash(receipt), intent.authorizationId).changes === 1);
    });
  }

  function outcomeFor(offer) {
    validate(offer);
    const { intent } = offer;
    pending(intent);
    const { receipt } = db.prepare('SELECT receipt FROM handoffs WHERE id=?').get(intent.authorizationId);
    requireMatch(receipt && receipt !== 'pending');
    return { authorizationId: intent.authorizationId, result: 'confirmed', evidenceId: receipt };
  }
  function record(actor, offer) {
    requireMatch(actor === observer);
    meter.recordAuthorization(actor, offer.intent, outcomeFor(offer));
  }
  function reconcile(actor, offer) {
    requireMatch(actor === operator);
    meter.reconcileAuthorization(actor, offer.intent, outcomeFor(offer));
  }
  // Re-read the verified server receipts, not the client's cumulative store.
  function evidence(actor, status) {
    requireMatch(actor === auditor && status.approvalDigest === approvalDigest);
    const handoffs = status.steps.filter(step => step.authorization).map(({ authorization, phase, authorizationEvidenceId }) => {
      const id = authorization.authorizationId;
      const proof = observed(id);
      const row = db.prepare('SELECT binding,receipt FROM handoffs WHERE id=?').get(id);
      if (!proof && !row) {
        requireMatch(phase !== 'authorized'); // Lost before the challenge was issued.
        return null;
      }
      requireMatch(proof && proof.intentDigest === hash(authorization) && proof.binding === row?.binding &&
        (phase !== 'authorized' || (row.receipt === authorizationEvidenceId && observed(`verified:${id}`))));
      return { ...proof, receipt: row.receipt === 'pending' ? null : row.receipt };
    });
    return { deposit: observed('deposit'), handoffs, close: observed('close') };
  }

  async function close(actor, credential) {
    requireMatch(actor === observer);
    const status = meter.snapshot(auditor);
    requireMatch(status.stopped && status.heldStroops === '0' && status.lastAuthorizationId && !status.paidStroops);
    const { payload, challenge } = Credential.deserialize(credential);
    const { amount, signature } = payload;
    const last = status.steps.find(step => step.stepId === status.lastAuthorizationId);
    requireMatch(payload.action === 'voucher' && challenge.id === last.stepId && amount === status.authorizedStroops &&
      observed(`verified:${last.stepId}`) === hash(credential));
    const state = await host.call({ op: 'state' });
    if (!state.closed) {
      await host.checkState(amount);
      const result = await host.call({ op: 'close', amount, signature });
      requireMatch(result.closed);
    }
    const final = await host.call({ op: 'state' });
    requireMatch(isDeepStrictEqual(final, { balance: '0', paid: amount,
      returned: String(BigInt(capStroops) - BigInt(amount)), closed: true }));
    retain('close', final);
    return final;
  }

  // Recovery uses the retained public observation, never the credential.
  function settlement(actor) {
    requireMatch(actor === observer || actor === operator);
    const status = meter.snapshot(auditor);
    const final = observed('close');
    requireMatch(final && status.stopped && status.authorizedStroops === final.paid);
    const scope = { approvalDigest, allocationId };
    const payment = { ...scope, recipientId: recipient, finalAuthorizationId: status.lastAuthorizationId,
      paidStroops: final.paid, evidenceId: hash(['recipient', approvalDigest, status.lastAuthorizationId, final]) };
    const refund = { ...scope, recipientId: funder, closeEvidenceId: payment.evidenceId,
      returnedStroops: final.returned, evidenceId: hash(['funder', approvalDigest, payment.evidenceId, final]) };
    if (status.paidStroops === null) {
      if (actor === observer) meter.recordClose(actor, payment);
      else meter.reconcileClose(actor, payment);
    } else if (status.returnedStroops === null) {
      if (actor === observer) meter.recordReturn(actor, refund);
      else meter.reconcileReturn(actor, refund);
    } else throw new Error('Local settlement already reconciled.');
  }

  return { fund, challenge, authorize, verify, record, reconcile, evidence, close, settlement, dispose: () => db.close() };
}

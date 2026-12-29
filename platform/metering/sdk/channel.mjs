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

// SDK stores are separate. A client high-water mark is not a service receipt.
function storage(db, role) {
  const get = key => JSON.parse(db.prepare('SELECT value FROM sdk WHERE role=? AND key=?').get(role, key)?.value ?? 'null');
  const put = (key, value) => db.prepare('INSERT OR REPLACE INTO sdk VALUES(?,?,?)').run(role, key, JSON.stringify(value));
  const remove = key => db.prepare('DELETE FROM sdk WHERE role=? AND key=?').run(role, key);
  return {
    get, put, delete: remove,
    update(key, change) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const next = change(get(key));
        if (next.op === 'set') put(key, next.value);
        else if (next.op === 'delete') remove(key);
        else requireMatch(next.op === 'noop');
        db.exec('COMMIT');
        return next.result;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

// One controlled allocation and one ephemeral signer per local channel. A lost
// reply fences the next handoff; the operator never signs a replacement.
export function openChannel({ path, host, key, meter, principals, registryId, approval }) {
  const { pins } = host;
  const { channel, recipient, currency, funder } = pins;
  const { signer, operator, auditor, observer } = principals;
  meter.checkChannelRoles({ signer, operator, auditor, observer });
  const book = meter.snapshot(auditor);
  requireMatch(book.approvalDigest === meteringApprovalDigest(registryId, approval) &&
    approval.allocationId === channel && approval.fundingId === currency &&
    approval.recipientId === recipient && approval.returnRecipientId === funder &&
    approval.sponsorId === key.publicKey() && key.rawPublicKey().toString('hex') === pins.commitmentKey &&
    approval.capStroops === pins.balance);
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE IF NOT EXISTS sdk(role TEXT, key TEXT, value TEXT, PRIMARY KEY(role,key));
    CREATE TABLE IF NOT EXISTS handoffs(id TEXT PRIMARY KEY, binding TEXT, receipt TEXT);`);
  const server = serverChannel({ channel, recipient, currency, network, rpcUrl, decimals: 0, checkOnChainState: false,
    commitmentKey: key.publicKey(), store: storage(db, 'server') });
  const clientStore = storage(db, 'client');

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
    db.prepare('INSERT INTO handoffs VALUES(?,?,NULL)').run(intent.authorizationId, hash([intent, header]));
    return { intent, header };
  }

  function validate({ intent, header }) {
    const issued = Challenge.deserialize(header);
    const { request } = issued;
    const row = db.prepare('SELECT binding FROM handoffs WHERE id=?').get(intent.authorizationId);
    requireMatch(row?.binding === hash([intent, header]) && request.channel === channel &&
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
    requireMatch(db.prepare("UPDATE handoffs SET receipt=? WHERE id=? AND receipt='pending'").run(hash(receipt), intent.authorizationId).changes === 1);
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
  return { challenge, authorize, verify, record, reconcile, dispose: () => db.close() };
}

import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  Account, BASE_FEE, Contract, Keypair, Networks, StrKey, TransactionBuilder, rpc, xdr,
} from '@stellar/stellar-sdk';
 import { checkDeployment, invocationArgs, recipients as payouts, rpcClient, transactionEvidence,
   validateConfirmed, validateInvocation, validateRelease } from './ledger.mjs';
import { buildReceipt } from './receipt.mjs';
import { contextFor, rules, sha256 } from './proof.mjs';
import { verifyProof } from './verify.mjs';

const networkPassphrase = Networks.TESTNET;
const endpoint = 'https://soroban-testnet.stellar.org';
const hex = /^[0-9a-f]{64}$/;
const modulus = 0x30644e72e131a029b85045b68181585d2833e84879b9709143e1f593f0000001n;
const decimal = /^(0|[1-9][0-9]{0,76})$/;
const ledger = n => Number.isInteger(n) && n > 0 && n <= 0xffffffff;
const seconds = n => Number.isSafeInteger(n) && n > 0;
const deadline = 180;
const maximumBody = 48_000;
const terminal = status => status === 'confirmed' || status === 'failed' || status === 'conflict';
const token = () => randomBytes(32).toString('hex');
const orderId = () => randomBytes(16).toString('hex');
const orderRoute = /^\/bagle\/v1\/orders\/([0-9a-f]{32})$/;
const unixSeconds = () => Math.floor(Date.now() / 1000);
const sealSignals = [2, 3, 4, 6, 7, 8];

class CheckoutError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function requireThat(condition, status, message) {
  if (!condition) throw new CheckoutError(status, message);
}

function commitment(value) {
  requireThat(typeof value === 'string' && decimal.test(value) && BigInt(value) < modulus, 400, 'Invalid ballot commitment.');
  return BigInt(value).toString(16).padStart(64, '0');
}

function unsignedFee(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  if (!['string', 'number', 'bigint'].includes(typeof value) || !/^(0|[1-9][0-9]{0,9})$/.test(String(value))) return null;
  const fee = BigInt(value);
  return fee >= BigInt(BASE_FEE) && fee <= 0xffffffffn ? fee : null;
}

 async function readBody(req, allowed) {
  requireThat(req.headers['content-type']?.split(';', 1)[0].trim() === 'application/json', 400, 'Expected JSON.');
  req.setEncoding('utf8');
  let body = '';
  let overflow = false;
  for await (const chunk of req) {
    if (!overflow && body.length + chunk.length <= maximumBody) body += chunk;
    else overflow = true;
  }
  requireThat(!overflow, 400, 'Checkout command is too large.');
  let value;
  try { value = JSON.parse(body); } catch { throw new CheckoutError(400, 'Malformed checkout JSON.'); }
  requireThat(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).every(key => allowed.includes(key)), 400, 'Unexpected checkout fields.');
  return value;
}

async function readAccount(request, address) {
  const accountId = Keypair.fromPublicKey(address).xdrPublicKey();
  const key = xdr.LedgerKey.account(new xdr.LedgerKeyAccount({ accountId })).toXDR('base64');
  const reply = await request('getLedgerEntries', { keys: [key] });
  requireThat(Array.isArray(reply?.entries) && ledger(reply.latestLedger), 503, 'Signer account lookup is unavailable.');
  requireThat(reply.entries.length === 1 && reply.entries[0].key === key, 409, 'The signer account does not exist on testnet.');
  const entry = xdr.LedgerEntryData.fromXDR(reply.entries[0].xdr, 'base64');
  requireThat(entry.type === 'account' && entry.value.accountId.equals(accountId),
    409, 'Signer account lookup disagrees with the requested address.');
  return { account: new Account(address, entry.value.seqNum.toString()), ledger: reply.latestLedger };
}

function verifySignature(tx, address) {
  const [signature] = tx.signatures;
  const signer = Keypair.fromPublicKey(address);
  return tx.signatures.length === 1 &&
    Buffer.from(signature.hint.toBytes()).equals(Buffer.from(signer.signatureHint())) &&
    signer.verify(tx.hash(), signature.signature);
}

function nowWindow(order, result) {
  return ledger(result.oldestLedger) && result.oldestLedger <= order.exposure_ledger &&
    ledger(result.latestLedger) && result.latestLedger > order.exposure_ledger &&
    seconds(Number(result.latestLedgerCloseTime)) && Number(result.latestLedgerCloseTime) > order.expires_at;
}

/** Open one durable testnet checkout. The HTTP adapter operates behind createKit's origin check. */
export function createCheckout(options) {
  return openCheckout(options);
}

/** Trusted operator-only embedding: publish the caller's quote in the same SQLite transaction. */
export function createEmbeddedCheckout({ database, namespace, ...options }) {
  if (!(database instanceof DatabaseSync) || typeof namespace !== 'string' || !hex.test(namespace) ||
      typeof options.request !== 'function') {
    throw new Error('Embedded checkout requires a shared SQLite database, a SHA-256 namespace and an explicit transport.');
  }
  return openCheckout(options, {database, namespace});
}

function openCheckout({ storePath, pins: suppliedPins, rpcUrl = endpoint, maxFeeStroops, expiresAt,
  request = rpcClient(rpcUrl), clock = unixSeconds } = {}, embedded = null) {
   const pins = validateRelease(suppliedPins);
  const feeCap = unsignedFee(maxFeeStroops);
  if ((!embedded && (typeof storePath !== 'string' || !storePath)) || feeCap === null || !seconds(expiresAt)) {
    throw new Error('Checkout requires a SQLite path, a maximum fee in stroops, and an authority expiry (Unix seconds).');
  }
  const { contractId, host } = pins;
   const recipients = payouts(pins).map(([address, amount]) => ({ address, stroops: amount.toString() }));
   const payees = recipients.map(item => item.address);
  const db = embedded?.database ?? new DatabaseSync(storePath);
  const suffix = embedded ? `_${embedded.namespace}` : '';
  const releaseTable = `checkout_release${suffix}`;
  const offers = `checkout_offers${suffix}`;
  const orders = `checkout_orders${suffix}`;
  const openIndex = `checkout_open${suffix}`;
  const issued = new Map();
  const active = new Set();
  const reconciling = new Map();
  let closing;

  function atomic(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = action();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS ${releaseTable} (
        id INTEGER PRIMARY KEY CHECK (id = 1), pins TEXT NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ${offers} (
        context TEXT NOT NULL, operation TEXT NOT NULL CHECK (operation IN ('seal', 'certify')),
        token_hash TEXT NOT NULL UNIQUE, payload TEXT NOT NULL, abandoned INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (context, operation)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS ${orders} (
        id TEXT PRIMARY KEY, context TEXT NOT NULL, operation TEXT NOT NULL,
        hash TEXT NOT NULL UNIQUE, address TEXT NOT NULL, sequence TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('prepared', 'unconfirmed', 'confirmed', 'failed', 'conflict')),
        unsigned_xdr TEXT NOT NULL, fee TEXT NOT NULL, expires_at INTEGER NOT NULL,
        exposure_ledger INTEGER NOT NULL, exposure_hash TEXT NOT NULL,
        deployment TEXT NOT NULL, evidence TEXT, receipt TEXT, failure_reason TEXT, scan_cursor TEXT,
        FOREIGN KEY (context, operation) REFERENCES ${offers} (context, operation)
      ) STRICT;
      CREATE UNIQUE INDEX IF NOT EXISTS ${openIndex} ON ${orders} (context, operation) WHERE status <> 'failed';
    `);
    atomic(() => {
      const identity = JSON.stringify([networkPassphrase, pins]);
      db.prepare(`INSERT OR IGNORE INTO ${releaseTable} VALUES (1, ?)`).run(identity);
      if (db.prepare(`SELECT pins FROM ${releaseTable} WHERE id = 1`).get().pins !== identity) {
        throw new Error('Checkout store belongs to a different verdict deployment.');
      }
    });
  } catch (error) {
    if (!embedded) db.close();
    throw error;
  }

  const byCapability = db.prepare(`SELECT * FROM ${offers} WHERE token_hash = ?`);
  const byContext = db.prepare(`SELECT * FROM ${offers} WHERE context = ? AND operation = ?`);
  const insertOffer = db.prepare(`INSERT INTO ${offers} (context, operation, token_hash, payload) VALUES (?, ?, ?, ?)`);
  const latestOrder = db.prepare(`SELECT * FROM ${orders} WHERE context = ? AND operation = ? ORDER BY rowid DESC LIMIT 1`);
  const getOrder = db.prepare(`SELECT * FROM ${orders} WHERE id = ?`);
  const addOrder = db.prepare(`INSERT INTO ${orders}
    (id, context, operation, hash, address, sequence, status, unsigned_xdr, fee, expires_at, exposure_ledger, exposure_hash, deployment)
    VALUES (?, ?, ?, ?, ?, ?, 'prepared', ?, ?, ?, ?, ?, ?)`);
  const claim = db.prepare(`UPDATE ${orders} SET status = 'unconfirmed' WHERE id = ? AND status = 'prepared'
    AND EXISTS (SELECT 1 FROM ${offers} AS offer WHERE offer.context = ${orders}.context
      AND offer.operation = ${orders}.operation AND offer.abandoned = 0)`);
  const progress = db.prepare(`UPDATE ${orders} SET scan_cursor = ? WHERE id = ? AND scan_cursor IS ?
    AND status IN ('prepared', 'unconfirmed')`);
  const finish = db.prepare(`UPDATE ${orders} SET status = ?, evidence = ?, receipt = ?, failure_reason = ?, scan_cursor = NULL
    WHERE id = ? AND status IN ('prepared', 'unconfirmed')`);
  const abandon = db.prepare(`UPDATE ${offers} SET abandoned = 1 WHERE context = ? AND operation = 'seal'`);

  function run(action) {
    requireThat(!closing, 409, 'Checkout has closed.');
    const pending = (async () => action())();
    active.add(pending);
    const remove = () => active.delete(pending);
    pending.then(remove, remove);
    return pending;
  }

  function scopedIdentity({ gameId, roomId, meetingId, context }) {
    const identity = { gameId, roomId, meetingId };
    requireThat(contextFor({ ...identity, networkPassphrase, contractId }) === context, 400, 'Wrong checkout meeting context.');
    return identity;
  }

  function openOffer(operation, context, payload) {
    const fingerprint = JSON.stringify(payload);
    if (embedded) return atomic(() => {
      const previous = byContext.get(context, operation);
      const capability = token();
      if (previous) {
        // An embedded order and its caller's publication always commit together.
        // Only an offer with no order at all has a capability that was never published.
        requireThat(!previous.abandoned && previous.payload === fingerprint && !latestOrder.get(context, operation),
          409, 'An offer already exists for this meeting.');
        db.prepare(`UPDATE ${offers} SET token_hash = ? WHERE context = ? AND operation = ?`)
          .run(sha256(capability), context, operation);
      } else insertOffer.run(context, operation, sha256(capability), fingerprint);
      return capability;
    });
    const key = `${operation}:${context}`;
    const previous = byContext.get(context, operation);
    if (previous) {
      requireThat(!previous.abandoned && previous.payload === fingerprint && issued.has(key), 409, 'An offer already exists for this meeting.');
      return issued.get(key);
    }
    const capability = token();
    const url = `/bagle/sign#bagle-sign=${capability}`;
    insertOffer.run(context, operation, sha256(capability), fingerprint);
    issued.set(key, url);
    return url;
  }

  function orderFor(offer, id) {
    requireThat(typeof id === 'string' && /^[0-9a-f]{32}$/.test(id), 400, 'Invalid order ID.');
    const order = getOrder.get(id);
    requireThat(order && order.context === offer.context && order.operation === offer.operation, 404, 'Order not found.');
    return order;
  }

  function signable(offer) {
    return !closing && !byContext.get(offer.context, offer.operation).abandoned && clock() < expiresAt;
  }

  function showOrder(order, offer) {
    const { id, operation, status, hash, address, sequence, fee, expires_at, receipt, failure_reason } = order;
    return {
      orderId: id, operation, status, hash, address, sequence, maxFeeStroops: fee, expiresAt: expires_at,
      ...(status === 'prepared' && signable(offer) && clock() < expires_at && expires_at <= expiresAt && BigInt(fee) <= feeCap
        ? { unsignedXdr: order.unsigned_xdr } : {}),
      ...(failure_reason ? { failureReason: failure_reason } : {}),
      ...(receipt ? { receipt: JSON.parse(receipt), receiptSha256: sha256(receipt) } : {}),
    };
  }

  function showOffer(offer) {
    const { operation, context, payload } = offer;
    const order = latestOrder.get(context, operation);
    return {
      ...JSON.parse(payload), operation, context, contractId, networkPassphrase, expiresAt,
      recipients: operation === 'certify' ? recipients : [],
      ...(operation === 'seal' ? { signerAddress: host } : {}),
      ...(order ? { order: showOrder(order, offer) } : {}),
    };
  }

  function expectedInvocation(offer, payer) {
    const payload = JSON.parse(offer.payload);
    return {
      operation: offer.operation, context: offer.context, firstSix: payload.commitments.map(commitment),
      ...(offer.operation === 'certify' ? {
        finalCommitment: commitment(payload.publicSignals[5]), outcome: Number(payload.publicSignals[9]),
        proof: payload.proof, payer,
      } : {}),
    };
  }

  async function currentNetwork() {
    const network = await request('getNetwork');
    if (!network?.passphrase) return false;
    requireThat(network.passphrase === networkPassphrase, 409, 'RPC is not on Stellar testnet.');
    return true;
  }

  async function deployment() {
    const record = await checkDeployment(request, pins);
    requireThat(record, 503, 'The pinned deployment cannot be confirmed from this RPC.');
    return record;
  }

  async function prepare(offer, address, publish) {
    requireThat(signable(offer), 409, 'The operator signing authority is no longer active.');
    requireThat(typeof address === 'string' && StrKey.isValidEd25519PublicKey(address), 400, 'Enter a valid Stellar G address.');
    requireThat(offer.operation === 'seal' ? address === host : !payees.includes(address), 403,
      offer.operation === 'seal' ? 'Only the configured host can seal.' : 'A certificate recipient cannot pay for it.');
    const previous = latestOrder.get(offer.context, offer.operation);
    if (previous && previous.status !== 'failed') {
      requireThat(!publish && previous.address === address, 409, 'This operation already has an order for another signer.');
      return showOrder(previous, offer);
    }
    const installed = await deployment();
    const source = await readAccount(request, address);
    const maxTime = Math.min(clock() + deadline, expiresAt);
    requireThat(signable(offer), 409, 'The operator signing authority is no longer active.');
    const expected = expectedInvocation(offer, address);
    const raw = new TransactionBuilder(source.account, { fee: BASE_FEE, networkPassphrase })
      .setTimebounds(0, maxTime)
      .addOperation(new Contract(contractId).call(offer.operation, ...invocationArgs(pins, expected)))
      .build();
    const simulation = await request('simulateTransaction', { transaction: raw.toXdr(), useUpgradedAuth: true });
    requireThat(simulation, 503, 'Transaction simulation is unavailable.');
    requireThat(typeof simulation.transactionData === 'string' &&
      ledger(simulation.latestLedger) && simulation.latestLedger >= source.ledger &&
      simulation.results?.length === 1 && Array.isArray(simulation.results[0].auth) &&
      !simulation.error && !simulation.restorePreamble, 409, 'The transaction could not be safely simulated.');
    let unsignedXdr, tx;
    try {
      unsignedXdr = rpc.assembleTransaction(raw, simulation).build().toXdr();
      tx = validateInvocation(unsignedXdr, pins, expected);
    } catch {
      throw new CheckoutError(409, 'The simulated transaction does not match the authorized invocation.');
    }
    const extension = tx.toEnvelope().value.tx.ext;
    const fee = unsignedFee(tx.fee);
    requireThat(extension.type === 'sorobanData' && /^[0-9]{1,10}$/.test(simulation.minResourceFee) &&
      extension.value.resourceFee.toString() === String(simulation.minResourceFee) &&
      fee === BigInt(BASE_FEE) + BigInt(simulation.minResourceFee) && fee <= feeCap,
      409, 'The simulated network fee is invalid or exceeds the operator maximum.');
    requireThat(tx.source === address && tx.sequence === raw.sequence && !tx.signatures.length &&
      tx.timeBounds?.minTime === '0' && tx.timeBounds?.maxTime === String(maxTime), 409, 'Unexpected prepared transaction.');
    const exposure = await request('getLatestLedger');
    requireThat(ledger(exposure?.sequence) && exposure.sequence >= simulation.latestLedger &&
      exposure.sequence >= installed.ledger && hex.test(exposure.id) && seconds(Number(exposure.closeTime)),
      503, 'Could not establish the order’s first-exposure ledger.');
    requireThat(signable(offer) && clock() < maxTime && Number(exposure.closeTime) < maxTime,
      409, 'The operator signing authority is no longer active.');
    return atomic(() => {
      requireThat(signable(offer) && clock() < maxTime, 409, 'The operator signing authority is no longer active.');
      const live = latestOrder.get(offer.context, offer.operation);
      if (publish) {
        requireThat(!live && byContext.get(offer.context, offer.operation).token_hash === offer.token_hash,
          409, 'The unpublished offer was superseded.');
      } else if (live && live.status !== 'failed') {
        requireThat(live.address === address, 409, 'This operation already has an order for another signer.');
        return showOrder(live, offer);
      }
      const id = orderId();
      addOrder.run(id, offer.context, offer.operation, Buffer.from(tx.hash()).toString('hex'), address, tx.sequence,
        unsignedXdr, tx.fee, maxTime, exposure.sequence, exposure.id, JSON.stringify(installed));
      const order = showOrder(getOrder.get(id), offer);
      if (!publish) return order;
      const result = publish(order);
      requireThat(typeof result?.then !== 'function', 500, 'Quote publication must be synchronous.');
      return result;
    });
  }

  async function exposureMatches(order) {
    const page = await request('getLedgers', { startLedger: order.exposure_ledger, pagination: { limit: 1 } });
    const first = page?.ledgers?.[0];
    if (first?.sequence !== order.exposure_ledger || !hex.test(first.hash)) return null;
    return first.hash === order.exposure_hash;
  }

  // A fee bump can be indexed under the wrapper's hash. Before releasing a timed-out order,
  // look at the retained interval in which the original envelope could have been applied.
  async function expiredStatus(order, observation) {
    if (!nowWindow(order, observation)) return null;
    const anchor = await exposureMatches(order);
    if (anchor === false) return 'conflict';
    if (anchor !== true) return null;
    const limit = 200;
    let cursor = order.scan_cursor;
    // Keep each HTTP check bounded without losing verified progress through retained
    // history on a busy ledger, a restart, or transient pagination errors.
    for (let page = 0; page < 2; page++) {
      const reply = await request('getTransactions', cursor
        ? { pagination: { cursor, limit } }
        : { startLedger: order.exposure_ledger + 1, pagination: { limit } });
      if (!reply || (reply.transactions !== null && !Array.isArray(reply.transactions)) ||
          !ledger(reply.oldestLedger) || reply.oldestLedger > order.exposure_ledger + 1 ||
          !ledger(reply.latestLedger) || reply.latestLedger < observation.latestLedger) return null;
      const transactions = reply.transactions ?? [];
      for (const tx of transactions) {
        if (!ledger(tx.ledger) || !seconds(Number(tx.createdAt)) || !hex.test(tx.txHash) || typeof tx.feeBump !== 'boolean') return null;
        if (Number(tx.createdAt) > order.expires_at) return 'failed';
        if (tx.txHash === order.hash) return 'conflict';
        if (!tx.feeBump) continue;
        let wrapped;
        try { wrapped = TransactionBuilder.fromXDR(tx.envelopeXdr, networkPassphrase); }
        catch { return null; }
        if (!wrapped.innerTransaction) return null;
        if (Buffer.from(wrapped.innerTransaction.hash()).toString('hex') === order.hash) return 'conflict';
      }
      if (transactions.length < limit) return 'failed';
      if (typeof reply.cursor !== 'string' || !reply.cursor || reply.cursor === cursor ||
          progress.run(reply.cursor, order.id, cursor).changes !== 1) return null;
      cursor = reply.cursor;
    }
    return null;
  }

  function checkedEnvelope(order, offer, value) {
    const tx = validateInvocation(value, pins, expectedInvocation(offer, order.address));
    if (Buffer.from(tx.hash()).toString('hex') !== order.hash || tx.source !== order.address || !verifySignature(tx, order.address)) {
      throw new Error('Order body or signer mismatch.');
    }
    return tx;
  }

  async function observe(order, offer) {
    if (terminal(order.status) || !await currentNetwork()) return order;
    const result = await request('getTransaction', { hash: order.hash });
    if (!result) return getOrder.get(order.id);
     if (result.feeBump === true || (result.txHash != null && result.txHash !== order.hash)) {
      finish.run('conflict', null, null, 'ledger-conflict', order.id);
      return getOrder.get(order.id);
    }
    if (result.status === 'NOT_FOUND') {
      const status = await expiredStatus(order, result);
      if (status) finish.run(status, null, null, status === 'failed' ? 'expired' : 'ledger-conflict', order.id);
     } else if (result.status === 'SUCCESS' || result.status === 'FAILED') {
       // A partial RPC observation is not contradictory evidence. Fence further
       // submission but allow a later lookup of this hash to complete the record.
       if (result.txHash == null || result.feeBump == null || result.ledger == null ||
           result.createdAt == null || !result.envelopeXdr || !result.resultXdr ||
           (result.status === 'SUCCESS' && (!result.resultMetaXdr || result.applicationOrder == null))) {
         claim.run(order.id);
         return getOrder.get(order.id);
       }
       try {
        if (result.txHash !== order.hash || result.feeBump !== false || !ledger(result.ledger) ||
            result.ledger <= order.exposure_ledger || !seconds(Number(result.createdAt)) ||
            Number(result.createdAt) > order.expires_at) throw new Error('Unexpected ledger result.');
        checkedEnvelope(order, offer, result.envelopeXdr);
        if (result.status === 'FAILED') {
          const failed = xdr.TransactionResult.fromXDR(result.resultXdr, 'base64');
          const code = failed.result.type;
          if (code === 'txSuccess' || code.startsWith('txFeeBump') || failed.feeCharged < 0n ||
              failed.feeCharged > BigInt(order.fee)) throw new Error('Unexpected result XDR.');
          finish.run('failed', null, null, 'ledger-failed', order.id);
        } else {
          const evidence = transactionEvidence(result, order.hash);
          validateConfirmed(evidence, pins, expectedInvocation(offer, order.address));
          let receipt = null;
          if (offer.operation === 'certify') {
            const sealed = latestOrder.get(offer.context, 'seal');
            if (sealed?.status !== 'confirmed') throw new Error('The matched seal is not confirmed.');
            const { commitments, ...statement } = JSON.parse(offer.payload);
            receipt = JSON.stringify(buildReceipt({ ...statement, format: 'bagle/verdict/v1', rules, networkPassphrase, contractId }, pins,
              { deployment: JSON.parse(order.deployment), seal: JSON.parse(sealed.evidence), certify: evidence }), null, 2) + '\n';
          }
          finish.run('confirmed', JSON.stringify(evidence), receipt, null, order.id);
        }
      } catch {
        finish.run('conflict', null, null, 'ledger-conflict', order.id);
      }
    }
    return getOrder.get(order.id);
  }

  function reconcile(order, offer) {
    if (terminal(order.status)) return order;
    const ongoing = reconciling.get(order.id);
    if (ongoing) return ongoing;
    const observation = observe(order, offer);
    reconciling.set(order.id, observation);
    const remove = () => reconciling.delete(order.id);
    observation.then(remove, remove);
    return observation;
  }

  async function submit(offer, body) {
    const order = orderFor(offer, body.orderId);
    if (order.status !== 'prepared') return showOrder(await reconcile(order, offer), offer);
    requireThat(signable(offer) && clock() < order.expires_at && order.expires_at <= expiresAt && BigInt(order.fee) <= feeCap,
      409, 'The prepared transaction is no longer authorized.');
    requireThat(typeof body.signedXdr === 'string' && body.signedXdr.length <= maximumBody, 400, 'Expected signed envelope XDR.');
    let signed;
    try { signed = checkedEnvelope(order, offer, body.signedXdr); }
    catch { throw new CheckoutError(400, 'The signed envelope does not match the quoted transaction and signer.'); }
    const installed = await deployment();
    requireThat(JSON.stringify(installed) === order.deployment, 409, 'Deployment evidence changed after quotation.');
    const observed = await reconcile(order, offer);
    if (observed.status !== 'prepared') return showOrder(observed, offer);
    requireThat(signable(offer) && clock() < order.expires_at, 409, 'The prepared transaction is no longer authorized.');
    // Persist the state before attempting the send. An interrupted or ambiguous send is
    // read-only on restart; the signed pending envelope is never stored or retransmitted.
    if (claim.run(order.id).changes === 1) {
      try { await request('sendTransaction', { transaction: signed.toXdr() }); }
      catch { /* A transport error says nothing about the disposition of the original hash. */ }
      return showOrder(await reconcile(getOrder.get(order.id), offer), offer);
    }
    return showOrder(getOrder.get(order.id), offer);
  }

  async function dispatch(req, res, route, orderMatch) {
    let status = 200;
    let value;
    try {
      requireThat(req.method === (orderMatch ? 'GET' : 'POST'), 400, orderMatch ? 'Expected GET.' : 'Expected POST.');
      const capability = req.headers.authorization?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
      const offer = capability && byCapability.get(sha256(capability));
      requireThat(offer, 401, 'Invalid signer session.');
      if (orderMatch) value = showOrder(await reconcile(orderFor(offer, orderMatch[1]), offer), offer);
      else if (route === '/bagle/v1/submit') value = await submit(offer, await readBody(req, ['orderId', 'signedXdr']));
      else {
        const body = await readBody(req, ['address', 'roomId', 'meetingId']);
        const identity = JSON.parse(offer.payload);
        requireThat((!Object.hasOwn(body, 'roomId') || body.roomId === identity.roomId) &&
          (!Object.hasOwn(body, 'meetingId') || body.meetingId === identity.meetingId), 403, 'Wrong signer session meeting.');
        requireThat(!embedded || !Object.hasOwn(body, 'address'), 403, 'Embedded quotes require atomic publication.');
        value = Object.hasOwn(body, 'address') ? await prepare(offer, body.address) : showOffer(offer);
      }
    } catch (error) {
      status = error instanceof CheckoutError ? error.status : 503;
      value = { error: error instanceof CheckoutError ? error.message : 'Checkout evidence or RPC is unavailable.' };
    }
    if (!res.destroyed && !res.writableEnded) {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(value));
    }
    return true;
  }

  async function sealHash({ context }) {
    return run(async () => {
      const order = latestOrder.get(context, 'seal');
      if (!order) return null;
      const observed = await reconcile(order, byContext.get(context, 'seal'));
      return observed.status === 'confirmed' ? observed.hash : null;
    });
  }

  function openSeal(meeting) {
    const identity = scopedIdentity(meeting);
    requireThat(clock() < expiresAt && Array.isArray(meeting.commitments) && meeting.commitments.length === 6,
      409, 'The seal cannot be offered.');
    for (const value of meeting.commitments) commitment(value);
    return openOffer('seal', meeting.context, { ...identity, commitments: meeting.commitments });
  }

  async function openCertificate(meeting) {
    const identity = scopedIdentity(meeting);
    const seal = latestOrder.get(meeting.context, 'seal');
    requireThat(clock() < expiresAt && seal?.status === 'confirmed', 409, 'A confirmed seal is required.');
    const { commitments } = JSON.parse(byContext.get(meeting.context, 'seal').payload);
    const statement = { ...identity, contractId, networkPassphrase, format: 'bagle/verdict/v1', rules,
      proof: structuredClone(meeting.proof), publicSignals: structuredClone(meeting.publicSignals) };
    await verifyProof(statement, meeting.context);
    commitment(statement.publicSignals[5]);
    requireThat(sealSignals.every((signal, index) => statement.publicSignals[signal] === commitments[index]),
      409, 'The proof does not use the confirmed commitments.');
    requireThat(!closing && clock() < expiresAt, 409, 'The operator signing authority is no longer active.');
    return openOffer('certify', meeting.context, { ...identity, commitments, proof: statement.proof,
      publicSignals: statement.publicSignals });
  }

  function handle(req, res) {
    const url = URL.parse(req.url, 'http://127.0.0.1');
    const route = url?.pathname;
    const match = orderRoute.exec(route ?? '');
    if (!match && route !== '/bagle/v1/quote' && route !== '/bagle/v1/submit') return false;
    return run(() => dispatch(req, res, route, match));
  }

  function close() {
    closing ??= Promise.allSettled([...active]).then(() => {
      issued.clear();
      if (!embedded) db.close();
    });
    return closing;
  }

  if (embedded) return {
    handle, close,
    prepareUnpublished({ operation, meeting, address }, publish) {
      return run(async () => {
        requireThat(typeof publish === 'function' && (operation === 'seal' || operation === 'certify'),
          400, 'Embedded orders require an operation and publication callback.');
        const capability = operation === 'seal' ? openSeal(meeting) : await openCertificate(meeting);
        const offer = byCapability.get(sha256(capability));
        requireThat(offer, 409, 'The unpublished offer was superseded.');
        return prepare(offer, address, order => publish(order, capability));
      });
    },
  };

  return {
    contractId, networkPassphrase, handle, close, sealHash,
    offerSeal(meeting) { return run(() => ({ signerUrl: openSeal(meeting) })); },
    abandonSeal({ context }) { return run(() => { abandon.run(context); }); },
    offerCertificate(meeting) { return run(async () => ({ supporterUrl: await openCertificate(meeting) })); },
  };
}

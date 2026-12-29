import { createHash, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { createEmbeddedCheckout } from './checkout.mjs';
import {
  checkDeployment, checkOrderEnvelope, checkSplitResult, contextFor, manifestDigest,
  networkPassphrase, prepareSplit, recipients, rules, validateRelease, validateSplitRecipients, verifyProof, verifyReceipt,
} from './operator.mjs';

export const verdictProfile = Object.freeze({id:rules, version:1, manifestDigest});
export const verdictEventSchema = 'bagle/ballot-commitments/7/v1';
const fixtureOnly = 'unaudited-offline-fixture';
const digest = value => createHash('sha256').update(value).digest('hex');
const identify = value => digest(JSON.stringify(value));
const encodeReceipt = receipt => Buffer.from(JSON.stringify(receipt, null, 2) + '\n');
const hash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const id = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(value);
const count = value => Number.isSafeInteger(value) && value > 0;
const account = value => typeof value === 'string' && /^G[A-Z2-7]{55}$/.test(value);
const stroops = value => typeof value === 'string' && /^[1-9][0-9]{0,18}$/.test(value);
const selectorKeys = ['projectId', 'buildId', 'productId', 'version'];
const operationRole = new Map([['purchase', 'buyer'], ['seal', 'signer'], ['certify', 'buyer']]);
const roles = new Set(['owner', 'creator', 'buyer', 'payee', 'operator', 'signer', 'auditor', 'sponsor']);
const readMethods = new Set(['getNetwork', 'getHealth', 'getLedgerEntries', 'getLatestLedger', 'getLedgers',
  'getTransaction', 'getTransactions', 'simulateTransaction']);

function requireThat(condition, message) {
  if (!condition) throw new Error(message);
}

function exact(value, keys) {
  requireThat(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)), 'Malformed checkout fields.');
}

function selection(value) {
  exact(value, selectorKeys);
  const {projectId, buildId, productId, version} = value;
  requireThat(id(projectId) && id(buildId) && id(productId) && count(version), 'Invalid product identity.');
  return {projectId, buildId, productId, version};
}

function eventKey(event) {
  exact(event, ['id', 'version']);
  requireThat(id(event.id) && count(event.version), 'Invalid event identity.');
  return {id:event.id, version:event.version};
}

function profileKey(profile) {
  exact(profile, ['id', 'version', 'manifestDigest']);
  requireThat(profile.id === rules && profile.version === 1 && profile.manifestDigest === manifestDigest, 'Wrong proof profile.');
  return verdictProfile;
}

function distinctRoleRecords(principals) {
  const actors = new Map();
  const identities = new Set();
  const addresses = new Set();
  for (const [credential, membership] of principals) {
    exact(membership, ['principalId', 'projectId', 'role', 'address']);
    const {principalId, projectId, role, address} = membership;
    const needsAddress = role === 'buyer' || role === 'payee' || role === 'signer' || role === 'sponsor';
    requireThat(credential && typeof credential === 'object' && !actors.has(credential) && id(principalId) &&
      id(projectId) && roles.has(role) && (needsAddress ? account(address) : address === null), 'Invalid checkout principal.');
    const identity = `${projectId}:${principalId}`;
    const wallets = `${projectId}:${address}`;
    requireThat(!identities.has(identity) && (address === null || !addresses.has(wallets)), 'Checkout roles must be distinct.');
    identities.add(identity);
    if (address !== null) addresses.add(wallets);
    actors.set(credential, {principalId, projectId, role, address});
  }
  return actors;
}

async function kitRequest(kit, method, route, capability, body) {
  const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]);
  Object.assign(req, {method, url:`/bagle/v1/${route}`,
    headers:{authorization:`Bearer ${capability}`, 'content-type':'application/json'}});
  let status, value;
  await kit.handle(req, {writeHead(code) { status = code; }, end(text) { value = JSON.parse(text); }});
  requireThat(status === 200, value?.error ?? 'Checkout evidence unavailable.');
  return value;
}

/** Trusted in-process, offline exercise only. Credentials are object identities provisioned by the host,
 * and fixtureRead supplies controlled synthetic observations. No network transport or wallet is installed. */
export function openCheckout({directory, principals, fixtureRead, clock = () => Math.floor(Date.now() / 1000)}) {
  requireThat(typeof directory === 'string' && directory && typeof fixtureRead === 'function' && typeof clock === 'function',
    'Expected a private checkout directory and local fixture reader.');
  const actors = distinctRoleRecords(principals);
  const legacy = new Map();
  const running = new Set();
  let closing;
  const db = new DatabaseSync(join(directory, 'checkout.sqlite'));
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY, fee_cap INTEGER NOT NULL, stopped INTEGER NOT NULL DEFAULT 0) STRICT;
    CREATE TABLE IF NOT EXISTS releases (project TEXT, build TEXT, spec TEXT NOT NULL, PRIMARY KEY(project, build)) STRICT;
    CREATE TABLE IF NOT EXISTS products (project TEXT, build TEXT, product TEXT, version INTEGER, spec TEXT NOT NULL,
      PRIMARY KEY(project, build, product, version)) STRICT;
    CREATE TABLE IF NOT EXISTS consents (pin TEXT, payee TEXT, PRIMARY KEY(pin, payee)) STRICT;
    CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, project TEXT NOT NULL, pin TEXT NOT NULL, context TEXT NOT NULL,
      operation TEXT NOT NULL, principal TEXT NOT NULL, payer TEXT NOT NULL, state TEXT NOT NULL,
      fee INTEGER NOT NULL, sequence TEXT NOT NULL, expires_at INTEGER NOT NULL, quote TEXT NOT NULL, legacy_id TEXT,
      resume_hash TEXT, reason TEXT, evidence TEXT,
      UNIQUE(context, operation), UNIQUE(payer, sequence)) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS checkout_receipt_once ON orders(evidence) WHERE evidence IS NOT NULL;
    CREATE INDEX IF NOT EXISTS checkout_project_orders ON orders(project, state, expires_at);
  `);
  const projectRow = db.prepare('SELECT * FROM projects WHERE id = ?');
  const releaseRow = db.prepare('SELECT spec FROM releases WHERE project = ? AND build = ?');
  const productRow = db.prepare('SELECT spec FROM products WHERE project = ? AND build = ? AND product = ? AND version = ?');
  const orderRow = db.prepare('SELECT * FROM orders WHERE id = ?');
  const matchedOrder = db.prepare('SELECT * FROM orders WHERE context = ? AND operation = ?');
  const consentRow = db.prepare('SELECT 1 FROM consents WHERE pin = ? AND payee = ?');
  const mark = db.prepare('UPDATE orders SET state = ?, reason = ?, evidence = ? WHERE id = ? AND state = ?');
  const expire = db.prepare(`UPDATE orders SET state = 'expired', reason = 'unclaimed-expiry', fee = 0
    WHERE project = ? AND state IN ('prepared', 'approved') AND expires_at <= ?`);
  const releaseFee = db.prepare(`UPDATE orders SET state = 'cancelled', reason = ?, fee = 0 WHERE id = ?
    AND state IN ('prepared', 'approved')`);

  function atomic(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  function when() {
    const now = clock();
    requireThat(count(now), 'Invalid checkout clock.');
    return now;
  }

  function actor(credential, projectId, ...allowed) {
    requireThat(!closing, 'Checkout is closed.');
    const member = actors.get(credential);
    requireThat(member?.projectId === projectId && allowed.includes(member.role), 'Forbidden checkout principal or project.');
    return member;
  }

  function releaseFor(projectId, buildId) {
    const stored = releaseRow.get(projectId, buildId);
    requireThat(stored, 'No reviewed release for this project and build.');
    return JSON.parse(stored.spec);
  }

  function productFor(key) {
    const {projectId, buildId, productId, version} = key;
    const stored = productRow.get(projectId, buildId, productId, version);
    requireThat(stored, 'No pinned product for this project and build.');
    return JSON.parse(stored.spec);
  }

  function active(terms) {
    requireThat(!projectRow.get(terms.projectId).stopped && when() < terms.expiresAt, 'Checkout is stopped or expired.');
  }

  function pinRelease(credential, input) {
    exact(input, ['projectId', 'buildId', 'buildDigest', 'release', 'maxPriceStroops', 'maxFeeStroops', 'aggregateFeeStroops', 'expiresAt', 'events']);
    const {projectId, buildId, buildDigest, maxPriceStroops, maxFeeStroops, aggregateFeeStroops, expiresAt} = input;
    actor(credential, projectId, 'owner');
    requireThat(id(projectId) && id(buildId) && hash(buildDigest) && stroops(maxPriceStroops) &&
      BigInt(maxPriceStroops) <= 9223372036854775807n && count(maxFeeStroops) && maxFeeStroops >= 100 &&
      maxFeeStroops <= 0xffffffff && count(aggregateFeeStroops) && aggregateFeeStroops >= maxFeeStroops &&
      aggregateFeeStroops <= 0xffffffff && count(expiresAt) && when() < expiresAt &&
      Array.isArray(input.events) && input.events.length <= 64, 'Invalid reviewed release bounds.');
    const release = validateRelease(input.release);
    const events = input.events.map(event => {
      exact(event, ['id', 'version', 'schema']);
      requireThat(id(event.id) && count(event.version) && event.schema === verdictEventSchema, 'Incompatible verdict event schema.');
      return {id:event.id, version:event.version, schema:event.schema};
    }).sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : a.version - b.version);
    requireThat(new Set(events.map(event => `${event.id}:${event.version}`)).size === events.length, 'Duplicate reviewed event.');
    const spec = {projectId, buildId, buildDigest, release, maxPriceStroops, maxFeeStroops, aggregateFeeStroops, expiresAt, events};
    const serialized = JSON.stringify(spec);
    return atomic(() => {
      db.prepare('INSERT OR IGNORE INTO projects (id, fee_cap) VALUES (?, ?)').run(projectId, aggregateFeeStroops);
      requireThat(projectRow.get(projectId).fee_cap === aggregateFeeStroops, 'Project aggregate fee cap is immutable.');
      db.prepare('INSERT OR IGNORE INTO releases VALUES (?, ?, ?)').run(projectId, buildId, serialized);
      requireThat(releaseRow.get(projectId, buildId).spec === serialized, 'Reviewed release is immutable.');
      return spec;
    });
  }

  function pinProduct(credential, key, configuration) {
    const selector = selection(key);
    const {projectId, buildId, productId, version} = selector;
    actor(credential, projectId, 'creator');
    const {kind} = configuration ?? {};
    requireThat(kind === 'ordinary' || kind === 'proven', 'Unknown checkout product kind.');
    exact(configuration, kind === 'proven' ? ['kind', 'recipients', 'event', 'profile'] : ['kind', 'recipients']);
    const policy = releaseFor(projectId, buildId);
    const split = validateSplitRecipients(configuration.recipients);
    const price = BigInt(split[0].stroops) + BigInt(split[1].stroops);
    requireThat(price <= BigInt(policy.maxPriceStroops), 'Product price exceeds the independently reviewed bound.');
    let binding = null;
    if (kind === 'proven') {
      const event = eventKey(configuration.event);
      const selected = policy.events.find(entry => entry.id === event.id && entry.version === event.version);
      requireThat(selected, 'Event is not reviewed for this release.');
      const profile = profileKey(configuration.profile);
      const canonical = recipients(policy.release);
      requireThat(canonical.every(([address, amount], index) =>
        split[index].address === address && BigInt(split[index].stroops) === amount), 'Verdict split differs from the pinned release.');
      binding = {event:selected, profile};
    }
    const terms = {format:'bagle/checkout/v2', evidence:fixtureOnly, ...selector, kind, buildDigest:policy.buildDigest,
      networkPassphrase, asset:'XLM', release:policy.release, priceStroops:String(price), recipients:split, binding,
      maxFeeStroops:policy.maxFeeStroops, aggregateFeeStroops:policy.aggregateFeeStroops, expiresAt:policy.expiresAt};
    active(terms);
    const spec = {...terms, pin:identify(terms)};
    const text = JSON.stringify(spec);
    return atomic(() => {
      db.prepare('INSERT OR IGNORE INTO products VALUES (?, ?, ?, ?, ?)').run(projectId, buildId, productId, version, text);
      requireThat(productRow.get(projectId, buildId, productId, version).spec === text, 'Product and split are immutable.');
      return spec;
    });
  }

  function inspect(credential, key) {
    const selector = selection(key);
    actor(credential, selector.projectId, 'owner', 'creator', 'buyer', 'payee', 'operator', 'signer', 'auditor');
    return productFor(selector);
  }

  function recipientTerms(credential, key, pin) {
    const selector = selection(key);
    const {address} = actor(credential, selector.projectId, 'payee');
    const terms = productFor(selector);
    requireThat(pin === terms.pin && terms.recipients.some(payee => payee.address === address), 'Wrong recipient terms.');
    return {terms, address};
  }

  function acceptSplit(credential, key, pin) {
    const {terms, address} = recipientTerms(credential, key, pin);
    atomic(() => {
      active(terms);
      db.prepare('INSERT OR IGNORE INTO consents VALUES (?, ?)').run(pin, address);
    });
  }

  function withdrawSplit(credential, key, pin) {
    const {address} = recipientTerms(credential, key, pin);
    atomic(() => {
      db.prepare('DELETE FROM consents WHERE pin = ? AND payee = ?').run(pin, address);
      db.prepare(`UPDATE orders SET state = 'cancelled', reason = 'payee-withdrew', fee = 0
        WHERE pin = ? AND state IN ('prepared', 'approved')`).run(pin);
    });
  }

  function requireConsents(terms) {
    requireThat(terms.recipients.every(payee => consentRow.get(terms.pin, payee.address)), 'All recipients must accept the pinned split.');
  }

  function meetingFor(terms, input) {
    exact(input, ['roomId', 'meetingId', 'event']);
    const {roomId, meetingId, event} = input;
    if (terms.binding) {
      const selected = eventKey(event);
      requireThat(selected.id === terms.binding.event.id && selected.version === terms.binding.event.version, 'Wrong product event.');
    } else requireThat(event === null, 'Ordinary products do not use proof events.');
    const statement = {gameId:terms.pin, roomId, meetingId, networkPassphrase, contractId:terms.release.contractId};
    return {...statement, context:contextFor(statement)};
  }

  function context(credential, key, identity) {
    return meetingFor(inspect(credential, key), identity);
  }

  async function verifyVerdict(credential, key, identity, evidence) {
    const terms = inspect(credential, key);
    requireThat(terms.binding, 'Ordinary products do not use proofs.');
    exact(evidence, ['profile', 'context', 'proof', 'publicSignals']);
    profileKey(evidence.profile);
    const {context, ...statement} = meetingFor(terms, identity);
    requireThat(evidence.context === context, 'Wrong product proof context.');
    const {proof, publicSignals} = structuredClone(evidence);
    await verifyProof({...statement, format:'bagle/verdict/v1', rules, proof, publicSignals}, context);
    return {context, proof:'valid', sourceInputs:'not established', ledgerInclusion:'not checked', payout:'not established'};
  }

  function read(terms, method, params) {
    requireThat(readMethods.has(method), 'Offline checkout has no ledger dispatch.');
    return fixtureRead({projectId:terms.projectId, buildId:terms.buildId, method, params});
  }

  function checkout(terms) {
    const key = identify([terms.projectId, terms.buildId]);
    let kit = legacy.get(key);
    if (!kit) {
      kit = createEmbeddedCheckout({database:db, namespace:key, pins:terms.release,
        request:(method, params) => read(terms, method, params), clock:when,
        maxFeeStroops:terms.maxFeeStroops, expiresAt:terms.expiresAt});
      legacy.set(key, kit);
    }
    return kit;
  }

  async function prepare(credential, key, identity, operation, input) {
    const selector = selection(key);
    requireThat(operationRole.has(operation), 'Unknown checkout operation.');
    const member = actor(credential, selector.projectId, operationRole.get(operation));
    const terms = productFor(selector);
    const meeting = meetingFor(terms, identity);
    const {context} = meeting;
    const {address:payer, principalId} = member;
    requireThat((terms.kind === 'ordinary') === (operation === 'purchase'), 'Operation does not match the pinned product.');
    requireThat(operation === 'seal' ? payer === terms.release.host : payer !== terms.release.host &&
      !terms.recipients.some(entry => entry.address === payer), 'Payer cannot act as verdict host or split recipient.');
    active(terms);
    requireConsents(terms);
    if (operation === 'purchase') {
      exact(input, ['sequence', 'feeStroops']);
      input = {sequence:input.sequence, feeStroops:input.feeStroops};
    } else if (operation === 'seal') {
      exact(input, ['commitments']);
      input = structuredClone(input);
    } else {
      exact(input, ['profile', 'context', 'proof', 'publicSignals']);
      profileKey(input.profile);
      requireThat(input.context === context && matchedOrder.get(context, 'seal')?.state === 'confirmed', 'A matching confirmed seal and proof context are required.');
      input = structuredClone(input);
    }
    const feeCap = operation === 'purchase' ? input.feeStroops : terms.maxFeeStroops;
    requireThat(count(feeCap) && feeCap <= terms.maxFeeStroops, 'Fee exceeds the per-order bound.');
    requireThat(!matchedOrder.get(context, operation), 'This operation and context already have an order.');
    const orderId = randomUUID();
    // Both callers publish under the writer transaction. The embedded checkout's original
    // XDR and the exposed quote/fee reservation either both commit or neither commits.
    function publish(prepared, legacyId, capability) {
      const quote = {orderId, ...selector, pin:terms.pin, context, operation, payer, networkPassphrase,
        recipients:operation === 'seal' ? [] : terms.recipients, priceStroops:operation === 'seal' ? '0' : terms.priceStroops,
        ...prepared, evidence:fixtureOnly};
      const quoted = {...quote, digest:identify(quote)};
      const fee = Number(prepared.feeStroops);
      requireThat(count(fee) && fee <= feeCap, 'Prepared fee exceeds its bound.');
      active(terms);
      requireConsents(terms);
      const now = when();
      requireThat(now < quoted.expiresAt, 'Checkout order is expired.');
      requireThat(!matchedOrder.get(context, operation), 'This operation and context already have an order.');
      requireThat(!db.prepare('SELECT 1 FROM orders WHERE payer = ? AND sequence = ?').get(payer, prepared.sequence),
        'Payer sequence is already exposed by another order.');
      expire.run(terms.projectId, now);
      const prior = db.prepare('SELECT COALESCE(SUM(fee), 0) AS fee FROM orders WHERE project = ?').get(terms.projectId).fee;
      requireThat(prior + fee <= terms.aggregateFeeStroops, 'Project aggregate fee bound exceeded.');
      db.prepare(`INSERT INTO orders (id, project, pin, context, operation, principal, payer, state, fee, sequence, expires_at,
        quote, legacy_id, resume_hash) VALUES (?, ?, ?, ?, ?, ?, ?, 'prepared', ?, ?, ?, ?, ?, ?)`)
        .run(orderId, terms.projectId, terms.pin, context, operation, principalId, payer, fee, prepared.sequence, quoted.expiresAt,
          JSON.stringify(quoted), legacyId, capability === null ? null : digest(capability));
      return {quote:quoted, resume:capability};
    }

    if (operation !== 'purchase') {
      return checkout(terms).prepareUnpublished({operation, meeting:{...meeting, ...input}, address:payer}, (order, capability) => {
        requireThat(order.status === 'prepared' && order.unsignedXdr && order.address === payer, 'The legacy quote is not signable.');
        return publish({hash:order.hash, unsignedXdr:order.unsignedXdr, sequence:order.sequence,
          feeStroops:order.maxFeeStroops, expiresAt:order.expiresAt}, order.orderId, capability);
      });
    }
    const deployed = await checkDeployment((method, params) => read(terms, method, params), terms.release);
    requireThat(deployed, 'Reviewed testnet deployment is unavailable.');
    const anchor = await read(terms, 'getLatestLedger');
    const exposedAt = Number(anchor?.closeTime);
    requireThat(count(anchor?.sequence) && anchor.sequence >= deployed.ledger && hash(anchor.id) &&
      count(exposedAt) && exposedAt <= when(), 'No fixture exposure anchor.');
    const prepared = prepareSplit({payer, sequence:input.sequence, recipients:terms.recipients,
      feeStroops:feeCap, expiresAt:Math.min(when() + 180, terms.expiresAt), context});
    return atomic(() => publish({...prepared, archiveLedger:anchor.sequence, exposedAt}, null, null));
  }

  function accessible(credential, key, orderId, ...allowed) {
    const selector = selection(key);
    const member = actor(credential, selector.projectId, ...allowed);
    const terms = productFor(selector);
    requireThat(typeof orderId === 'string', 'Invalid checkout order.');
    const order = orderRow.get(orderId);
    requireThat(order?.project === selector.projectId && order.pin === terms.pin && order.quote &&
      ((member.role !== 'buyer' && member.role !== 'signer') ||
       (member.role === operationRole.get(order.operation) && member.principalId === order.principal &&
        member.address === order.payer)), 'Wrong checkout order.');
    return {terms, order, quote:JSON.parse(order.quote)};
  }

  function approve(credential, key, orderId, quoteDigest) {
    const {terms, quote} = accessible(credential, key, orderId, 'buyer', 'signer');
    atomic(() => {
      active(terms);
      requireConsents(terms);
      requireThat(when() < quote.expiresAt, 'Checkout order is expired.');
      requireThat(quoteDigest === quote.digest && mark.run('approved', null, null, orderId, 'prepared').changes === 1,
        'Buyer or signer approval must match one unused exact quote.');
    });
  }

  function cancel(credential, key, orderId) {
    const {terms} = accessible(credential, key, orderId, 'buyer', 'signer');
    const cancelled = atomic(() => {
      expire.run(terms.projectId, when());
      return releaseFee.run('payer-cancelled', orderId).changes === 1;
    });
    requireThat(cancelled, 'Checkout order is already claimed or not cancellable.');
    return visible(orderId);
  }

  function checkedResume(order, value) {
    requireThat(order.legacy_id ? hash(value) && digest(value) === order.resume_hash : value === null,
      'Wrong checkout recovery handle.');
  }

  function visible(orderId) {
    const order = orderRow.get(orderId);
    const result = {orderId, status:order.state, evidence:fixtureOnly,
      ...(order.reason ? {reason:order.reason} : {})};
    if (order.state === 'confirmed' && order.operation !== 'seal') {
      result.entitlement = {orderId, productPin:order.pin, context:order.context, fixtureReceipt:order.evidence,
        ledgerInclusion:'not checked', payout:'not established'};
    }
    return result;
  }

  async function settle(terms, order, quote, observation) {
    if (!observation) return visible(order.id);
    if (observation.status === 'failed' || observation.status === 'conflict') {
      mark.run(observation.status, observation.failureReason ?? 'fixture-rejected', null, order.id, 'unconfirmed');
    } else if (observation.status === 'confirmed') {
      const receipt = order.operation === 'purchase' ? quote.hash :
        order.operation === 'certify' ? observation.receiptSha256 : null;
      if (order.operation === 'certify') {
        try {
          requireThat(observation.receipt?.certify?.hash === quote.hash &&
            observation.receipt.transfers.every(transfer => transfer.from === order.payer), 'Receipt does not bind the approved payer and order.');
          const bytes = encodeReceipt(observation.receipt);
          await verifyReceipt(bytes, {digest:receipt, context:order.context, pins:terms.release});
        } catch {
          mark.run('conflict', 'inconsistent-receipt', null, order.id, 'unconfirmed');
          return visible(order.id);
        }
      }
      atomic(() => {
        const used = receipt && db.prepare('SELECT id FROM orders WHERE evidence = ?').get(receipt);
        if (used && used.id !== order.id) mark.run('conflict', 'reused-receipt', null, order.id, 'unconfirmed');
        else mark.run('confirmed', null, receipt, order.id, 'unconfirmed');
      });
    }
    return visible(order.id);
  }

  async function observe(terms, order, quote, resume) {
    if (order.legacy_id) {
      const observed = await kitRequest(checkout(terms), 'GET', `orders/${order.legacy_id}`, resume);
      return settle(terms, order, quote, observed);
    }
    requireThat((await read(terms, 'getNetwork'))?.passphrase === networkPassphrase, 'Fixture network differs from the quote.');
    const result = await read(terms, 'getTransaction', {hash:quote.hash});
    if (!result) return visible(order.id);
    const {status, txHash, feeBump, ledger, createdAt, envelopeXdr, resultXdr} = result;
    const conflict = {status:'conflict', failureReason:'inconsistent-archive'};
    if ((txHash != null && txHash !== quote.hash) || (feeBump != null && feeBump !== false))
      return settle(terms, order, quote, conflict);
    if (status === 'NOT_FOUND') return visible(order.id);
    let checked;
    try {
      requireThat((status == null || status === 'SUCCESS' || status === 'FAILED') &&
        (ledger == null || (count(ledger) && ledger > quote.archiveLedger)) &&
        (createdAt == null || (count(Number(createdAt)) && Number(createdAt) >= quote.exposedAt &&
          Number(createdAt) <= quote.expiresAt)), 'Fixture record differs from the ordinary order.');
      if (envelopeXdr != null) checkOrderEnvelope(quote.unsignedXdr, envelopeXdr);
      if (status != null && resultXdr != null) checked = checkSplitResult(resultXdr, quote.feeStroops, status);
    } catch {
      return settle(terms, order, quote, conflict);
    }
    if (txHash == null || feeBump == null || ledger == null || createdAt == null || envelopeXdr == null || checked == null)
      return visible(order.id);
    return settle(terms, order, quote, {status:checked});
  }

  async function execute(credential, key, orderId, request) {
    const {terms, order, quote} = accessible(credential, key, orderId, 'operator');
    exact(request, ['resume', 'signedXdr']);
    const {resume, signedXdr} = request;
    checkedResume(order, resume);
    active(terms);
    requireThat(when() < quote.expiresAt && order.state === 'approved', 'Operator requires an unused, live approved order.');
    checkOrderEnvelope(quote.unsignedXdr, signedXdr);
    requireThat(await checkDeployment((method, params) => read(terms, method, params), terms.release),
      'Reviewed testnet deployment is unavailable.');
    atomic(() => {
      active(terms);
      requireConsents(terms);
      requireThat(when() < quote.expiresAt && mark.run('unconfirmed', null, null, orderId, 'approved').changes === 1,
        'Operator requires an unused, live approved order.');
    });
    if (order.legacy_id) {
      const observation = await kitRequest(checkout(terms), 'POST', 'submit', resume, {orderId:order.legacy_id, signedXdr});
      return settle(terms, order, quote, observation);
    }
    return observe(terms, order, quote, resume);
  }

  function reconcile(credential, key, orderId, resume) {
    const {terms, order, quote} = accessible(credential, key, orderId, 'operator');
    checkedResume(order, resume);
    if (order.state === 'unconfirmed') return observe(terms, order, quote, resume);
    return readStatus(terms, order);
  }

  function status(credential, key, orderId) {
    const {terms, order} = accessible(credential, key, orderId, 'buyer', 'signer', 'operator', 'auditor');
    return readStatus(terms, order);
  }

  function readStatus(terms, order) {
    if (order.state === 'prepared' || order.state === 'approved') {
      const now = when();
      if (order.expires_at <= now) expire.run(terms.projectId, now);
    }
    return visible(order.id);
  }

  async function receipt(credential, key, orderId, resume) {
    const {terms, order} = accessible(credential, key, orderId, 'buyer', 'auditor');
    requireThat(order.state === 'confirmed' && order.operation === 'certify', 'No confirmed verdict receipt for this order.');
    checkedResume(order, resume);
    const observed = await kitRequest(checkout(terms), 'GET', `orders/${order.legacy_id}`, resume);
    requireThat(observed.receipt && observed.receiptSha256 === order.evidence, 'Archived verdict receipt changed.');
    return {bytes:encodeReceipt(observed.receipt), digest:order.evidence, context:order.context};
  }

  function stop(credential, projectId) {
    actor(credential, projectId, 'owner', 'creator', 'operator');
    atomic(() => {
      requireThat(db.prepare('UPDATE projects SET stopped = 1 WHERE id = ?').run(projectId).changes === 1, 'Unknown checkout project.');
      db.prepare(`UPDATE orders SET state = 'cancelled', reason = 'project-stopped', fee = 0
        WHERE project = ? AND state IN ('prepared', 'approved')`).run(projectId);
    });
  }

  function operation(fn) {
    return (...args) => {
      const task = (async () => fn(...args))();
      running.add(task);
      const finish = () => running.delete(task);
      task.then(finish, finish);
      return task;
    };
  }

  return {pinRelease, pinProduct, inspect, acceptSplit, withdrawSplit, context, approve, cancel, status, stop,
    verifyVerdict:operation(verifyVerdict), prepare:operation(prepare), execute:operation(execute),
    reconcile:operation(reconcile), receipt:operation(receipt),
    close() {
      closing ??= Promise.allSettled([...running])
        .then(() => Promise.all([...legacy.values()].map(kit => kit.close())))
        .then(() => db.close());
      return closing;
    }};
}

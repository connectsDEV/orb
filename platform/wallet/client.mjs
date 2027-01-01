import { openCaptureStore, requireUnexpired } from './capture.mjs';
import { HOLD_REASON, NON_ZK_WARNING, requirePinnedSdk } from './policy.mjs';
import { snapshotEventSource } from './snapshot-events.mjs';

function openSnapshot(scope, capture, sdk, stellar) {
  const point = (hex) => sdk.pointFromBytes(Uint8Array.fromHex(hex));
  const accounts = new Map();
  for (const [address, account] of capture.accounts) {
    accounts.set(address, {
      auditorId: account.auditorId,
      spendingKey: point(account.spendingKey),
      viewingPublicKey: point(account.viewingPublicKey),
      spendableBalance: point(account.spendableBalance),
      receivingBalance: point(account.receivingBalance),
    });
  }
  // The SDK's existing parser takes parsed Stellar JS XDR objects. This source
  // is a complete, bounded snapshot, not a ChainClient or an RPC connection.
  const scVal = (base64) => stellar.xdr.ScVal.fromXDR(base64, 'base64');
  const events = capture.events.map((event) => ({
    id: event.id, ledger: event.ledger, txHash: event.txHash,
    topic: event.topic.map(scVal), value: scVal(event.value),
  }));
  const client = {
    cfg: { contracts: { token: scope.token } },
    server: snapshotEventSource(scope, events),
    async confidentialBalanceAt(address) {
      if (!accounts.has(address)) throw new Error('Address falls outside the approved capture.');
      return { account: accounts.get(address), latestLedger: scope.throughLedger };
    },
  };
  const registryKey = point(scope.auditor.publicKey);
  const identities = [registryKey];
  for (const account of accounts.values()) identities.push(account.spendingKey, account.viewingPublicKey);
  if (identities.some((key, i) => sdk.isIdentity(key) || identities.some((prior, j) => j < i && prior.equals(key)))) {
    throw new Error('The fixture must use distinct holder and auditor credentials.');
  }
  return { accounts, client, registryKey };
}

function validateHistory(scope, events, expectedCount) {
  if (events.length !== expectedCount || new Set(events.map(({ cursor }) => cursor)).size !== expectedCount) {
    throw new Error('Capture contains unsupported or duplicate events.');
  }
  const registered = new Set();
  for (const event of events) {
    if (event.type === 'register') {
      if (!scope.holders.includes(event.account) || registered.has(event.account) || event.auditorId !== scope.auditor.id) {
        throw new Error('Capture registration falls outside the approved auditor binding.');
      }
      registered.add(event.account);
    } else if (event.type === 'merge') {
      if (!registered.has(event.account)) throw new Error('Merge falls outside the registered scope.');
    } else if (event.type === 'transfer') {
      if (!registered.has(event.from) || !registered.has(event.to) || event.from === event.to) {
        throw new Error('Transfer must be between the two approved registered holders.');
      }
    } else if (event.type === 'deposit' || event.type === 'withdraw') {
      if (!registered.has(event.from) || event.from !== event.to || event.amount <= 0n) {
        throw new Error('Deposit or withdrawal does not match the approved holder scope.');
      }
    } else {
      throw new Error('This isolated wallet exercise does not support that event.');
    }
  }
  if (registered.size !== scope.holders.length) throw new Error('Capture is missing a holder registration.');
}

async function decodeHistory(scope, capture, sdk, stellar) {
  const snapshot = openSnapshot(scope, capture, sdk, stellar);
  const { events } = await sdk.fetchEvents(snapshot.client, { startLedger: scope.fromLedger });
  validateHistory(scope, events, capture.events.length);
  return { snapshot, events };
}

function viewCredential(value, modulus) {
  if (typeof value !== 'bigint' || value <= 0n || value >= modulus) {
    throw new Error('A valid credential for this approved wallet profile is required.');
  }
  return value;
}

async function recoverHolder(scope, snapshot, sdk, scalar) {
  const keys = sdk.deriveKeys(scalar, sdk.addressToField(scope.token));
  const account = snapshot.accounts.get(scope.holder);
  if (!keys.Y.equals(account.spendingKey) || !keys.PVK.equals(account.viewingPublicKey)) {
    throw new Error('Holder credential does not match this registered account.');
  }
  const engine = new sdk.StateEngine({
    client: snapshot.client, store: new sdk.MemoryStore(), keys,
    address: scope.holder, fromLedger: scope.fromLedger,
  });
  let state;
  try {
    state = await engine.sync();
  } catch {
    // The SDK divergence error includes spending openings; never propagate it.
    throw new Error('Holder recovery could not be reconciled with the captured commitments.');
  }
  return { keys, engine, state };
}

async function inspectCapture(scope, capture, sdk, stellar, scalar) {
  const { snapshot, events } = await decodeHistory(scope, capture, sdk, stellar);
  if (scope.role === 'auditor') return inspectAuditor(scope, snapshot, sdk, scalar, events);
  const { state } = await recoverHolder(scope, snapshot, sdk, scalar);
  return {
    role: 'holder', address: scope.holder, throughLedger: state.syncedLedger,
    receiving: state.receiving.v.toString(), spendable: state.spendable.v.toString(),
  };
}

function inspectAuditor(scope, snapshot, sdk, scalar, events) {
  if (!sdk.auditorPublicKey(scalar).equals(snapshot.registryKey)) {
    throw new Error('Auditor view credential does not match the approved registry key.');
  }
  const balances = new Map(scope.holders.map((address) => [address, {
    receiving: 0n, spendable: 0n,
    receivingCommitment: sdk.IDENTITY, spendableCommitment: sdk.IDENTITY,
  }]));
  const activity = [];
  for (const event of events) {
    const row = { type: event.type, ledger: event.ledger, txHash: event.txHash };
    if (event.type === 'register' || event.type === 'merge') {
      row.account = event.account;
      if (event.type === 'merge') {
        const balance = balances.get(event.account);
        balance.spendable += balance.receiving;
        balance.receiving = 0n;
        balance.spendableCommitment = balance.spendableCommitment.add(balance.receivingCommitment);
        balance.receivingCommitment = sdk.IDENTITY;
      }
    } else {
      row.from = event.from;
      row.to = event.to;
      const sender = balances.get(event.from);
      const recipient = balances.get(event.to);
      if (event.type === 'deposit') {
        recipient.receiving += event.amount;
        recipient.receivingCommitment = recipient.receivingCommitment.add(sdk.commit(event.amount, 0n));
        row.amount = event.amount.toString();
      } else {
        const decoded = event.type === 'transfer' ? sdk.auditTransfer(scalar, event) : sdk.auditWithdraw(scalar, event);
        const amount = event.type === 'transfer' ? decoded.amount : event.amount;
        if ((event.type === 'transfer' && !decoded.channelsAgree) || amount <= 0n || amount > sender.spendable ||
            sender.spendable - amount !== decoded.senderBalance) {
          throw new Error('Auditor channels and captured transaction amounts do not reconcile.');
        }
        sender.spendable -= amount;
        sender.spendableCommitment = sdk.commit(decoded.senderBalance, decoded.senderBlinding);
        if (event.type === 'transfer') {
          recipient.receiving += amount;
          recipient.receivingCommitment = recipient.receivingCommitment.add(sdk.commit(amount, decoded.rTransfer));
        }
        row.amount = amount.toString();
      }
    }
    activity.push(row);
  }
  for (const [address, balance] of balances) {
    const account = snapshot.accounts.get(address);
    if (!balance.spendableCommitment.equals(account.spendableBalance) ||
        !balance.receivingCommitment.equals(account.receivingBalance)) {
      throw new Error('Auditor replay does not match both captured account commitments.');
    }
  }
  return {
    role: 'auditor', throughLedger: scope.throughLedger, activity,
    balances: Array.from(balances, ([address, { receiving, spendable }]) => ({
      address, receiving: receiving.toString(), spendable: spendable.toString(),
    })),
  };
}

async function openInspectionStore({ sdk, stellar, ...profile }, validate) {
  requirePinnedSdk(sdk);
  const store = await openCaptureStore({ ...profile, validate });
  const { scope } = store;
  if (!stellar.StrKey.isValidContract(scope.token) || !stellar.StrKey.isValidContract(scope.auditor.registry) ||
      !scope.holders.every((address) => stellar.StrKey.isValidEd25519PublicKey(address))) {
    throw new Error('The approved scope contains invalid Stellar identifiers.');
  }
  return store;
}

/** Open an explicitly approved private browser profile using externally reviewed local SDK modules. */
export async function openWalletInspection({ sdk, stellar, ...profile }) {
  const store = await openInspectionStore({ sdk, stellar, ...profile },
    (scope, capture) => decodeHistory(scope, capture, sdk, stellar));
  const { scope } = store;
  return Object.freeze({
    role: scope.role,
    activation: 'held',
    holdReason: HOLD_REASON,
    nonZkWarning: NON_ZK_WARNING,
    saveCapture: store.save,
    forgetCapture: store.forget,
    async inspect(credential) {
      requireUnexpired(scope);
      const scalar = viewCredential(credential, sdk.FP_MODULUS);
      const view = await inspectCapture(scope, await store.restore(), sdk, stellar, scalar);
      requireUnexpired(scope);
      return view;
    },
  });
}

// Internal seam for the isolated lifecycle lab. Only reports or encoded operations
// leave this seam; the approved reader's inspection API stays read-only.
export async function inspectLifecycleCapture({ sdk, stellar, credential, requireScope, ...profile }, request) {
  let view;
  const store = await openInspectionStore({ sdk, stellar, ...profile }, async (scope, capture) => {
    view = await inspectCapture(scope, capture, sdk, stellar, scalar);
  });
  const { scope } = store;
  requireScope(scope);
  const scalar = viewCredential(credential, sdk.FP_MODULUS);
  if (request.kind === 'save') {
    await store.save(request.captureBytes);
    return view;
  }

  const capture = await store.restore();
  if (request.kind === 'restore') {
    view = await inspectCapture(scope, capture, sdk, stellar, scalar);
    requireUnexpired(scope);
    return view;
  }

  if (scope.role !== 'holder' || !['transfer', 'withdraw'].includes(request.kind)) {
    throw new Error('This capture cannot authorize the requested operation.');
  }
  const { snapshot } = await decodeHistory(scope, capture, sdk, stellar);
  const { keys, engine } = await recoverHolder(scope, snapshot, sdk, scalar);
  let opening;
  try {
    opening = await engine.spendableForProof();
  } catch {
    throw new Error('The spendable balance could not be verified against the captured commitment.');
  }
  const params = { keys, ...opening, amount: request.amount, kAudS: snapshot.registryKey };
  const witness = request.kind === 'transfer'
    ? sdk.buildTransferWitness({
      ...params, pvkB: snapshot.accounts.get(request.recipient).viewingPublicKey, kAudR: snapshot.registryKey,
    })
    : sdk.buildWithdrawWitness(params);
  requireUnexpired(scope);
  const operation = await request.prove(sdk, request.kind, witness);
  requireUnexpired(scope);
  return operation;
}

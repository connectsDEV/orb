import { createCipheriv, createDecipheriv, createHash, generateKeySync, randomBytes } from 'node:crypto';

export function captureDigest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function newBalance() {
  return { receiving: 0, spendable: 0 };
}

function encode(value) {
  return Buffer.from(JSON.stringify(value));
}

function associatedData(scope, metadata) {
  return encode([scope, metadata]);
}

function seal(key, aad, value) {
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(encode(value)), cipher.final()]);
  return [nonce, ciphertext, cipher.getAuthTag()].map((bytes) => bytes.toString('base64'));
}

function unseal(key, aad, envelope) {
  const [nonce, ciphertext, tag] = envelope.map((value) => Buffer.from(value, 'base64'));
  const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const pending = decipher.update(ciphertext);
  let tail;
  try {
    tail = decipher.final();
  } catch (cause) {
    throw new Error('Wallet ciphertext authentication failed.', { cause });
  }
  return JSON.parse(Buffer.concat([pending, tail]));
}

function positive(amount) {
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Invalid wallet amount.');
}

function inspect(scope, key, digest, bytes) {
  if (captureDigest(bytes) !== digest) throw new Error('Wallet capture digest mismatch.');
  const capture = JSON.parse(bytes);
  if (!encode(capture.scope).equals(encode(scope))) throw new Error('Wallet capture is outside the auditor scope.');
  const balances = new Map();
  const holders = new Set(scope.holders.map(({ id }) => id));
  const rows = capture.history;
  if (capture.through !== rows.length) throw new Error('Wallet capture history is incomplete.');

  for (const [index, { encrypted, ...row }] of rows.entries()) {
    const { sequence, type, account, to } = row;
    if (sequence !== index + 1 || !holders.has(account) || (type === 'transfer' && !holders.has(to))) {
      throw new Error('Wallet event sequence or scope is invalid.');
    }
    if (type === 'register') {
      if (balances.has(account)) throw new Error('Duplicate wallet registration.');
      balances.set(account, newBalance());
      continue;
    }
    const balance = balances.get(account);
    if (!balance) throw new Error('Wallet event precedes registration.');
    switch (type) {
      case 'deposit':
        positive(row.amount);
        balance.receiving += row.amount;
        break;
      case 'merge':
        balance.spendable += balance.receiving;
        balance.receiving = 0;
        break;
      case 'transfer': {
        const recipient = balances.get(to);
        if (!recipient || account === to) throw new Error('Invalid scoped wallet recipient.');
        const amount = unseal(key, associatedData(scope, row), encrypted);
        positive(amount);
        balance.spendable -= amount;
        recipient.receiving += amount;
        break;
      }
      case 'withdraw':
        positive(row.amount);
        balance.spendable -= row.amount;
        break;
      default:
        throw new Error('Unknown wallet event.');
    }
    if (balance.spendable < 0) throw new Error('Wallet replay encountered an overspend.');
  }

  if (balances.size !== holders.size || capture.terminal.length !== holders.size) {
    throw new Error('Wallet capture must cover both approved holders.');
  }
  // Replay derives balances only from history; terminal balances are independent inputs.
  for (const [index, { id }] of scope.holders.entries()) {
    const metadata = { type: 'terminal', account: id, through: capture.through };
    const terminal = unseal(key, associatedData(scope, metadata), capture.terminal[index]);
    const replayed = balances.get(id);
    if (terminal.receiving !== replayed.receiving || terminal.spendable !== replayed.spendable) {
      throw new Error('Wallet history does not reconcile with terminal balances.');
    }
  }
  return { through: capture.through, balances };
}

function openAuditReader(scope, key, approvedDigest) {
  if (typeof approvedDigest !== 'string' || !/^[a-f0-9]{64}$/.test(approvedDigest)) {
    throw new Error('Wallet auditor requires a reviewed capture digest.');
  }
  // The audit reader receives the scoped key and pin, not holder or operator capabilities.
  return Object.freeze({ inspect: (bytes) => inspect(scope, key, approvedDigest, bytes) });
}

/** Trusted in-memory simulator, not an OpenZeppelin wallet or a ledger adapter. */
export function createLocalWallet({ token, holders }) {
  if (!token || holders.length !== 2 || holders.some(({ id, consent }) => !id || !consent) ||
      holders[0].id === holders[1].id || holders[0].consent === holders[1].consent) {
    throw new Error('Wallet scope requires a dedicated token and two distinct holder consents.');
  }
  const scope = { format: 'bagle-local-wallet/1', token, holders: holders.map(({ id, consent }) => ({ id, consent })) };
  const key = generateKeySync('aes', { length: 256 });
  const history = [];
  const balances = new Map();
  const identities = new Map();
  let issued = 0;
  const record = (type, account, extra) => ({ sequence: history.length + 1, type, account, ...extra });
  for (const { id } of scope.holders) {
    balances.set(id, newBalance());
    identities.set(Object.freeze({}), id);
    history.push(record('register', id));
  }

  return Object.freeze({
    holders: Object.freeze([...identities.keys()]),
    deposit(account, amount) {
      positive(amount);
      const balance = balances.get(account);
      if (!balance) throw new Error('Deposit is outside the approved wallet scope.');
      if (amount > Number.MAX_SAFE_INTEGER - issued) throw new Error('Wallet fixture exceeds its amount range.');
      issued += amount;
      balance.receiving += amount;
      history.push(record('deposit', account, { amount }));
    },
    submit(holder, { type, to, amount }) {
      const account = identities.get(holder);
      if (!account) throw new Error('Wallet operation requires an authorized holder.');
      const balance = balances.get(account);
      if (type === 'merge') {
        balance.spendable += balance.receiving;
        balance.receiving = 0;
        history.push(record(type, account));
        return;
      }
      if (type !== 'transfer' && type !== 'withdraw') throw new Error('Unknown wallet operation.');
      positive(amount);
      if (amount > balance.spendable) throw new Error('Insufficient spendable wallet balance.');
      if (type === 'transfer') {
        const recipient = balances.get(to);
        if (!recipient || account === to) throw new Error('Transfer is outside the approved wallet scope.');
        const row = record(type, account, { to });
        history.push({ ...row, encrypted: seal(key, associatedData(scope, row), amount) });
        recipient.receiving += amount;
      } else {
        history.push(record(type, account, { amount }));
      }
      balance.spendable -= amount;
    },
    capture() {
      const through = history.length;
      const terminal = scope.holders.map(({ id }) => seal(
        key, associatedData(scope, { type: 'terminal', account: id, through }), balances.get(id),
      ));
      return encode({ scope, through, history, terminal });
    },
    openAuditor(approvedDigest) {
      return openAuditReader(scope, key, approvedDigest);
    },
  });
}

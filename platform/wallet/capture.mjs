import { hashPattern, OZ_COMMIT, requireDigest, SDK_COMMIT } from './policy.mjs';

export const MAX_CAPTURE_BYTES = 2 * 1024 * 1024;
const maxEvents = 100;
const accountPattern = /^G[A-Z2-7]{55}$/;
const contractPattern = /^C[A-Z2-7]{55}$/;
const pointPattern = /^[a-f0-9]{128}$/;
const cursorPattern = /^([0-9]{1,20})-([0-9]{1,10})$/;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();
const ledger = (n) => Number.isInteger(n) && n > 0 && n <= 0x7fffffff;
const u32 = (n) => Number.isInteger(n) && n >= 0 && n <= 0xffffffff;
const reference = (v) => typeof v === 'string' && /^[A-Za-z0-9._:-]{1,120}$/.test(v);
const matches = (v, pattern) => typeof v === 'string' && pattern.test(v);
const fields = (value, expected) => value && Object.keys(value).length === expected.length &&
  expected.every((key) => Object.hasOwn(value, key));
const captureFields = ['format', 'fixture', 'token', 'registry', 'auditorId', 'auditorPublicKey',
  'fromLedger', 'throughLedger', 'accounts', 'events'];
const pointFields = ['spendingKey', 'viewingPublicKey', 'spendableBalance', 'receivingBalance'];
const accountFields = ['address', 'auditorId', ...pointFields];
const eventFields = ['id', 'type', 'contractId', 'ledger', 'txHash', 'topic', 'value'];
const scopeFields = ['format', 'fixture', 'review', 'sdkCommit', 'protocolCommit', 'captureSha256',
  'role', 'holders', 'token', 'auditor', 'fromLedger', 'throughLedger', 'expiresAt'];
const holderScopeFields = [...scopeFields, 'holder'];

export function parseExactJson(text) {
  const document = JSON.parse(text);
  // JSON.parse alone silently discards duplicate member names, including
  // escaped aliases. Exact compact encoding leaves no discarded bytes to save.
  if (JSON.stringify(document) !== text) throw new Error('Expected exact compact JSON without duplicate keys or aliases.');
  return document;
}

function cacheKey(approvedScopeDigest) {
  if (!matches(approvedScopeDigest, hashPattern) || approvedScopeDigest.length !== 64) {
    throw new Error('Approved scope SHA-256 is required for profile storage.');
  }
  return `bagle:wallet:capture:1:${approvedScopeDigest}`;
}

export function forgetLocalCapture({ approvedScopeDigest, storage }) {
  storage.removeItem(cacheKey(approvedScopeDigest));
}

export function requireUnexpired(scope) {
  if (Date.now() >= scope.expiresAt) throw new Error('Wallet inspection authority expired.');
}

// The digest comes from the separately authorized profile, never from the selected file.
export async function readInspectionScope(bytes, approvedScopeDigest) {
  if (bytes?.length > 8192) throw new Error('Wallet inspection scope is too large.');
  const checked = await requireDigest(bytes, approvedScopeDigest, 'Inspection scope');
  const scope = parseExactJson(decoder.decode(checked));
  const { holder, holders, role, expiresAt, auditor, token, fromLedger, throughLedger } = scope ?? {};
  if (!fields(scope, role === 'holder' ? holderScopeFields : scopeFields) ||
      scope.format !== 'bagle-wallet-scope/1' || scope.sdkCommit !== SDK_COMMIT || scope.protocolCommit !== OZ_COMMIT ||
      !reference(scope.fixture) || !reference(scope.review) || !matches(scope.captureSha256, hashPattern) ||
      !Array.isArray(holders) || holders.length !== 2 ||
      holders.some((entry) => !fields(entry, ['address', 'consent']) ||
        !matches(entry.address, accountPattern) || !reference(entry.consent)) ||
      holders[0].address === holders[1].address || holders[0].consent === holders[1].consent ||
      !matches(token, contractPattern) || !fields(auditor, ['registry', 'id', 'publicKey']) ||
      !matches(auditor.registry, contractPattern) || auditor.registry === token ||
      !u32(auditor.id) || !matches(auditor.publicKey, pointPattern) || /^0+$/.test(auditor.publicKey) ||
      !ledger(fromLedger) || !ledger(throughLedger) || fromLedger > throughLedger ||
      !Number.isSafeInteger(expiresAt) || !['holder', 'auditor'].includes(role) ||
      (role === 'holder' && !holders.some(({ address }) => address === holder))) {
    throw new Error('Invalid wallet inspection scope: one dedicated token, two separately consenting holders and a separate auditor are required.');
  }
  requireUnexpired(scope);
  return Object.freeze({
    cacheKey: cacheKey(approvedScopeDigest),
    fixture: scope.fixture,
    role,
    holder,
    holders: Object.freeze(holders.map(({ address }) => address)),
    token,
    auditor: Object.freeze({ registry: auditor.registry, id: auditor.id, publicKey: auditor.publicKey }),
    fromLedger,
    throughLedger,
    expiresAt,
    captureSha256: scope.captureSha256,
  });
}

export async function parseCapture(scope, bytes) {
  requireUnexpired(scope);
  if (bytes?.length > MAX_CAPTURE_BYTES) throw new Error('The approved local capture exceeds the wallet inspection limit.');
  const text = decoder.decode(await requireDigest(bytes, scope.captureSha256, 'Local capture'));
  const capture = parseExactJson(text);
  if (!fields(capture, captureFields) || capture.format !== 'bagle-wallet-capture/1' ||
      capture.fixture !== scope.fixture || capture.token !== scope.token ||
      capture.registry !== scope.auditor.registry || capture.auditorId !== scope.auditor.id ||
      capture.auditorPublicKey !== scope.auditor.publicKey || capture.fromLedger !== scope.fromLedger ||
      capture.throughLedger !== scope.throughLedger || !Array.isArray(capture.accounts) || capture.accounts.length !== 2 ||
      !Array.isArray(capture.events) || capture.events.length > maxEvents) {
    throw new Error('Capture does not cover the exact approved wallet scope and ledger interval.');
  }
  const accounts = new Map();
  for (const entry of capture.accounts) {
    if (!fields(entry, accountFields) || !scope.holders.includes(entry.address) || accounts.has(entry.address) ||
        entry.auditorId !== scope.auditor.id || !pointFields.every((key) => matches(entry[key], pointPattern))) {
      throw new Error('Capture has an unknown, duplicate or incorrectly enrolled holder.');
    }
    accounts.set(entry.address, entry);
  }
  let lastToid = -1n;
  let lastIndex = -1;
  for (const row of capture.events) {
    const id = typeof row?.id === 'string' && cursorPattern.exec(row.id);
    if (!id || !fields(row, eventFields) || row.type !== 'contract' || row.contractId !== scope.token ||
        !matches(row.txHash, hashPattern) ||
        !ledger(row.ledger) || row.ledger < scope.fromLedger || row.ledger > scope.throughLedger ||
        !Array.isArray(row.topic) || row.topic.length < 2 || row.topic.some((part) => typeof part !== 'string') ||
        typeof row.value !== 'string') {
      throw new Error('Capture contains a malformed or out-of-scope event.');
    }
    const toid = BigInt(id[1]);
    const index = Number(id[2]);
    if (Number(toid >> 32n) !== row.ledger || toid < lastToid || (toid === lastToid && index <= lastIndex)) {
      throw new Error('Capture events must have unique IDs in canonical ledger, transaction, operation and event order.');
    }
    lastToid = toid;
    lastIndex = index;
  }
  return { text, accounts, events: capture.events };
}

// Web Storage holds only the approved public ciphertext/event capture, never holder state or credentials.
export async function openCaptureStore({ scopeBytes, approvedScopeDigest, storage, validate }) {
  const scope = await readInspectionScope(scopeBytes, approvedScopeDigest);
  return {
    scope,
    async save(bytes) {
      const capture = await parseCapture(scope, bytes);
      if (validate) await validate(scope, capture);
      requireUnexpired(scope);
      storage.setItem(scope.cacheKey, capture.text);
    },
    async restore() {
      requireUnexpired(scope);
      const text = storage.getItem(scope.cacheKey);
      if (text === null) throw new Error('No approved capture saved; do not substitute an empty balance.');
      const capture = await parseCapture(scope, encoder.encode(text));
      requireUnexpired(scope);
      return capture;
    },
    forget() {
      forgetLocalCapture({ approvedScopeDigest, storage });
    },
  };
}

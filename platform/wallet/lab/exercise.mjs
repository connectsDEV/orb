import { createHash } from 'node:crypto';
import { isDeepStrictEqual as same } from 'node:util';
import { hashPattern, NON_ZK_WARNING, OZ_COMMIT, SDK_COMMIT } from '../policy.mjs';
import { auditorId, holders, registry, token } from './identity.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
const fixture = 'bagle-wallet-local-wasm-v1';
const roles = ['a', 'b', 'auditor'];
const contexts = [...roles, 'control'];
const eventTypes = ['register', 'register', 'deposit', 'merge', 'transfer', 'merge', 'withdraw'];
const check = ok => { if (!ok) throw new Error('Wallet rehearsal evidence refused.'); };

function scVal(hex) {
  check(typeof hex === 'string' && hex.length <= 65536 && /^(?:[0-9a-f]{2})+$/.test(hex));
  return Buffer.from(hex, 'hex').toString('base64');
}

// Local testutils does not produce ledger transaction identities. Only the order
// and XDR come from the host; these synthetic page coordinates never prove inclusion.
function eventAt({ topic, value }, ledger) {
  check(Array.isArray(topic) && topic.length >= 2 && topic.length <= 4);
  const toid = (BigInt(ledger) << 32n) + 4097n;
  return { type: 'contract', contractId: token, ledger, id: `${String(toid).padStart(19, '0')}-0000000000`,
    txHash: digest(`${fixture}:${ledger}:${JSON.stringify([topic, value])}`), topic: topic.map(scVal), value: scVal(value) };
}

/** Fixed private trial. Each named profile must be an independently provisioned
 * interactive browser capability. Start the original Wasm test only after consent.
 * A failed call ends this instance: do not resume from a partial host or retry. */
export async function exerciseWallet(config) {
  const timeout = new Error('Wallet rehearsal expired.');
  const interrupted = new Error('Wallet host stopped unexpectedly.');
  try {
    return await rehearse(config, timeout, interrupted);
  } catch (reason) {
    if (reason === timeout || reason === interrupted) throw reason;
    // Browser, process and driver errors can contain invocation data.
    throw new Error('Wallet rehearsal refused.');
  }
}

async function rehearse({ profiles, startHost, review, expiresAt, clock = Date.now }, timeout, interrupted) {
  check(typeof startHost === 'function' && typeof review === 'string' && hashPattern.test(review) &&
    Number.isSafeInteger(expiresAt) && new Set(contexts.map(role => profiles[role])).size === contexts.length &&
    contexts.every(role => typeof profiles[role] === 'function'));
  const start = clock();
  check(Number.isSafeInteger(start) && expiresAt > start && expiresAt - start <= 900_000);
  const controller = new AbortController();
  const { promise, reject } = Promise.withResolvers();
  const stop = () => {
    reject(interrupted);
    controller.abort();
  };
  const timer = setTimeout(() => {
    reject(timeout);
    controller.abort();
  }, expiresAt - start);
  try {
    return await Promise.race([promise, run(profiles, startHost, review, expiresAt, clock, start, controller.signal, stop)]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function run(profiles, startHost, review, expiresAt, clock, start, signal, stop) {
  let lastTime = start;
  const current = () => {
    signal.throwIfAborted();
    const now = clock();
    check(Number.isSafeInteger(now) && now >= lastTime && now < expiresAt);
    lastTime = now;
  };
  async function act(role, operation, input) {
    current();
    const result = await profiles[role](operation, input, signal);
    current();
    return result;
  }
  const consents = [];
  for (const role of contexts) {
    const result = await act(role, 'consent');
    const consent = result?.consent;
    check(result?.role === role && typeof consent === 'string' && /^[a-f0-9]{32}$/.test(consent) && !consents.includes(consent));
    consents.push(consent);
  }
  const publicKey = await act('auditor', 'publicKey');
  check(typeof publicKey === 'string' && /^[a-f0-9]{128}$/.test(publicKey) && !/^0+$/.test(publicKey));
  const auditor = { registry, id: auditorId, publicKey };
  const host = await startHost(signal, stop);
  let accounts = [];
  const events = [];
  async function invoke(step, data) {
    current();
    const result = await host(step, data);
    current();
    check(result?.step === step && Array.isArray(result.events) && Array.isArray(result.accounts));
    if (step === 'auditor' || step === 'finish') {
      check(result.events.length === 0 && same(result.accounts, accounts));
      return;
    }
    check(result.events.length === 1 && result.accounts.length === (step === 'register-a' ? 1 : 2));
    check(result.duplicateRefused === ['transfer', 'withdraw'].includes(step));
    accounts = result.accounts;
    events.push(eventAt(result.events[0], events.length + 1));
  }
  function cut() {
    const throughLedger = events.length;
    const capture = JSON.stringify({ format: 'bagle-wallet-capture/1', fixture, token, registry, auditorId,
      auditorPublicKey: publicKey, fromLedger: 1, throughLedger, accounts, events });
    const captureSha256 = digest(capture);
    return role => {
      const scope = JSON.stringify({ format: 'bagle-wallet-scope/1', fixture, review, sdkCommit: SDK_COMMIT,
        protocolCommit: OZ_COMMIT, role: role === 'auditor' ? 'auditor' : 'holder', token, auditor,
        holders: holders.map((address, i) => ({ address, consent: consents[i] })),
        ...(role === 'auditor' ? {} : { holder: holders[roles.indexOf(role)] }),
        fromLedger: 1, throughLedger, captureSha256, expiresAt });
      return { approvedScopeDigest: digest(scope), scope, capture };
    };
  }
  async function inspect(role, publication, reload = false) {
    const { scope, approvedScopeDigest, capture } = publication(role);
    const view = await act(role, reload ? 'restore' : 'save', { scope, approvedScopeDigest, ...(reload ? {} : { capture }) });
    check(view?.throughLedger === events.length);
    return view;
  }
  function balances(view, receiving, spendable) {
    check(view.receiving === String(receiving) && view.spendable === String(spendable));
  }
  await invoke('auditor', publicKey);
  for (const role of ['a', 'b']) await invoke(`register-${role}`, await act(role, 'register'));
  check(await act('a', 'deposit') === true);
  await invoke('deposit');
  const deposit = cut();
  balances(await inspect('a', deposit), 100, 0);
  check(await act('a', 'merge') === true);
  await invoke('merge-a');
  balances(await inspect('a', cut()), 0, 100);
  await invoke('transfer', await act('a', 'transfer'));
  const received = cut();
  balances(await inspect('a', received), 0, 63);
  balances(await inspect('b', received), 37, 0);
  check(await act('b', 'merge') === true);
  await invoke('merge-b');
  const merged = cut();
  balances(await inspect('b', merged), 0, 37);
  balances(await inspect('b', merged, true), 0, 37);
  await invoke('withdraw', await act('b', 'withdraw'));
  await invoke('finish');
  const terminal = cut();
  const controlKey = await act('control', 'unrelatedControl', deposit('auditor'));
  check(typeof controlKey === 'string' && /^[a-f0-9]{128}$/.test(controlKey) && controlKey !== publicKey);
  check(await act('control', 'forget') === true);
  let publicActivity;
  for (const role of roles) {
    const saved = await inspect(role, terminal);
    const restored = await inspect(role, terminal, true);
    check(same(saved, restored));
    if (role === 'auditor') {
      check(same(restored.activity.map(row => row.type), eventTypes) &&
        same(restored.activity.filter(row => row.amount !== undefined).map(row => row.amount), ['100', '37', '12']));
      publicActivity = restored.activity.map((row, i) => {
        const { type, ledger, txHash } = row;
        check(ledger === events[i].ledger && txHash === events[i].txHash);
        if (type === 'register' || type === 'merge') {
          check(row.account === holders[i === 0 || i === 3 ? 0 : 1]);
          return { type, ledger, txHash, account: row.account };
        }
        check(row.from === holders[type === 'withdraw' ? 1 : 0] && row.to === holders[type === 'deposit' ? 0 : 1]);
        return { type, ledger, txHash, from: row.from, to: row.to, ...(type === 'transfer' ? {} : { amount: row.amount }) };
      });
      check(restored.balances.length === 2);
      for (const [i, account] of restored.balances.entries()) {
        check(account.address === holders[i]);
        balances(account, 0, i === 0 ? 63 : 25);
      }
    } else balances(restored, 0, role === 'a' ? 63 : 25);
    const refusals = await act(role, 'refusals', role === 'auditor' ? { ...deposit(role), controlKey } : undefined);
    check(same(refusals, { missing: true, wrong: true, unrelated: true, tamper: true,
      missingRole: true, changedRole: true, readOnly: role === 'auditor' }));
    check(await act(role, 'forget') === true);
  }
  return { status: 'local-wasm-only', review, events: events.length, profiles: roles.length, recoveredProfiles: roles.length,
    token, registry, publicActivity, syntheticCoordinates: true, separateAuditControl: true,
    consentReferences: Object.fromEntries(contexts.map((role, i) => [role, digest(JSON.stringify([fixture, review, role, consents[i]]))])),
    duplicateTransfersRefused: 1, duplicateWithdrawalsRefused: 1, independentAuditMatched: true,
    networkVerified: false, signing: false, nonZkWarning: NON_ZK_WARNING };
}

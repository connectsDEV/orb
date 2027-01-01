import { NON_ZK_WARNING } from '../policy.mjs';
import { allowed, amounts, holders } from './identity.mjs';

const role = document.body.dataset.role;
const names = { a: 'Holder A', b: 'Holder B', auditor: 'Read-only auditor', control: 'Separate audit control' };
const labels = {
  consent: allowed(role, 'register') ? 'Consent to the dedicated auditor' : 'Accept read-only scope',
  unrelatedControl: 'Verify unrelated deposit history',
  publicKey: 'Enroll audit view', register: 'Register holder', deposit: `Deposit ${amounts.deposit} test units`,
  merge: 'Merge received balance', transfer: `Transfer ${amounts.transfer} test units to B`, withdraw: `Withdraw ${amounts.withdraw} test units`,
  save: 'Check and save public history', restore: 'Reload and recover balances',
  refusals: 'Check access limits', forget: 'Forget local history',
};
const button = document.querySelector('button');
const result = document.querySelector('output');
const status = document.querySelector('[role=status]');
const frame = document.querySelector('iframe');
document.querySelector('h1').textContent = names[role];
document.querySelector('blockquote').textContent = NON_ZK_WARNING;

// The short-lived parent is the only credential owner. A cold child has to
// reconstruct both balances using the stored public capture, not a state cache.
let credential, command, reply, active = false;
const started = Date.now();
function check(value) {
  if (!value || Date.now() - started >= 900_000) throw new Error('Local wallet request refused.');
}
function phase(value, text) {
  document.body.dataset.phase = value;
  status.textContent = text;
}
function reload() {
  return new Promise(resolve => {
    frame.addEventListener('load', resolve, { once: true });
    frame.contentWindow.location.reload();
  });
}

function showAudit({ balances, activity }) {
  const label = address => address === holders[0] ? 'Holder A' : address === holders[1] ? 'Holder B' : 'Unknown';
  const list = document.createElement('ol');
  for (const row of activity) {
    const item = document.createElement('li');
    const parties = row.account ? label(row.account) : `${label(row.from)} → ${label(row.to)}`;
    item.textContent = `${row.type} · ${parties}${row.amount === undefined ? '' : ` · ${row.amount} units`}`;
    list.append(item);
  }
  result.replaceChildren('Verified activity', list);
  for (const account of balances) {
    const line = document.createElement('div');
    line.textContent = `${label(account.address)} · Receiving ${account.receiving} · Spendable ${account.spendable}`;
    result.append(line);
  }
}

async function act(event) {
  if (!event.isTrusted || !command || active) return;
  active = true;
  button.disabled = true;
  const { operation, input } = command;
  command = null;
  phase('busy', 'Checking the local request…');
  try {
    if (operation === 'restore') await reload();
    const client = frame.contentWindow.walletClient;
    check(client && client.role === role);
    if (operation === 'consent') {
      check(!credential);
      credential = client.newCredential();
      reply = { role, consent: crypto.randomUUID().replaceAll('-', '') };
    } else {
      check(credential);
      reply = await client.perform(operation, input, credential);
    }
    check(reply !== undefined && !client.denied());
    if (operation === 'restore' || operation === 'save') {
      if (role === 'auditor') showAudit(reply);
      else result.textContent = `Receiving ${reply.receiving} · Spendable ${reply.spendable}`;
    }
    if (operation === 'forget') {
      credential = undefined;
      result.textContent = 'Local capture removed';
      frame.remove();
    }
    phase('complete', 'Local step complete');
  } catch {
    credential = reply = undefined;
    result.replaceChildren();
    frame.remove();
    phase('refused', 'Stopped. Do not repeat this operation.');
  } finally {
    active = false;
  }
}
button.addEventListener('click', act);

// Driven by a trusted operator through the browser control channel, not HTTP.
// The page never renders or stores the one-shot contract argument.
globalThis.walletLab = Object.freeze({
  prepare(operation, input) {
    check(document.body.dataset.phase === 'ready' && Object.hasOwn(labels, operation) && !active && !command);
    check((operation === 'consent') === !credential);
    check(allowed(role, operation));
    command = { operation, input };
    button.textContent = labels[operation];
    button.disabled = false;
    phase('offered', 'Review the next step');
  },
  take() {
    check(document.body.dataset.phase === 'complete' && !active && reply !== undefined);
    const value = reply;
    reply = undefined;
    phase(credential ? 'ready' : 'closed', credential ? 'Waiting for the operator' : 'Profile closed');
    return value;
  },
});
window.addEventListener('load', () => {
  const client = frame.contentWindow.walletClient;
  if (client?.role === role && !client.denied()) phase('ready', 'Waiting for the operator');
  else phase('refused', 'Profile initialization refused');
}, { once: true });

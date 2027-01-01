import { NON_ZK_WARNING } from '../policy.mjs';

const role = document.body.dataset.role;
const names = { a: 'Holder A', b: 'Holder B', auditor: 'Read-only auditor' };
const labels = {
  consent: role === 'auditor' ? 'Accept read-only scope' : 'Consent to the dedicated auditor',
  publicKey: 'Enroll audit view', register: 'Register holder', deposit: 'Deposit 100 test units',
  merge: 'Merge received balance', transfer: 'Transfer 37 test units to B', withdraw: 'Withdraw 12 test units',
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
      result.textContent = role === 'auditor'
        ? `Verified ${reply.activity.length} events · ${reply.balances.length} holders`
        : `Receiving ${reply.receiving} · Spendable ${reply.spendable}`;
    }
    if (operation === 'forget') {
      credential = undefined;
      result.textContent = 'Local capture removed';
      frame.remove();
    }
    phase('complete', 'Local step complete');
  } catch {
    credential = reply = undefined;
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
    if (role === 'auditor') check(['consent','publicKey','save','restore','refusals','forget'].includes(operation));
    if (role !== 'auditor') check(operation !== 'publicKey');
    if (role !== 'a') check(!['deposit','transfer'].includes(operation));
    if (role !== 'b') check(operation !== 'withdraw');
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

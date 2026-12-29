import { forgetLocalCapture, MAX_CAPTURE_BYTES } from './capture.mjs';
import { openWalletInspection } from './client.mjs';
import { HOLD_REASON, NON_ZK_WARNING } from './policy.mjs';

/** Mount only in a separately authorized, isolated local profile, never a game or agent page. */
export async function mountWalletInspection(root, profile) {
  const document = root.ownerDocument;
  function element(tag, text) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  }
  function button(text) {
    const node = element('button', text);
    node.type = 'button';
    return node;
  }
  const browser = document.defaultView;
  const title = element('h1', 'Bagle wallet — unaudited synthetic experiment');
  const hold = element('p', HOLD_REASON);
  const warning = element('p', NON_ZK_WARNING);
  const visible = element('p', 'Identities, transaction metadata, and public deposit and withdrawal amounts remain visible. Hidden balances are not guaranteed. Do not use real funds, accounts, or credentials.');
  const status = element('p');
  status.setAttribute('role', 'status');
  root.replaceChildren(title, hold, warning, visible, status);
  if (!browser.isSecureContext || !browser.crossOriginIsolated || browser.location.hostname !== '127.0.0.1') {
    status.textContent = 'Inspection needs a separately authorized, cross-origin isolated loopback profile.';
    return;
  }
  const forget = button('Forget saved capture');
  let wallet;
  try {
    wallet = await openWalletInspection({ ...profile, storage: browser.localStorage });
  } catch {
    status.textContent = 'The approved local scope, pinned SDK or private profile storage is unavailable. No inspection was opened.';
    root.append(forget);
    forget.addEventListener('click', () => {
      try {
        forgetLocalCapture({ approvedScopeDigest: profile.approvedScopeDigest, storage: browser.localStorage });
        status.textContent = 'Saved capture removed from this profile. No inspection was opened.';
      } catch {
        status.textContent = 'The profile’s saved capture could not be removed.';
      }
    });
    return;
  }

  const role = element('h2', wallet.role === 'holder' ? 'Holder recovery' : 'Read-only auditor — scoped activity');
  const captureLabel = element('label', 'Approved local capture ');
  const capture = element('input');
  capture.type = 'file';
  capture.accept = 'application/json,.json';
  captureLabel.append(capture);
  const save = button('Save capture in this profile');
  const keyLabel = element('label', wallet.role === 'holder' ? 'Synthetic holder root (hex) ' : 'Scoped auditor view credential (hex) ');
  const key = element('input');
  key.type = 'password';
  key.autocomplete = 'off';
  key.maxLength = 66;
  key.spellcheck = false;
  keyLabel.append(key);
  const inspect = button('Inspect saved capture');
  const view = element('pre');
  root.append(role, captureLabel, save, forget, keyLabel, inspect, view);
  const controls = [capture, save, forget, key, inspect];
  function action(control, operation) {
    control.addEventListener('click', async () => {
      for (const input of controls) input.disabled = true;
      view.textContent = '';
      status.textContent = '';
      try {
        status.textContent = await operation();
      } catch {
        status.textContent = 'Refused: the capture, role credential, or recovered state could not be verified for this profile. No data was shown.';
      } finally {
        key.value = '';
        for (const input of controls) input.disabled = false;
      }
    });
  }
  action(save, async () => {
    const file = capture.files[0];
    if (!file || file.size > MAX_CAPTURE_BYTES) throw new Error('Approved local capture required.');
    await wallet.saveCapture(new Uint8Array(await file.arrayBuffer()));
    capture.value = '';
    return 'Capture saved. Re-enter the profile credential to inspect it, including after reload.';
  });
  action(forget, () => {
    wallet.forgetCapture();
    capture.value = '';
    return 'Saved capture removed from this profile.';
  });
  action(inspect, async () => {
    const text = key.value;
    key.value = '';
    if (!/^(?:0x)?[a-fA-F0-9]{64}$/.test(text)) throw new Error('Profile credential required.');
    const report = await wallet.inspect(BigInt(text.startsWith('0x') ? text : `0x${text}`));
    view.textContent = JSON.stringify(report, null, 2);
    return 'Local capture inspected. This is not proof of wallet readiness or privacy.';
  });
}

import { forgetLocalCapture, readInspectionScope } from '../capture.mjs';
import { inspectLifecycleCapture, openWalletInspection } from '../client.mjs';
import { requirePinnedSdk } from '../policy.mjs';
import { amounts, auditorId, controlRegistry, holders, registry, token } from './identity.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const digest = async bytes => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();
const captureMismatch = 'Local capture: SHA-256 mismatch.';

async function requireRefusal(operation, expected) {
  try {
    await operation();
  } catch (error) {
    if (error?.message === expected) return;
  }
  throw new Error('The original reader did not refuse the negative case for the expected reason.');
}

// The control profile owns an unrelated registry credential. Only its public
// point crosses to the auditor; both sides use the same public deposit prefix.
async function checkUnrelatedAudit(sdk, stellar, credential, deposit, control) {
  const ownKey = sdk.pointToBytes(sdk.auditorPublicKey(credential)).toHex();
  const publicKey = control ? ownKey : deposit.controlKey;
  const manifest = JSON.parse(deposit.scope);
  const capture = JSON.parse(deposit.capture);
  if (manifest.role !== 'auditor' || capture.events.length !== 3 || publicKey === manifest.auditor.publicKey ||
      (!control && (ownKey !== manifest.auditor.publicKey || ownKey === publicKey))) {
    throw new Error('Expected a distinct deposit-only audit control.');
  }
  manifest.fixture = capture.fixture = 'unrelated-audit-control';
  manifest.auditor.registry = capture.registry = controlRegistry;
  manifest.auditor.publicKey = capture.auditorPublicKey = publicKey;
  const captureBytes = encoder.encode(JSON.stringify(capture));
  manifest.captureSha256 = await digest(captureBytes);
  const scopeBytes = encoder.encode(JSON.stringify(manifest));
  const scratch = new Map();
  const storage = { setItem: (key, value) => scratch.set(key, value), getItem: key => scratch.get(key) ?? null,
    removeItem: key => scratch.delete(key) };
  const wallet = await openWalletInspection({ sdk, stellar, storage, scopeBytes, approvedScopeDigest: await digest(scopeBytes) });
  try {
    await wallet.saveCapture(captureBytes);
    if (!control) {
      await requireRefusal(() => wallet.inspect(credential), 'Auditor view credential does not match the approved registry key.');
      return;
    }
    const view = await wallet.inspect(credential);
    if (view.activity.map(event => event.type).join() !== 'register,register,deposit' || view.activity[2].amount !== '100') {
      throw new Error('The unrelated audit control did not reconcile.');
    }
    return publicKey;
  } finally {
    wallet.forgetCapture();
  }
}

export async function openProfile({ sdk, stellar, role, credential, storage, prove }) {
  requirePinnedSdk(sdk);
  if (!['a','b','auditor','control'].includes(role)) throw new Error('Unknown lifecycle profile.');
  if (typeof credential !== 'bigint' || credential <= 0n || credential >= sdk.FP_MODULUS) {
    throw new Error('A valid credential for this lifecycle profile is required.');
  }
  if (role === 'control') {
    return Object.freeze({ unrelatedControl: deposit => checkUnrelatedAudit(sdk, stellar, credential, deposit, true) });
  }
  const holder = role === 'a' ? holders[0] : role === 'b' ? holders[1] : undefined;
  const reader = { sdk, stellar, storage };
  let current;

  function requireScope(scope) {
    if (scope.token !== token || scope.auditor.registry !== registry || scope.auditor.id !== auditorId ||
        !holders.every((address) => scope.holders.includes(address)) ||
        scope.role !== (holder ? 'holder' : 'auditor') || scope.holder !== holder) {
      throw new Error('The scope does not match this fixed lifecycle profile.');
    }
  }

  function requireCurrent() {
    if (!current) throw new Error('Save or restore an approved capture in this profile first.');
    return current;
  }

  async function checkCapture({ scopeBytes, approvedScopeDigest }, request) {
    if (!(scopeBytes instanceof Uint8Array)) throw new Error('Approved scope bytes required.');
    const input = { scopeBytes: new Uint8Array(scopeBytes), approvedScopeDigest };
    const view = await inspectLifecycleCapture({ ...reader, ...input, credential, requireScope }, request);
    if (current && current.approvedScopeDigest !== approvedScopeDigest) {
      forgetLocalCapture({ storage, approvedScopeDigest: current.approvedScopeDigest });
    }
    current = input;
    if (role === 'auditor') return view;
    const { receiving, spendable, throughLedger } = view;
    return { role, receiving, spendable, throughLedger };
  }

  function spend(request) {
    return inspectLifecycleCapture({ ...reader, ...requireCurrent(), credential, requireScope }, { ...request, prove });
  }

  const profile = {
    save({ scopeBytes, approvedScopeDigest, captureBytes }) {
      return checkCapture({ scopeBytes, approvedScopeDigest }, { kind: 'save', captureBytes });
    },
    restore(input) {
      return checkCapture(input, { kind: 'restore' });
    },
    forget() {
      if (!current) return;
      forgetLocalCapture({ storage, approvedScopeDigest: current.approvedScopeDigest });
      current = undefined;
    },
    async refusals(deposit) {
      const input = requireCurrent();
      const wallet = await openWalletInspection({ ...reader, ...input });
      await requireRefusal(() => wallet.inspect(), 'A valid credential for this approved wallet profile is required.');
      const wrong = credential === 1n ? 2n : 1n;
      await requireRefusal(() => wallet.inspect(wrong), holder
        ? 'Holder credential does not match this registered account.'
        : 'Auditor view credential does not match the approved registry key.');

      // Repin each negative input. A bad checksum must not mask a missing
      // role, a valid but different role, or an unrelated auditor enrollment.
      const manifest = JSON.parse(decoder.decode(input.scopeBytes));
      const negative = async (scope, request) => {
        const scopeBytes = encoder.encode(JSON.stringify(scope));
        return inspectLifecycleCapture({ ...reader, credential, requireScope, scopeBytes,
          approvedScopeDigest: await digest(scopeBytes) }, request);
      };
      const { role: ignored, ...withoutRole } = manifest;
      await requireRefusal(() => negative(withoutRole, { kind: 'restore' }),
        'Invalid wallet inspection scope: one dedicated token, two separately consenting holders and a separate auditor are required.');
      const changed = { ...manifest, role: holder ? 'auditor' : 'holder' };
      if (holder) delete changed.holder;
      else changed.holder = holders[0];
      await requireRefusal(() => negative(changed, { kind: 'restore' }),
        'The scope does not match this fixed lifecycle profile.');

      const scope = await readInspectionScope(input.scopeBytes, input.approvedScopeDigest);
      const unrelated = JSON.parse(storage.getItem(scope.cacheKey));
      unrelated.auditorId = auditorId + 1;
      for (const account of unrelated.accounts) account.auditorId = unrelated.auditorId;
      const captureBytes = encoder.encode(JSON.stringify(unrelated));
      const otherScope = { ...manifest, auditor: { ...manifest.auditor, id: unrelated.auditorId },
        captureSha256: await digest(captureBytes) };
      const scopeBytes = encoder.encode(JSON.stringify(otherScope));
      const other = await openWalletInspection({ ...reader, scopeBytes, approvedScopeDigest: await digest(scopeBytes) });
      await requireRefusal(() => other.saveCapture(captureBytes),
        'Capture registration falls outside the approved auditor binding.');

      // Modify the actual stored capture on read only, leaving the approved copy intact.
      const tampered = await openWalletInspection({
        ...reader, ...input, storage: {
          getItem(key) {
            const text = storage.getItem(key);
            return text === null ? null : text.replace(token, registry);
          },
        },
      });
      await requireRefusal(() => tampered.inspect(credential), captureMismatch);

      const readOnly = ['register', 'transfer', 'withdraw'].every((name) => !(name in profile));
      if (readOnly !== (role === 'auditor')) throw new Error('The lifecycle role has unexpected spend capabilities.');
      if (readOnly) {
        await checkUnrelatedAudit(sdk, stellar, credential, deposit, false);
        await requireRefusal(() => spend({ kind: 'withdraw', amount: 1n }),
          'This capture cannot authorize the requested operation.');
      }
      return { missing: true, wrong: true, unrelated: true, tamper: true, missingRole: true, changedRole: true, readOnly };
    },
  };

  if (role === 'auditor') {
    profile.publicKey = () => sdk.pointToBytes(sdk.auditorPublicKey(credential)).toHex();
  } else {
    profile.register = async () => {
      const keys = sdk.deriveKeys(credential, sdk.addressToField(token));
      return await prove(sdk, 'register', sdk.buildRegisterWitness(keys, holder));
    };
    if (role === 'a') {
      profile.transfer = async () => spend({ kind: 'transfer', amount: BigInt(amounts.transfer), recipient: holders[1] });
    } else {
      profile.withdraw = async () => spend({ kind: 'withdraw', amount: BigInt(amounts.withdraw) });
    }
  }
  return Object.freeze(profile);
}

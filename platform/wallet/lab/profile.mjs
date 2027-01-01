import { forgetLocalCapture } from '../capture.mjs';
import { inspectLifecycleCapture, openWalletInspection } from '../client.mjs';
import { requirePinnedSdk } from '../policy.mjs';
import { auditorId, holders, registry, token } from './identity.mjs';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const scopeMismatch = 'Inspection scope: SHA-256 mismatch.';
const captureMismatch = 'Local capture: SHA-256 mismatch.';

async function requireRefusal(operation, expected) {
  try {
    await operation();
  } catch (error) {
    if (error?.message === expected) return;
  }
  throw new Error('The original reader did not refuse the negative case for the expected reason.');
}

export async function openProfile({ sdk, stellar, role, credential, storage, prove }) {
  requirePinnedSdk(sdk);
  if (role !== 'a' && role !== 'b' && role !== 'auditor') throw new Error('Unknown lifecycle profile.');
  if (typeof credential !== 'bigint' || credential <= 0n || credential >= sdk.FP_MODULUS) {
    throw new Error('A valid credential for this lifecycle profile is required.');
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
    async refusals() {
      const input = requireCurrent();
      const wallet = await openWalletInspection({ ...reader, ...input });
      await requireRefusal(() => wallet.inspect(), 'A valid credential for this approved wallet profile is required.');
      const wrong = credential === 1n ? 2n : 1n;
      await requireRefusal(() => wallet.inspect(wrong), holder
        ? 'Holder credential does not match this registered account.'
        : 'Auditor view credential does not match the approved registry key.');

      // An unrelated, valid scope cannot borrow this profile's original approval.
      const unrelated = JSON.parse(decoder.decode(input.scopeBytes));
      unrelated.token = registry;
      unrelated.auditor.registry = token;
      await requireRefusal(() => openWalletInspection({
        ...reader, ...input, scopeBytes: encoder.encode(JSON.stringify(unrelated)),
      }), scopeMismatch);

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
      return { missing: true, wrong: true, unrelated: true, tamper: true, readOnly };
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
      profile.transfer = async () => spend({ kind: 'transfer', amount: 37n, recipient: holders[1] });
    } else {
      profile.withdraw = async () => spend({ kind: 'withdraw', amount: 12n });
    }
  }
  return Object.freeze(profile);
}

import * as sdk from '/sdk/index.js';
import { openProfile } from './profile.mjs';
import { allowed } from './identity.mjs';

const role = document.body.dataset.role;
const stellar = globalThis.StellarSdk;
const encode = text => new TextEncoder().encode(text);
let unexpectedPolicyViolation = false;
addEventListener('securitypolicyviolation', event => {
  // The pinned BB browser build tries an eval-based feature probe. The CSP
  // must refuse it; a denial anywhere else aborts this profile.
  if (event.disposition !== 'enforce' || event.effectiveDirective !== 'script-src' || event.blockedURI !== 'eval' ||
      event.sourceFile !== `${location.origin}/vendor/bb/index.js` || event.lineNumber !== 10965) {
    unexpectedPolicyViolation = true;
  }
});
const denied = () => unexpectedPolicyViolation || !crossOriginIsolated || !isSecureContext ||
  location.hostname !== '127.0.0.1' || parent === window;
let profile;

async function perform(operation, input, credential) {
  if (denied() || !allowed(role, operation)) throw new Error('Ineligible browser profile.');
  profile ??= await openProfile({ sdk, stellar, role, credential, storage: localStorage,
    prove: !allowed(role, 'register') ? undefined : async (...args) => (await import('./prove.mjs')).prove(...args) });
  switch (operation) {
    case 'deposit': case 'merge': return role !== 'auditor';
    case 'forget':
      if (role !== 'control') await profile.forget();
      profile = undefined;
      return localStorage.length === 0;
    case 'save': case 'restore': {
      const options = { scopeBytes: encode(input.scope), approvedScopeDigest: input.approvedScopeDigest };
      return operation === 'save' ? profile.save({ ...options, captureBytes: encode(input.capture) }) : profile.restore(options);
    }
    case 'refusals': return profile.refusals(input);
    case 'unrelatedControl': return profile.unrelatedControl(input);
    case 'publicKey': case 'register': case 'transfer': case 'withdraw': return profile[operation]();
    default: throw new Error('Unknown wallet step.');
  }
}

globalThis.walletClient = Object.freeze({ role, newCredential: () => sdk.randomScalar(), perform, denied });

import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { digest, requireCondition } from './binding.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest();
const localRp = sha('localhost');
const deny = () => { throw new Error('Invalid or expired local passkey consent.'); };
function decode(text, limit) {
  if (typeof text !== 'string' || !text || text.length > limit || !/^[a-zA-Z0-9_-]+$/.test(text)) deny();
  const bytes = Buffer.from(text, 'base64url');
  if (bytes.toString('base64url') !== text) deny();
  return bytes;
}

/** One isolated, pre-enrolled synthetic holder. The relying party obtains the
 * public credential from trusted setup, never from a proposed assertion. */
export function playerConsent({ origin, credentialId, publicKey, userHandle, clock = Date.now }, approve) {
  const url = new URL(origin);
  requireCondition(origin === url.origin && url.protocol === 'http:' && url.hostname === 'localhost' &&
    !!url.port && typeof approve === 'function', 'Expected a dedicated localhost origin and consent capability.');
  decode(credentialId, 1024);
  decode(userHandle, 86);
  const key = createPublicKey({ key: decode(publicKey, 512), format: 'der', type: 'spki' });
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails.namedCurve !== 'prime256v1') deny();
  let pending;
  return Object.freeze({
    challenge(request) {
      const intent = structuredClone(request);
      const expires = clock() + 60_000;
      const challenge = sha(digest('bagle/offline/player-consent/v1', [origin, credentialId,
        randomBytes(32).toString('hex'), expires, intent])).toString('base64url');
      pending = { intent, challenge, expires };
      return { challenge, rpId: url.hostname, allowCredentials: [{ id: credentialId, type: 'public-key' }],
        userVerification: 'required', timeout: 60_000 };
    },
    cancel() { pending = undefined; },
    confirm(assertion) {
      const current = pending;
      pending = undefined;
      if (!current || clock() >= current.expires || assertion?.type !== 'public-key' ||
          assertion.id !== credentialId || assertion.rawId !== credentialId ||
          (assertion.response?.userHandle != null && assertion.response.userHandle !== userHandle)) deny();
      const { clientDataJSON, authenticatorData, signature } = assertion.response;
      const raw = decode(clientDataJSON, 4096);
      const client = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
      if (client.type !== 'webauthn.get' || client.origin !== origin || client.challenge !== current.challenge ||
          client.crossOrigin !== false || client.topOrigin !== undefined) deny();
      const auth = decode(authenticatorData, 128);
      // This fixture requests no extensions or attestation, and requires UP + UV.
      if (auth.length !== 37 || !auth.subarray(0, 32).equals(localRp) || (auth[32] & 0xc5) !== 5 ||
          !verify('sha256', Buffer.concat([auth, sha(raw)]), key, decode(signature, 128))) deny();
      // Never accept a new intent alongside the assertion. The policy rechecks
      // its own clock, revision, Stop and durable obligation before recording it.
      return approve(current.intent);
    },
  });
}

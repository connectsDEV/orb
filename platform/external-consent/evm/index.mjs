import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { digest, exact, externalActionText, externalLinkText, OFFLINE_NETWORK_ID, policyFor, policyPin,
  requireCondition, time } from '../binding.mjs';
import { openStore } from '../registry.mjs';

const requireKit = createRequire(new URL('../../../kit/package.json', import.meta.url));
requireCondition(requireKit('viem/package.json').version === '2.58.15', 'The reviewed viem 2.58.15 installation is required.');
const { hashTypedData, recoverAddress } = requireKit('viem');
const { publicKeyToAddress } = requireKit('viem/accounts');

const domain = { name: 'Bagle Local Consent', version: '1', chainId: 31337, salt: `0x${digest(OFFLINE_NETWORK_ID)}` };
const displayField = [{ name: 'display', type: 'string' }];

// The original host journal is authoritative. This private operator only adds
// single-use check markers; it cannot perform or replace an original approval.
export function openEvmConsentCheck(path, approval, clock) {
  requireCondition(exact(approval, ['policy', 'approvedDigest']) && typeof clock === 'function',
    'A trusted local policy approval and clock are required.');
  const { terms, key } = policyFor(approval.policy);
  const { x, y } = key.export({ format: 'jwk' });
  const publicKey = Buffer.concat([Buffer.from(x, 'base64url'), Buffer.from(y, 'base64url')]);
  const address = publicKeyToAddress(`0x04${publicKey.toString('hex')}`).toLowerCase();
  const { projectId, expiresAt: policyExpiry } = terms;
  const location = realpathSync.native(path);
  const store = openStore(location);
  try {
    const { db, transact, close } = store;
    const scope = policyPin(store.id, terms);
    requireCondition(approval.approvedDigest === scope, 'External consent policy approval does not match.');
    const policyState = db.prepare('SELECT scope, at, stopped FROM external_consent_policy WHERE project = ?');
    transact(() => {
      requireCondition(policyState.get(projectId)?.scope === scope, 'The original host policy is not recorded.');
      db.exec(`CREATE TABLE IF NOT EXISTS external_consent_evm_check (
        scope TEXT NOT NULL, kind TEXT NOT NULL, request_id TEXT NOT NULL,
        PRIMARY KEY (scope, kind, request_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS external_consent_evm_clock (
        scope TEXT PRIMARY KEY, at INTEGER NOT NULL DEFAULT 0
      ) STRICT`);
      db.prepare('INSERT OR IGNORE INTO external_consent_evm_clock (scope) VALUES (?)').run(scope);
    });
    const clockState = db.prepare('SELECT at FROM external_consent_evm_clock WHERE scope = ?');
    const checkpoint = db.prepare('UPDATE external_consent_evm_clock SET at = ? WHERE scope = ?');
    const linkEvidence = db.prepare(`SELECT binding, session, expires_at, linked
      FROM external_consent_link WHERE project = ? AND id = ?`);
    const grantEvidence = db.prepare(`SELECT binding, link_id, expires_at, consent
      FROM external_consent_grant WHERE project = ? AND id = ?`);
    const checked = db.prepare(`SELECT 1 FROM external_consent_evm_check WHERE scope = ? AND kind = ? AND request_id = ?`);
    const record = db.prepare(`INSERT OR IGNORE INTO external_consent_evm_check (scope, kind, request_id) VALUES (?, ?, ?)`);

    async function check(kind, request, signature) {
      const isLink = kind === 'SessionLink';
      requireCondition(isLink || kind === 'ScopedAction', 'Unsupported typed consent kind.');
      const display = isLink ? externalLinkText(request) : externalActionText(request);
      requireCondition(request.projectId === projectId && request.scope === scope, 'Typed request is outside the pinned host policy.');
      const { session, issuedAt, expiresAt } = request;
      const linkId = isLink ? request.challenge : request.linkId;
      const requestId = isLink ? linkId : request.grantId;
      requireCondition(typeof signature === 'string' && signature.length === 132 && /^0x[0-9a-f]{128}1[bc]$/.test(signature),
        'Expected a lowercase typed signature with recovery byte 1b or 1c.');
      const typedDigest = hashTypedData({ domain, types: { [kind]: displayField }, primaryType: kind, message: { display } });
      const signerMatches = (await recoverAddress({ hash: typedDigest, signature })).toLowerCase() === address;
      const binding = digest(display);

      const denial = transact(() => {
        const saved = policyState.get(projectId);
        requireCondition(saved?.scope === scope, 'Original host policy is missing.');
        const now = clock();
        const { at } = clockState.get(scope);
        requireCondition(time(now) && now >= saved.at && now >= at, 'Invalid or rewound external consent clock.');
        // A denial after observing time must not let a restart revive an expired check.
        if (now > at) checkpoint.run(now, scope);
        if (saved.stopped) return 'Original host policy is stopped.';
        if (now < issuedAt) return 'Clock precedes the original consent request.';
        if (now >= expiresAt || now >= policyExpiry) return 'Typed consent request expired.';
        if (!signerMatches) return 'Typed signer does not match the pinned synthetic host key.';
        const link = linkEvidence.get(projectId, linkId);
        if (link?.linked !== 1 || link.session !== session) return 'No confirmed original host session link.';
        if (now >= link.expires_at) return 'Exact host session link expired.';
        if (isLink) {
          if (link.binding !== binding) return 'No exact confirmed original host session link.';
        } else {
          const grant = grantEvidence.get(projectId, requestId);
          if (grant?.consent !== 1 || grant.binding !== binding || grant.link_id !== linkId) {
            return 'No exact confirmed original host action consent.';
          }
          if (!checked.get(scope, 'SessionLink', linkId)) return 'The exact session link needs its own typed check.';
        }
        if (record.run(scope, kind, requestId).changes !== 1) return 'Typed consent check already recorded.';
      });
      requireCondition(!denial, denial);
      return { status: 'checked', kind, address, digest: typedDigest, authorization: 'held' };
    }

    return Object.freeze({ check, close });
  } catch (error) {
    store.close();
    throw error;
  }
}

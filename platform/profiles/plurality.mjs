import { contextFor, manifestDigest, rules, verifyProof } from '@bagle/game-kit/operator';
import { exact, scopeFor, scopeValues, sha256 } from './scope.mjs';

const format = 'bagle/plurality-event/v1';

// Allocate a synthetic local meeting per full event scope. This is not a room ID or a game API.
export function bindPluralityEvent(scope) {
  scope = scopeFor(scope);
  if (scope.networkId !== 'local') throw new Error('Plurality event binding is offline only.');
  const identity = Object.freeze({ networkPassphrase: 'local', contractId: 'local', gameId: 'plurality-event-v1',
    roomId: sha256([format, rules, manifestDigest, ...scopeValues(scope)]).slice(0, 32), meetingId: '1' });
  return Object.freeze({ format, rules, manifestDigest, scope, identity, context: contextFor(identity) });
}

export async function verifyPluralityEvent(record, expectedScope) {
  const binding = bindPluralityEvent(expectedScope);
  exact(record, ['format', 'rules', ...Object.keys(binding.identity), 'proof', 'publicSignals']);
  if (record.format !== 'bagle/verdict/v1' || record.rules !== rules ||
      !Object.entries(binding.identity).every(([field, value]) => record[field] === value)) {
    throw new Error('Wrong plurality event context.');
  }
  await verifyProof(record, binding.context);
  return Object.freeze({ status: 'valid', context: binding.context });
}

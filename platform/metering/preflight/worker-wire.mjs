import { isDeepStrictEqual } from 'node:util';

export const profile = Object.freeze({ id: 'orbit-cpu-meter-worker/v1', maxFrameBytes: 4096, stepMs: 60_000, runMs: 600_000 });
export const scopeFields = Object.freeze(['projectId', 'buildId', 'roomId', 'seatId', 'seatGeneration', 'approvalDigest', 'allocationId',
  'grantId', 'decisionId', 'generation', 'providerId', 'servedModel']);
export const choice = 'push'; // The native executable emits this synthetic sentinel, not model output.
export const pipeId = value => typeof value === 'string' && value.length === 32 && !/[^0-9a-f]/.test(value);
const scopeId = value => typeof value === 'string' && value.length >= 1 && value.length <= 256 && !/[^A-Za-z0-9._~:/@+=-]/.test(value);
const exact = (value, fields) => value != null && Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
export const validScope = scope => exact(scope, scopeFields) && scopeFields.every(field => field === 'seatGeneration'
  ? Number.isSafeInteger(scope[field]) && scope[field] > 0 : scopeId(scope[field]));

export function checkCommand(command) {
  if (!exact(command, ['action', 'scope', 'stepId', 'authorization', 'challenge'])) throw new Error('Invalid worker command.');
  const { action, scope, stepId, authorization, challenge } = command;
  if (!['first', 'continue', 'release'].includes(action) || !pipeId(stepId) || !pipeId(challenge) ||
    !validScope(scope) ||
    !(action === 'first' ? authorization === null : exact(authorization, ['stepId', 'cumulativeStroops']) &&
      pipeId(authorization.stepId) && authorization.cumulativeStroops === (action === 'continue' ? '20' : '35'))) {
    throw new Error('Invalid worker command.');
  }
}

export function encodeFrame(value) {
  const json = JSON.stringify(value);
  if (json.length >= profile.maxFrameBytes || /[^\x20-\x7e]|\\/.test(json)) throw new Error('Invalid worker frame.');
  return json + '\n';
}

export function encodeCommand(command) {
  checkCommand(command);
  return encodeFrame(command);
}

export function checkBinding(command, first, second) {
  const { action, stepId, challenge, authorization } = command;
  if (!first) return action === 'first';
  if (!isDeepStrictEqual(command.scope, first.scope) || challenge === first.challenge) return false;
  if (!second) return action === 'continue' && stepId !== first.stepId && authorization.stepId === first.stepId;
  return action === 'release' && stepId === second.stepId && authorization.stepId === stepId && challenge !== second.challenge;
}

export async function* readFrames(stream, { commands = false, onBytes } = {}) {
  let fragments = [], bytes = 0;
  for await (const chunk of stream) {
    onBytes?.();
    const end = chunk.indexOf(10);
    if (end !== -1 && end !== chunk.length - 1) throw new Error('Trailing worker input.');
    const part = end === -1 ? chunk : chunk.subarray(0, end);
    bytes += part.length;
    if (bytes >= profile.maxFrameBytes) throw new Error('Worker frame too large.');
    fragments.push(part);
    if (end === -1) continue;
    const frame = (fragments.length === 1 ? part : Buffer.concat(fragments, bytes)).toString('latin1');
    if (/[^\t\x20-\x7e]|\\/.test(frame)) throw new Error('Invalid worker frame.');
    // Parse first: stripping whitespace may not repair a malformed JSON token.
    const value = JSON.parse(frame);
    // Native commands allow horizontal whitespace outside strings, while the
    // native writer emits compact replies. Re-encoding rejects duplicates and
    // noncanonical numbers before a command or reply can qualify.
    const compact = commands ? frame.replace(/"[^"]*"|[ \t]+/g, token => token.startsWith('"') ? token : '') : frame;
    if (JSON.stringify(value) !== compact) throw new Error('Invalid worker frame.');
    if (commands) checkCommand(value);
    fragments = [];
    bytes = 0;
    yield value;
  }
  if (bytes !== 0) throw new Error('Truncated worker frame.');
}

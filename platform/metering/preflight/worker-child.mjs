import { isDeepStrictEqual } from 'node:util';
import { choice, encodeFrame, readFrames, scopeFields } from './worker-wire.mjs';

const stepId = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
const exact = (value, fields) => value != null && Object.keys(value).length === fields.length &&
  fields.every(field => Object.hasOwn(value, field));
const validScope = scope => exact(scope, scopeFields) && scopeFields.every(key => key === 'seatGeneration'
  ? Number.isSafeInteger(scope[key]) && scope[key] > 0 : typeof scope[key] === 'string' && scope[key].length > 0);
const matches = (proof, id, total) => isDeepStrictEqual(proof, { stepId: id, cumulativeStroops: total });

// One inert context. Entries are synthetic local markers, never model tokens.
const context = [];
function run(prompt, output) {
  const start = context.length;
  let promptIds = 0, decodeEntries = 0, sampleEntries = 0;
  while (promptIds < prompt) context.push(++promptIds);
  for (let outputId = 0; outputId < output; outputId++) {
    const decoded = context.at(-1) + 1;
    decodeEntries++;
    context.push(decoded % 16);
    sampleEntries++;
  }
  return { promptIds, outputIds: context.length - start - promptIds, decodeEntries, sampleEntries };
}

async function reply(frame) {
  await new Promise((resolve, reject) => process.stdout.write(encodeFrame(frame), error => error ? reject(error) : resolve()));
}

try {
  let scope, first, second;
  for await (const message of readFrames(process.stdin)) {
    if (!exact(message, ['action', 'scope', 'stepId', 'authorization']) || !stepId(message.stepId)) break;
    const { action, stepId: id, authorization } = message;
    if (!first && action === 'first' && validScope(message.scope) && authorization === null) {
      scope = message.scope;
      first = id;
      await reply({ action, stepId: id, counts: run(10, 2) });
    } else if (first && !second && action === 'continue' && isDeepStrictEqual(message.scope, scope) && id !== first &&
      matches(authorization, first, '20')) {
      second = id;
      await reply({ action, stepId: id, counts: run(0, 3) });
    } else if (second && action === 'release' && isDeepStrictEqual(message.scope, scope) && id === second &&
      matches(authorization, second, '35') && context.length === 15) {
      await reply({ action, stepId: id, choice });
      process.exitCode = 0;
      break;
    } else {
      break;
    }
  }
} catch {
  // Never echo rejected frame contents or built-in errors on the protocol.
}
process.exitCode ??= 1;

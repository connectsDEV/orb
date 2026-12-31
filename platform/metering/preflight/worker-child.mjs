import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { choice, encodeFrame, readFrames, scopeFields } from './worker-wire.mjs';

const pipeId = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
const exact = (value, fields) => value != null && Object.keys(value).length === fields.length &&
  fields.every(field => Object.hasOwn(value, field));
const validScope = scope => exact(scope, scopeFields) && scopeFields.every(key => key === 'seatGeneration'
  ? Number.isSafeInteger(scope[key]) && scope[key] > 0 : typeof scope[key] === 'string' && scope[key].length > 0);
const matches = (proof, id, total) => isDeepStrictEqual(proof, { stepId: id, cumulativeStroops: total });

// Markers remain private to this inert context. Only positions and sample ordinals go on the pipe.
function openContext() {
  const id = randomUUID().replaceAll('-', '');
  const positions = [];
  let pending, trace = [], sequence = 0;
  let prompted = 0, sampled = 0, decodes = 0, samples = 0;

  function record(event, fields) {
    trace.push({ event, context: id, sequence: ++sequence, ...fields });
  }

  function decode(promptLength) {
    const position = positions.length;
    const sample = pending?.ordinal ?? null;
    const length = sample === null ? promptLength : 1;
    decodes++;
    record('decode-entry', { position, length, sample });
    if (pending) {
      positions.push(pending.marker);
      pending = undefined;
    } else {
      for (let i = 0; i < promptLength; i++) positions.push(i + 1);
      prompted += positions.length - position;
    }
    record('decode-result', { position, length: positions.length - position, sample });
  }

  function sample() {
    const position = positions.length - 1;
    samples++;
    record('sample-entry', { position, sample: sampled + 1 });
    pending = { marker: (positions[position] + 1) % 16, ordinal: ++sampled };
    record('sample-result', { position, sample: pending.ordinal });
  }

  return {
    run(promptLength, outputLength, budget) {
      const start = { prompted, sampled, decodes, samples };
      if (promptLength) decode(promptLength);
      while (sampled - start.sampled < outputLength) {
        if (pending) decode(0);
        sample();
      }
      record('paused', { cumulativeStroops: budget });
      return { promptIds: prompted - start.prompted, outputIds: sampled - start.sampled,
        decodeEntries: decodes - start.decodes, sampleEntries: samples - start.samples };
    },
    authorize(proof) { record('authorized', { cumulativeStroops: Number(proof.cumulativeStroops) }); },
    release() { record('released'); },
    drain() {
      const events = trace;
      trace = [];
      return events;
    },
  };
}

async function reply(context, frame) {
  const encoded = encodeFrame({ ...frame, trace: context.drain() });
  await new Promise((resolve, reject) => process.stdout.write(encoded, error => error ? reject(error) : resolve()));
}

try {
  let scope, first, second, context;
  for await (const message of readFrames(process.stdin)) {
    if (!exact(message, ['action', 'scope', 'stepId', 'authorization', 'challenge']) ||
      !pipeId(message.stepId) || !pipeId(message.challenge)) break;
    const { action, stepId: id, authorization, challenge } = message;
    const envelope = { action, stepId: id, challenge };
    if (!first && action === 'first' && validScope(message.scope) && authorization === null) {
      scope = message.scope;
      first = id;
      context = openContext();
      await reply(context, { ...envelope, counts: context.run(10, 2, 20) });
    } else if (first && !second && action === 'continue' && isDeepStrictEqual(message.scope, scope) && id !== first &&
      matches(authorization, first, '20')) {
      second = id;
      context.authorize(authorization);
      await reply(context, { ...envelope, counts: context.run(0, 3, 35) });
    } else if (second && action === 'release' && isDeepStrictEqual(message.scope, scope) && id === second &&
      matches(authorization, second, '35')) {
      context.authorize(authorization);
      context.release();
      await reply(context, { ...envelope, choice });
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

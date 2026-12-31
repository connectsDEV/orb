import { checkBinding, choice, encodeFrame, readFrames } from './worker-wire.mjs';

// Markers remain private to this inert context. Only positions and sample ordinals go on the pipe.
function openContext(id) {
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
    record('decode-entry', { length, position, sample });
    if (pending) {
      positions.push(pending.marker);
      pending = undefined;
    } else {
      for (let i = 0; i < promptLength; i++) positions.push(i + 1);
      prompted += positions.length - position;
    }
    record('decode-result', { length: positions.length - position, position, sample });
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
  let first, second, context;
  const commands = readFrames(process.stdin, { commands: true });
  for await (const message of commands) {
    if (!checkBinding(message, first, second)) break;
    const { action, stepId, authorization, challenge } = message;
    const envelope = { action, stepId, challenge };
    if (action === 'release') {
      if (!(await commands.next()).done) break;
      context.authorize(authorization);
      context.release();
      await reply(context, { ...envelope, choice });
      process.exitCode = 0;
      break;
    }
    if (process.stdin.readableEnded || process.stdin.readableLength > 0) break;
    if (action === 'first') {
      first = message;
      context = openContext(challenge);
      await reply(context, { ...envelope, counts: context.run(10, 2, 20) });
    } else {
      second = envelope;
      context.authorize(authorization);
      await reply(context, { ...envelope, counts: context.run(0, 3, 35) });
    }
  }
} catch {
  // Never echo rejected frame contents or built-in errors on the protocol.
}
process.exitCode ??= 1;

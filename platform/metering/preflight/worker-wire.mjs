const maxFrameBytes = 4096;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export const scopeFields = ['projectId', 'buildId', 'roomId', 'seatId', 'seatGeneration', 'approvalDigest', 'allocationId',
  'grantId', 'decisionId', 'generation', 'providerId', 'servedModel'];
export const choice = 'push';

export function encodeFrame(value) {
  const line = JSON.stringify(value) + '\n';
  if (Buffer.byteLength(line) > maxFrameBytes) throw new Error('Worker frame too large.');
  return line;
}

export async function* readFrames(stream) {
  let fragments = [], bytes = 0;
  for await (const chunk of stream) {
    for (let offset = 0; offset < chunk.length;) {
      const end = chunk.indexOf(10, offset);
      const part = chunk.subarray(offset, end < 0 ? chunk.length : end);
      bytes += part.length;
      if (bytes >= maxFrameBytes) throw new Error('Worker frame too large.');
      fragments.push(part);
      if (end < 0) break;
      const frame = JSON.parse(utf8.decode(fragments.length === 1 ? part : Buffer.concat(fragments, bytes)));
      fragments = [];
      bytes = 0;
      offset = end + 1;
      yield frame;
    }
  }
  if (bytes !== 0) throw new Error('Truncated worker frame.');
}

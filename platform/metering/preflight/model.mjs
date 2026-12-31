import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { artifactRoot, verifyArtifactBytes } from '../../local-artifacts.mjs';

const metadataBudget = 16 * 1024 * 1024;
const sizes = [1, 1, 2, 2, 4, 4, 4, 1, null, null, 8, 8, 8];
const stringType = 8;
const arrayType = 9;
const decoder = new TextDecoder('utf-8', { fatal: true });

function requireModel(condition) {
  if (!condition) throw new Error('Unsupported or incomplete model metadata.');
}

// GGUF v3 metadata, little-endian. Do not evaluate the template or load weights.
// Table lengths describe vocabulary, never a prompt token count.
function metadata(bytes) {
  let offset = 0;
  function take(length) {
    const start = offset;
    requireModel(length <= bytes.length - start);
    offset += length;
    return start;
  }
  const uint = () => bytes.readUInt32LE(take(4));
  const count = () => Number(bytes.readBigUInt64LE(take(8)));
  function string() {
    const start = take(count());
    return bytes.subarray(start, offset);
  }
  requireModel(uint() === 0x46554747 && uint() === 3);
  const tensors = count(), fields = count();
  requireModel(tensors > 0 && tensors <= 100_000 && fields > 0 && fields <= 4096);
  const seen = new Set();
  const summary = { tensors, fields };
  for (let index = 0; index < fields; index++) {
    const raw = string();
    requireModel(raw.length > 0 && raw.length <= 256);
    const key = decoder.decode(raw);
    requireModel(!seen.has(key));
    seen.add(key);
    const type = uint();
    if (type === stringType) {
      const value = string();
      if (key === 'general.architecture') requireModel(decoder.decode(value) === 'qwen2');
      if (key === 'tokenizer.ggml.model') requireModel(decoder.decode(value) === 'gpt2');
      if (key === 'tokenizer.chat_template') {
        requireModel(value.length > 0 && value.length <= 1024 * 1024);
        decoder.decode(value);
        summary.templateBytes = value.length;
        summary.templateSha256 = createHash('sha256').update(value).digest('hex');
      }
    } else if (type === arrayType) {
      const item = uint(), length = count();
      requireModel(length <= 1_000_000);
      if (item === stringType) {
        for (let i = 0; i < length; i++) take(count());
        if (key === 'tokenizer.ggml.tokens') summary.vocabularySize = length;
        if (key === 'tokenizer.ggml.merges') summary.mergeCount = length;
      } else {
        requireModel(sizes[item]);
        take(length * sizes[item]);
      }
    } else {
      requireModel(sizes[type]);
      take(sizes[type]);
    }
    if (key === 'general.architecture' || key === 'tokenizer.ggml.model') requireModel(type === stringType);
  }
  requireModel(seen.has('general.architecture') && seen.has('tokenizer.ggml.model') && summary.templateSha256 &&
    summary.vocabularySize > 0 && summary.mergeCount > 0);
  return { ...summary, metadataEnd: offset };
}

/** The caller supplies a trusted, immutable directory. Resolve only the reviewed model leaf. */
export async function inspectModel(directory, model) {
  requireModel(model.file === 'qwen2.5-0.5b-instruct-q5_k_m.gguf');
  const root = await artifactRoot(directory);
  await verifyArtifactBytes(root, [model]);
  const handle = await open(join(root, model.file), 'r');
  try {
    const prefix = Buffer.allocUnsafe(Math.min(metadataBudget, model.bytes));
    let offset = 0;
    while (offset < prefix.length) {
      const { bytesRead } = await handle.read(prefix, offset, prefix.length - offset, offset);
      requireModel(bytesRead > 0);
      offset += bytesRead;
    }
    return metadata(prefix);
  } finally {
    await handle.close();
  }
}

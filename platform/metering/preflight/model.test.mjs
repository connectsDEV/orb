import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { inspectModel } from './model.mjs';

const file = 'qwen2.5-0.5b-instruct-q5_k_m.gguf';
const hash = data => createHash('sha256').update(data).digest('hex');
const u32 = value => { const bytes = Buffer.alloc(4); bytes.writeUInt32LE(value); return bytes; };
const length = n => Buffer.concat([u32(n), u32(0)]);
const string = text => Buffer.concat([length(Buffer.byteLength(text)), Buffer.from(text)]);
const textField = (key, text) => [string(key), u32(8), string(text)];
const words = (key, values) => [string(key), u32(9), u32(8), length(values.length), ...values.map(string)];
const template = 'inert private template';
const fields = [textField('general.architecture', 'qwen2'), textField('tokenizer.ggml.model', 'gpt2'),
  words('tokenizer.ggml.tokens', ['first', 'é', 'private']), words('tokenizer.ggml.merges', ['a b']),
  textField('tokenizer.chat_template', template)];
const header = entries => Buffer.concat([Buffer.from('GGUF'), u32(3), length(12), length(entries.length), ...entries.flat()]);

async function store(t, data) {
  const directory = await mkdtemp(join(tmpdir(), 'cpu-owner-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(join(directory, file), data);
  return { directory, pin: { file, bytes: data.length, sha256: hash(data) } };
}

test('local model inspection reads only the reviewed leaf and reports structural metadata, not private text', async t => {
  const data = header(fields);
  const { directory, pin } = await store(t, Buffer.concat([data, Buffer.from('not metadata')]));
  await writeFile(join(directory, 'unrelated'), 'not part of the receipt');
  assert.deepEqual(await inspectModel(directory, pin), { vocabularySize: 3, mergeCount: 1, tensors: 12, fields: 5,
    templateBytes: Buffer.byteLength(template), templateSha256: hash(template), metadataEnd: data.length });
  await assert.rejects(inspectModel(directory, { ...pin, sha256: '0'.repeat(64) }), /digest mismatch/);
  await assert.rejects(inspectModel(directory, { ...pin, file: '../other' }), /model metadata/);
  const cli = spawnSync(process.execPath, [fileURLToPath(new URL('./index.mjs', import.meta.url)), 'check-model', directory], { encoding: 'utf8' });
  assert.equal(cli.status, 1);
  assert.equal(cli.stdout, '');
  assert.match(cli.stderr, /Model inspection refused/);
  assert.doesNotMatch(cli.stderr, /cpu-owner-|private template/);
});

test('even a byte-matched artifact cannot claim metadata from duplicate, truncated or oversized tables', async t => {
  for (const data of [header([...fields, fields[4]]), header(fields).subarray(0, -1), header(fields.slice(0, -1)),
    header([...fields, [string('huge'), u32(9), u32(5), length(1_000_001)]])]) {
    const { directory, pin } = await store(t, data);
    await assert.rejects(inspectModel(directory, pin), /model metadata/);
  }
});

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

export const rules = 'plurality-7-v1';
 export const manifestDigest = '397169756c169ee9216f910cd051ae89843f488b754a943515b9c407ca3ac389';
 export const exampleDigest = '73ebf8fbdfc184b81adb805b80e8d124ed9220d4eafbfb6c6e680340766a04c0';
export const parameters = resolve(import.meta.dirname, 'parameters', rules);
const executable = resolve(import.meta.dirname, '../artifacts/verdict-prover' + (process.platform === 'win32' ? '.exe' : ''));
const witnesses = new Map();
 let active = 0;
export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

export function contextFor({ networkPassphrase = 'local', contractId = 'local', gameId, roomId, meetingId }) {
   if (typeof gameId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(gameId) ||
      typeof roomId !== 'string' || !/^[0-9a-f]{32}$/.test(roomId) ||
       typeof meetingId !== 'string' || !/^[1-9][0-9]{0,31}$/.test(meetingId))
    throw new Error('Invalid meeting identity.');
  return sha256(JSON.stringify(['bagle/ballot/v1', networkPassphrase, contractId, gameId, roomId, meetingId, rules]));
}

export function parameter(name) {
   const raw = readFileSync(resolve(parameters, 'manifest.json'));
   if (sha256(raw) !== manifestDigest) throw new Error('Not the reviewed parameter set.');
   const manifest = JSON.parse(raw);
  if (manifest.rules !== rules || !Object.hasOwn(manifest.sha256, name)) throw new Error('Unknown parameter.');
  const bytes = readFileSync(resolve(parameters, name));
  if (sha256(bytes) !== manifest.sha256[name]) throw new Error('Parameter digest mismatch.');
  return bytes;
}

export function available() {
  return existsSync(executable) && ['manifest.json', 'pk.bin', 'verification_key.json', 'vk-contract.json']
    .every(name => existsSync(resolve(parameters, name)));
}

// A child owns just one witness. Losing the pipe destroys the meeting; never
// restart a prover with a reconstructed opening or retry a disputed ballot.
function session() {
  const child = spawn(executable, ['serve', parameters], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: { SystemRoot: process.env.SystemRoot, TEMP: process.env.TEMP, TMP: process.env.TMP },
  });
  const replies = createInterface({ input: child.stdout, crlfDelay: Infinity });
   active++;
  let pending, handle, closed = false;
  const expiry = setTimeout(close, 30 * 60_000);
  function close() {
    if (closed) return;
    closed = true;
     active--;
    clearTimeout(expiry);
    if (handle) witnesses.delete(handle);
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error('Proof unavailable. This meeting cannot be certified.'));
    }
    replies.close();
    child.stdin.destroy();
    if (child.exitCode === null) child.kill();
  }
  for (const stream of [child, child.stdin, child.stdout, replies]) stream.on('error', close);
  child.once('exit', close);
  replies.on('line', line => {
    if (!pending || line.length > 16384) return close();
    let value;
    try { value = JSON.parse(line); } catch { return close(); }
    if (!value || value.error) return close();
    clearTimeout(pending.timer);
    pending.resolve(value);
    pending = null;
  });
  function request(message) {
    if (closed || pending) throw new Error('Proof unavailable.');
    return new Promise((resolve, reject) => {
      pending = { resolve, reject, timer: setTimeout(close, 30_000) };
      child.stdin.write(JSON.stringify(message) + '\n');
    });
  }
  return { request, close, retain(id) {
    if (closed || typeof id !== 'string' || !id || witnesses.has(id)) throw new Error('Invalid witness handle.');
    handle = id;
    witnesses.set(id, { request, close });
  } };
}

export async function seal({ points, ...identity }) {
  const context = contextFor(identity);
   if (!available() || active >= 8) throw new Error('Local prover unavailable.');
  parameter('pk.bin');
  parameter('verification_key.json');
  const pipe = session();
  try {
    const { handle, commitments } = await pipe.request({ op: 'seal', context, points });
    if (!Array.isArray(commitments) || commitments.length !== 6) throw new Error('Incomplete seal.');
    pipe.retain(handle);
    return { handle, commitments, context };
  } catch (error) {
    pipe.close();
    throw error;
  }
}

export async function prove({ handle, finalChoice, outcome }) {
  const pipe = witnesses.get(handle);
  if (!pipe) throw new Error('Meeting expired or already used.');
  witnesses.delete(handle);
  try {
    const { proof, publicSignals } = await pipe.request({ op: 'prove', handle, finalChoice, outcome });
    return { proof, publicSignals };
  } finally { pipe.close(); }
}

export async function discard(handle) {
  const pipe = witnesses.get(handle);
  if (!pipe) return;
  witnesses.delete(handle);
  try { await pipe.request({ op: 'discard', handle }); }
  finally { pipe.close(); }
}

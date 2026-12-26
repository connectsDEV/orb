import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const bundle = new URL('./crew/', import.meta.url);
const bundlePath = fileURLToPath(bundle);
const linkPath = fileURLToPath(new URL('crew.link', bundle));
const trustPath = fileURLToPath(new URL('trust.json', bundle));
const colors = { beacon: '#47dfc5', moth: '#b59afe', tess: '#ff786d' };
const sources = {
  harness: ['games/ship/upstream/rules.mjs', 'games/ship/game.mjs', 'games/ship/public/deck.mjs',
    'tools/rooms/room.mjs', 'tools/rooms/native.mjs'],
  runtime: ['src/Bagle.Cli/RoomBridge.cs','src/Bagle.Sdk/SeatAuthority.cs','src/Bagle.Sdk/GameHarnessContract.cs'],
};

function sourceDigest(kind) {
  const root = new URL('../../',import.meta.url);
  const inputs = sources[kind].map(path => {
    const data = readFileSync(new URL(path, root), 'utf8').replaceAll('\r\n', '\n');
    return `${createHash('sha256').update(data).digest('hex')}  ${path}\n`;
  });
  return createHash('sha256').update(inputs.join('')).digest('hex');
}

const read = (path) => JSON.parse(readFileSync(new URL(path, bundle), 'utf8'));

function verifySourcePins() {
  // Native reception verifies the archived bytes. Check the actual source inputs as well,
  // allowing checkout line endings without treating source hashes as binary attestation.
  const digests = {};
  for (const { pin } of read('crew.lock.json').selections) {
    if (!pin) continue;
    if (!Object.hasOwn(sources, pin.kind)) throw new Error(`Unexpected Night Shift dependency: ${pin.kind}.`);
    const digest = (digests[pin.kind] ??= sourceDigest(pin.kind));
    if (digest !== pin.digest) throw new Error(`Night Shift ${pin.kind} source differs from its pinned snapshot.`);
  }
}

export function loadPreset(executable) {
  const native = resolve(executable);
  const open = (...options) => {
    let output;
    try {
      output = execFileSync(native, ['crew', 'open', linkPath, bundlePath, '--trust', trustPath, ...options], {
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      throw new Error(error.stderr?.trim() || 'Could not run native Night Shift crew reception.', {
        cause: error,
      });
    }
    verifySourcePins();
    return output.trimEnd();
  };

  const text = open();
  const id = /^Review ID: ([a-f0-9]{64})\r?$/m.exec(text)?.[1];
  const digest = /^Crew ([a-f0-9]{64}); lock /m.exec(text)?.[1];
  if (!id || !digest) throw new Error('Invalid native Night Shift crew review.');
  const { title, cast } = read('crew.json');
  const roster = [
    { id: 'pilot', name: 'Pilot', color: '#ffc458', ai: false, trait: 'Human command' },
    ...cast.map(({ id, digest }) => {
      // The native preview already resolved and checked these digest-named companion files.
      const { name, voice } = read(`companions/${digest}.json`).persona;
      return { id, name, color: colors[id], ai: true, trait: voice };
    }),
  ];
  return {
    title,
    digest,
    review: { id, text },
    roster,
    accept(reviewId) {
      if (typeof reviewId !== 'string' || reviewId.length !== 64 || !/^[a-f0-9]+$/.test(reviewId)) {
        throw new Error('Expected a Night Shift review ID.');
      }
      const receipt = open('--accept', reviewId);
      if (reviewId !== id) throw new Error('Setup changed; reload the Night Shift review before accepting.');
      return JSON.parse(receipt.slice(receipt.lastIndexOf('\n') + 1));
    },
  };
}

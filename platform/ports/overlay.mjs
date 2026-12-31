import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

export const selections = Object.freeze({
  'kart-party': 'Hum2a/kart-party@18bf6325f1daff6d79be380fcad6602944bdf3b8',
  ionfall: 'Lunavael-Studios/IONFALL@4b7b7d477f238234714f66aee935cbda37651676',
  detention: 'brianzilla/orbit@5776d0fcffe89b38d93558bae630969bdf49e2fc',
  presort: 'snowmaker/recycling-sorter@69d4d2c64dc93c977b435c5912c9c06219dd7bc7',
  'cargo-crane': 'snowmaker/cargo-crane-operator@46200dbe5c43427e8b366e7fe9eacf3779ebcd76',
  'under-street': 'snowmaker/under-the-street@a8bfd728ce18a61726455ac066bbdab09cd51c81',
  fluffdown: 'mihirvasudev/fluffdown@f5a2045b2bfa30dc55bdad6c6f787d05d465d112',
  strada: 'Leonxlnx/Strada@49c6e860c5370dbeac152e8b1a59f57cb88c219a',
  'road-zipper': 'snowmaker/road-zipper@939afb99ad40b621e6339bdba4e8a67ffbaa0ea0',
  'grip-school': 'snowmaker/grip-school@c06633712730102292b171cd53f78c47ededa55e',
  'bay-pilot': 'snowmaker/bay-pilot@a963fc57c41d5c1d07d0e5964e92f53553031fe1',
});

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const ionScripts = new Set([
  'project.godot', 'core/online.gd', 'core/updater.gd', 'net/server_session.gd', 'bots/bot_brain.gd',
  'sim/sim_world.gd', 'core/boot.gd', 'net/protocol.gd',
]);
const ionReferences = new Set([
  'sim/player_command.gd', 'sim/action_input.gd', 'server/server_main.gd', 'net/transport.gd',
  'net/online/eos_runtime.gd', 'docs/toolchain.md', '.gitattributes', 'art/ASSETS.csv', 'audio/ASSETS.csv',
]);
const ionNotices = new Set([
  'licenses/THIRD_PARTY.md', 'licenses/game-icons-net.txt', 'licenses/kenney-animated-characters-3.txt',
  'licenses/quaternius-modular-scifi-megakit.txt', 'licenses/quaternius-scifi-essentials-kit.txt',
  'licenses/quaternius-ultimate-space-kit.txt', 'licenses/quaternius-universal-animation-library.txt',
  'licenses/quaternius-universal-base-characters.txt', 'addons/epic-online-services-godot/VENDORED.md',
  'LICENSE', 'licenses/OFL-Exo2.txt', 'licenses/OFL-Rajdhani.txt',
]);
const editable = (port, path) => port === 'ionfall' ? ionScripts.has(path) :
  /\.(?:[cm]?[jt]sx?|html)$/i.test(path) || path === 'server/drizzle/0000_private_drive.sql';
const referenceOnly = new Set(['scripts/build.sh', 'tools/landscape/terrain.py']);
const plain = path => typeof path === 'string' && !/[\\:\x00-\x1f]/.test(path) &&
  path.split('/').every(name => name && name !== '.' && name !== '..');
const fileKind = (port, path, role) => {
  if (!plain(path)) return false;
  if (port === 'ionfall') return role === 'notice' ? ionNotices.has(path) :
    role === 'source' && (ionScripts.has(path) || ionReferences.has(path));
  const name = basename(path);
  if (role === 'source') return editable(port, path) || referenceOnly.has(path) || name === 'package.json';
  if (role === 'notice') return /(?:licen[cs]e|credits|authors|notices?|readme|attribution|copying|copyright|ofl|films)/i.test(name) &&
    /(?:\.md|\.txt|\.rst|\.html|^[^.]+)$/i.test(name);
  return role === 'lock' && /^(?:package(?:-lock)?\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lock|deno\.lock)$/i.test(name);
};
const gitBlob = bytes => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const requireInput = (ok, message) => { if (!ok) throw new Error(message); };

/** Values in `blobs` must be original UTF-8 Git file bytes, not a checked-out text conversion.
 * Returns only the changed source files, never a game tree. No fetching, writing or execution. */
export function prepareOverlay(name, blobs) {
  requireInput(Object.hasOwn(selections, name) && blobs instanceof Map, 'Expected a reviewed port and its exact source set.');
  const read = file => readFileSync(new URL(`./${name}/${file}`, import.meta.url));
  const { repository, revision, inputs, edits } = JSON.parse(decoder.decode(read('overlay.json')));
  requireInput(`${repository}@${revision}` === selections[name], 'Source revision is not selected.');
  const files = new Map();
  for (const { path, blob, role } of inputs) {
    const original = blobs.get(path);
    requireInput(fileKind(name, path, role) && !files.has(path) && Buffer.isBuffer(original) && gitBlob(original) === blob,
      `Wrong, missing or disallowed pinned ${role}: ${path}`);
    decoder.decode(original);
    files.set(path, { role, original, parts: [], next: 0, last: -1 });
  }
  requireInput(files.size === blobs.size && inputs.some(i => i.role === 'notice') && edits.length,
    'Require the precise source and notice inventory and at least one edit.');
  for (const { path, offset, remove, insert } of edits) {
    const entry = files.get(path);
    requireInput(entry?.role === 'source' && editable(name, path) && Number.isSafeInteger(offset) && offset >= entry.next && offset > entry.last &&
      Number.isSafeInteger(remove) && remove >= 0 && offset + remove <= entry.original.length &&
      typeof insert === 'string' && insert.isWellFormed() && (remove || insert.length), `Invalid edit boundary: ${path}`);
    const chunk = entry.original.subarray(entry.next, offset);
    decoder.decode(chunk);
    entry.parts.push(chunk, Buffer.from(insert));
    entry.last = offset;
    entry.next = offset + remove;
  }
  const changes = new Map();
  for (const [path, { original, parts, next }] of files) {
    if (!parts.length) continue;
    const end = original.subarray(next);
    decoder.decode(end);
    const changed = Buffer.concat([...parts, end]);
    requireInput(!changed.equals(original), `No source effect: ${path}`);
    changes.set(path, changed);
  }
  const base = "from '../lease.mjs'";
  const adapter = decoder.decode(read('adapter.mjs'));
  requireInput(adapter.split(base).length === 2 && !files.has('bagle-lease.mjs') && !files.has('bagle-adapter.mjs'),
    'Invalid adapter import or target collision.');
  changes.set('bagle-adapter.mjs', Buffer.from(adapter.replace(base, "from './bagle-lease.mjs'")));
  changes.set('bagle-lease.mjs', readFileSync(new URL('./lease.mjs', import.meta.url)));
  return changes;
}

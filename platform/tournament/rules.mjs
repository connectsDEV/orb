import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { beacon, beaconBuild } from '@bagle/room/beacon';
import * as guest from '@bagle/practice-policy';
import * as rival from '@bagle/rival-policy';

export const digest = value => createHash('sha256').update(value).digest('hex');
const executable = name => digest(readFileSync(new URL(import.meta.resolve(name))));

export const rules = Object.freeze({
  version: 'beacon-mirror/1', ...beacon, ...beaconBuild,
  legs: 2, turnsPerLeg: 15, decisionMs: 500, turnMs: 3000,
  win: 3, draw: 1, loss: 0, qualify: 'joint-first', interruption: 'unranked-hold',
  entryFee: 0, prize: 0, spend: 0, providerCalls: 0,
});

// Reviewed, single-file, dependency-free strategies. No entrant-supplied loader or source.
const roster = [
  ['GuestPolicy', '@bagle/practice-policy', guest],
  ['RivalAuthor', '@bagle/rival-policy', rival],
];
export const pins = Object.freeze(roster.map(([author, name, policy]) => {
  if (policy.reference !== `${name}@0.1.0`) throw new Error('Wrong installed policy version.');
  return Object.freeze({ author, reference: policy.reference, digest: executable(name),
    limitation: policy.limitation, rules: rules.version });
}));

export function checkInstall() {
  for (const [i, [, name]] of roster.entries()) {
    if (executable(name) !== pins[i].digest) throw new Error('Changed policy executable.');
  }
}

export function choose(pin, projection) {
  return roster[pins.indexOf(pin)][2].choose(projection);
}

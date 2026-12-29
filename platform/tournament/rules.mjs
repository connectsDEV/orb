import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { beacon, beaconBuild } from '@bagle/room/beacon';

export const digest = value => createHash('sha256').update(value).digest('hex');

export const rules = Object.freeze({
  version: 'beacon-mirror/1', ...beacon, ...beaconBuild,
  legs: 2, turnsPerLeg: 15, decisionMs: 500, turnMs: 3000,
  win: 3, draw: 1, loss: 0, qualify: 'joint-first', interruption: 'unranked-hold',
  entryFee: 0, prize: 0, spend: 0, providerCalls: 0,
});

// Reviewed, single-file, dependency-free strategies. No entrant-supplied loader or source.
const roster = [
  { author: 'GuestPolicy', name: '@bagle/practice-policy',
    digest: 'de0665d70757d383186545c7246c0d64a266c1b0b07b54567b62a131b106c4ec' },
  { author: 'RivalAuthor', name: '@bagle/rival-policy',
    digest: '43390fd59437483280a41cb04c7a20a6be2393a5fdb0f592a879827ef10e3870' },
];

export function checkInstall() {
  for (const item of roster) {
    const entry = new URL(import.meta.resolve(item.name));
    const manifest = JSON.parse(readFileSync(new URL('./package.json', entry), 'utf8'));
    if (entry.href !== new URL('./index.mjs', entry).href || manifest.name !== item.name ||
        manifest.version !== '0.1.0' || manifest.exports !== './index.mjs' || digest(readFileSync(entry)) !== item.digest) {
      throw new Error('Changed policy executable or reference.');
    }
  }
}

// Check both packages before evaluating either, including the practice preflight.
checkInstall();
const policies = await Promise.all(roster.map(({ name }) => import(import.meta.resolve(name))));
export const pins = Object.freeze(roster.map(({ author, name, digest }, i) => {
  const { reference, limitation } = policies[i];
  if (reference !== `${name}@0.1.0`) throw new Error('Wrong installed policy version.');
  return Object.freeze({ author, reference, digest, limitation, rules: rules.version });
}));

export function practicePolicy() {
  checkInstall();
  return policies[0];
}

export function choose(pin, projection) {
  return policies[pins.indexOf(pin)].choose(projection);
}

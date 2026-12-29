import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createProfileRegistry, parsePublicProfileJson } from '@bagle/proof-profiles';

const [policyFile, publicDir, evidenceFile, ...extra] = process.argv.slice(2);
if (!policyFile || !publicDir || !evidenceFile || extra.length) {
  throw new Error('Usage: node verify-resource.mjs <trusted-policy.json> <public-setup-dir> <evidence.json>');
}
const json = async path => parsePublicProfileJson(await readFile(path));
const { review, scope } = await json(policyFile);
const definition = await json(join(publicDir, 'definition.json'));
const keyBytes = await readFile(join(publicDir, 'verification-key.json'));
const evidence = await readFile(evidenceFile);
const registry = createProfileRegistry({ reviews: [review] });
registry.register({ definition, keyBytes });
const binding = registry.bind({ ruleId: review.ruleId, version: review.version, scope });
const start = performance.now();
const result = await registry.verify(evidence, binding);
console.log(JSON.stringify({ ...result, verificationMs: performance.now() - start,
  verifierPeakKiB: process.resourceUsage().maxRSS, evidenceBytes: evidence.length, ledger: 'not_checked' }));

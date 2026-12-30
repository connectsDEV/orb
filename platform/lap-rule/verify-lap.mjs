import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createLapRuleRegistry, parsePublicProfileJson } from '@bagle/proof-profiles';

const [policyFile, setupDir, evidenceFile, ...extra] = process.argv.slice(2);
if (!policyFile || !setupDir || !evidenceFile || extra.length) {
  console.error('Usage: node verify-lap.mjs <trusted-policy.json> <public-setup-dir> <evidence.json>');
  process.exitCode = 1;
} else {
  try {
    const json = async path => parsePublicProfileJson(await readFile(path));
    const [{ review, challenge }, definition, keyBytes, evidence] = await Promise.all([
      json(policyFile), json(join(setupDir, 'definition.json')),
      readFile(join(setupDir, 'verification-key.json')), readFile(evidenceFile),
    ]);
    const registry = createLapRuleRegistry({ review, definition, keyBytes });
    const start = performance.now();
    const result = await registry.verify(evidence, challenge);
    console.log(JSON.stringify({ ...result, verificationMs: performance.now() - start,
      verifierPeakKiB: process.resourceUsage().maxRSS, evidenceBytes: evidence.length, ledger: 'not_checked' }));
  } catch {
    // A denial does not quote file contents and does not issue a ledger verdict.
    console.error('Lap proof denied.');
    process.exitCode = 1;
  }
}

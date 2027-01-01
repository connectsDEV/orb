import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { artifactRoot, requirePlainPath } from '../local-artifacts.mjs';
import { readContractInterval } from '../routes/rpc-audit.mjs';
import { MAX_CAPTURE_BYTES, parseCapture, parseExactJson, readInspectionScope, requireUnexpired } from './capture.mjs';
import { requireDigest } from './policy.mjs';
import { publicActivity } from './public-events.mjs';

const maxArchiveBytes = 8 * 1024 * 1024;
const check = ok => { if (!ok) throw new Error('Wallet history mismatch.'); };

// Compare only the public evidence. No key, private opening, proof, signed
// envelope, network endpoint or provider capability is accepted by this API.
export async function auditWalletExport(inputs, pins) {
  try {
    const { scopeBytes, captureBytes, archiveBytes } = inputs;
    const { scopeSha256, archiveSha256 } = pins;
    check(archiveBytes.length <= maxArchiveBytes);
    const scope = await readInspectionScope(scopeBytes, scopeSha256);
    check(scope.role === 'auditor');
    const capture = await parseCapture(scope, captureBytes);
    const checked = await requireDigest(archiveBytes, archiveSha256, 'Independent wallet archive');
    const archive = parseExactJson(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(checked));
    check(isDeepStrictEqual(Object.keys(archive).sort(), ['eventPages', 'ledgerPages', 'network', 'source']) &&
      ['local-fixture', 'unverified-rpc-export'].includes(archive.source));
    const events = readContractInterval(archive, scope);
    check(isDeepStrictEqual(events, capture.events));
    const activity = publicActivity(scope, events);
    requireUnexpired(scope);
    const { token, fromLedger, throughLedger, captureSha256 } = scope;
    return { status: 'public-history-matched', source: archive.source, token, fromLedger, throughLedger,
      scopeSha256, captureSha256, archiveSha256, ledgerInclusion: 'not-established', auditPass: false, publicActivity: activity };
  } catch {
    // The SDK's parse errors can include raw event material.
    throw new Error('Wallet public history refused.');
  }
}

async function readLocal(path, limit) {
  const name = resolve(path);
  await artifactRoot(dirname(name));
  const { size } = await requirePlainPath(name, false);
  check(size > 0 && size <= limit);
  return readFile(name);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length !== 5) {
    console.error('Usage: node platform/wallet/audit.mjs <scope> <capture> <archive> <scope-sha256> <archive-sha256>');
    process.exitCode = 2;
  } else {
    try {
      const [scope, capture, archive, scopeSha256, archiveSha256] = args;
      const [scopeBytes, captureBytes, archiveBytes] = await Promise.all([
        readLocal(scope, 8192), readLocal(capture, MAX_CAPTURE_BYTES), readLocal(archive, maxArchiveBytes),
      ]);
      console.log(JSON.stringify(await auditWalletExport({ scopeBytes, captureBytes, archiveBytes }, { scopeSha256, archiveSha256 })));
    } catch {
      console.error('Wallet public history refused. Check the reviewed files, digests and ledger interval.');
      process.exitCode = 1;
    }
  }
}

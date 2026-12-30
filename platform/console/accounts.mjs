import { readFileSync } from 'node:fs';
import { reconcilePurchases } from './purchases.mjs';
import { fingerprint, reconcile } from '../service-evidence/reconcile.mjs';
import { fields, check } from '../room/protocol.mjs';

export function reconcileAccounts(bytes, pin) {
  const cut = JSON.parse(bytes);
  check(fields(cut, ['project', 'purchases', 'report', 'observations']) && JSON.stringify(cut) === bytes &&
    fingerprint(cut) === pin && cut.project === cut.purchases.projectId);
  const sales = reconcilePurchases(cut.purchases);
  const service = reconcile(cut.report, cut.observations, fingerprint(cut.observations));
  check(service.projectId === cut.project);
  return { sales, service };
}

if (import.meta.main) {
  const [file, pin, ...extra] = process.argv.slice(2);
  if (!file || !pin || extra.length) {
    console.error('Usage: node platform/console/accounts.mjs accounts.json trusted-sha256');
    process.exitCode = 2;
  } else {
    try { console.log(JSON.stringify(reconcileAccounts(readFileSync(file, 'utf8'), pin))); }
    catch { console.error('Unverified local accounts. Check the original cut and trusted pin.'); process.exitCode = 1; }
  }
}

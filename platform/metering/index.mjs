import { openRegistry } from './core.mjs';

export { METERING_VERSION, meteringApprovalDigest, TARIFF } from './core.mjs';

export function openMeteringRegistry(path) {
  return openRegistry(path);
}

// Trusted Node operators only. Keep this entry point out of browser and room imports.
export { createCheckout } from './checkout.mjs';
export { checkDeployment, networkPassphrase, recipients, validateDeployment, validateRelease } from './ledger.mjs';
export { checkOrderEnvelope, checkSplitResult, prepareSplit, validateSplitRecipients } from './orders.mjs';
export { contextFor, manifestDigest, rules } from './proof.mjs';
export { verifyReceipt } from './receipt.mjs';
import { verifyProof as verifySnapshot } from './verify.mjs';

// Bind the context and the queued verification to the same immutable input.
export async function verifyProof(record, expectedContext) {
  return verifySnapshot(structuredClone(record), expectedContext);
}

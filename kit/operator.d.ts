import type { CheckoutOptions, ReleasePins } from './checkout.js';
import type { MeetingIdentity } from './server.js';

export { createCheckout } from './checkout.js';
export type { Checkout, CheckoutOptions, ReleasePins } from './checkout.js';

export const networkPassphrase: string;
export const manifestDigest: string;
export const rules: 'plurality-7-v1';

export interface DeploymentEvidence {
  readonly hash: string;
  readonly ledger: number;
  readonly applicationOrder: number;
  readonly envelopeXdr: string;
  readonly resultXdr: string;
  readonly metaXdr: string;
}

/** Validate operator-supplied pins, never a set supplied by the receipt itself. */
export function validateRelease(pins: unknown): ReleasePins;
export function validateDeployment(evidence: DeploymentEvidence, pins: ReleasePins): void;
export function checkDeployment(request: NonNullable<CheckoutOptions['request']>, pins: ReleasePins): Promise<DeploymentEvidence | null>;
export function recipients(pins: ReleasePins): readonly (readonly [address: string, stroops: bigint])[];
export function contextFor(meeting: MeetingIdentity & { networkPassphrase?: string; contractId?: string }): string;
export function verifyProof(record: unknown, expectedContext?: string): Promise<string>;
export function verifyReceipt(bytes: Uint8Array, options: {
  digest: string;
  context?: string;
  pins?: ReleasePins;
  rpc?: string;
}): Promise<{ status: 'valid' | 'corroborated' | 'unavailable'; context: string }>;

export interface SplitRecipient {
  readonly address: string;
  readonly stroops: string;
}
export function validateSplitRecipients(recipients: unknown): readonly SplitRecipient[];
/** Prepare only. Expiry is in Unix seconds, fee and amounts are in stroops. */
export function prepareSplit(options: {
  payer: string;
  sequence: string;
  recipients: readonly SplitRecipient[];
  feeStroops: number;
  expiresAt: number;
  context: string;
}): { hash: string; unsignedXdr: string; sequence: string; feeStroops: string; expiresAt: number };
export function checkOrderEnvelope(unsignedXdr: string, signedXdr: string): void;
export function checkSplitResult(resultXdr: string, feeStroops: string, status: 'FAILED' | 'SUCCESS'): 'failed' | 'confirmed';

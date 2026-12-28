import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Seal, VerdictProof } from './client.js';
import type { CheckoutAdapter, MeetingIdentity } from './server.js';

export interface ReleasePins {
  readonly contractId: string;
  readonly codeHash: string;
  readonly deployHash: string;
  readonly host: string;
  readonly author: string;
  readonly artist: string;
}

export interface CheckoutOptions {
  readonly storePath: string;
  readonly pins: ReleasePins;
  readonly rpcUrl?: string;
  readonly maxFeeStroops: string | number | bigint;
  /** End of the operator's preparation and submission authority, in Unix seconds. */
  readonly expiresAt: number;
  /** Optional transport for a trusted Stellar testnet RPC. */
  readonly request?: (method: string, params?: Record<string, unknown>) => Promise<unknown>;
  /** Current Unix seconds. Defaults to the system clock. */
  readonly clock?: () => number;
}

export type CheckoutOperation = 'seal' | 'certify';
export type OrderStatus = 'prepared' | 'unconfirmed' | 'confirmed' | 'failed' | 'conflict';

export interface CheckoutOrder {
  readonly orderId: string;
  readonly operation: CheckoutOperation;
  readonly status: OrderStatus;
  readonly address: string;
  readonly sequence: string;
  readonly hash: string;
  /** The fee in the prepared XDR, including Soroban resource fees. */
  readonly maxFeeStroops: string;
  readonly expiresAt: number;
  readonly unsignedXdr?: string;
  readonly failureReason?: 'expired' | 'ledger-failed' | 'ledger-conflict';
  readonly receipt?: Readonly<Record<string, unknown>>;
  /** SHA-256 of UTF-8 JSON.stringify(receipt, null, 2) followed by one LF. */
  readonly receiptSha256?: string;
}

interface CheckoutOfferBase extends MeetingIdentity {
  readonly context: string;
  readonly commitments: readonly string[];
  readonly contractId: string;
  readonly networkPassphrase: string;
  readonly expiresAt: number;
  readonly recipients: readonly { readonly address: string; readonly stroops: string }[];
  readonly order?: CheckoutOrder;
}

export type CheckoutOffer = CheckoutOfferBase & (
  | { readonly operation: 'seal'; readonly signerAddress: string }
  | ({ readonly operation: 'certify' } & Pick<VerdictProof, 'proof' | 'publicSignals'>)
);

export interface Checkout extends CheckoutAdapter {
  readonly contractId: string;
  readonly networkPassphrase: string;
  handle(req: IncomingMessage, res: ServerResponse): boolean | Promise<boolean>;
  offerSeal(meeting: MeetingIdentity & Pick<Seal, 'context' | 'commitments'>): Promise<{ signerUrl: string }>;
  sealHash(seal: { context: string }): Promise<string | null>;
  abandonSeal(seal: { context: string }): Promise<void>;
  offerCertificate(meeting: MeetingIdentity & Pick<VerdictProof, 'proof' | 'publicSignals'> & { context: string }): Promise<{ supporterUrl: string }>;
  close(): Promise<void>;
}

export function createCheckout(options: CheckoutOptions): Checkout;

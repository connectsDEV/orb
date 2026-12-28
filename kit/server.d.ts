import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Seal, VerdictProof } from './client.js';

export interface MeetingIdentity {
  readonly gameId: string;
  readonly roomId: string;
  readonly meetingId: string;
}
export interface CheckoutAdapter {
  contractId?: string;
  networkPassphrase?: string;
  /** Handle quote, submit and order routes after the room's origin check. Authenticate the signer here. */
  handle?(req: IncomingMessage, res: ServerResponse, options: { storePath?: string }): boolean | Promise<boolean>;
  offerSeal?(meeting: MeetingIdentity & Pick<Seal, 'context' | 'commitments'>): Promise<{ signerUrl: string }>;
   sealHash?(seal: { context: string }): Promise<string | null>;
   abandonSeal?(seal: { context: string }): Promise<void>;
  offerCertificate?(meeting: MeetingIdentity & Pick<VerdictProof, 'proof' | 'publicSignals'> & { context: string }): Promise<{ supporterUrl: string }>;
  close?(): void | Promise<void>;
}
export interface Kit {
  /** Returns false on paths outside the kit mount. Serve these with the game's own handler. */
  handle(req: IncomingMessage, res: ServerResponse): Promise<boolean>;
  close(): Promise<void>;
}
export function createKit(options?: { storePath?: string; checkout?: CheckoutAdapter; clock?: () => number }): Kit;

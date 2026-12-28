export type Seat = 1 | 2 | 3 | 4 | 5 | 6 | 7;
export type ChoiceId = 'skip' | `seat-${Seat}`;
export type RoomMode = 'free' | 'local' | 'testnet';
export type Rules = 'plurality-7-v1';
export type Point = Seat | 0;
export type FirstPoints = Readonly<Record<Exclude<Seat, 4>, Point>>;
export interface PublicView {
  readonly seat: Seat;
  readonly choices: readonly ChoiceId[];
  readonly observations: readonly string[];
}
export interface SeatScope {
  readonly seat: Seat;
  readonly generation: number;
}
export interface DecisionScope extends SeatScope {
  readonly meetingId: string;
  readonly revision: number;
  readonly deadline: number;
}
 export interface DecisionView extends PublicView, DecisionScope { readonly turn: number }
export type DecisionStatus =
   | (SeatScope & { readonly status: 'idle'; readonly claimed?: boolean })
  | (DecisionScope & { readonly status: 'waiting' | 'pending'; readonly submissionId?: string })
   | (DecisionScope & { readonly status: 'accepted'; readonly submissionId: string; readonly commitment?: string; readonly context?: string; readonly sealHash?: string })
  | (SeatScope & { readonly status: 'rejected'; readonly reason: string; readonly submissionId?: string; readonly meetingId?: string; readonly revision?: number; readonly deadline?: number });
export interface Proposal extends DecisionScope {
  readonly submissionId: string;
  readonly choiceId: ChoiceId;
}
export interface Policy {
  decide(view: DecisionView, signal: AbortSignal): ChoiceId | null | Promise<ChoiceId | null>;
}
export interface GuestLease extends SeatScope {
   readonly roomId: string;
  readonly controller: 'guest';
  readonly invite: string;
}
export interface PolicyLease extends SeatScope {
   readonly roomId: string;
  readonly controller: 'policy';
  readonly invite: null;
}
export type Lease = GuestLease | PolicyLease;
export interface Seal {
  readonly commitments: readonly string[];
  readonly context: string;
  readonly signerUrl?: string;
}
export interface VerdictProof {
  readonly proof: Readonly<Record<string, unknown>>;
  readonly publicSignals: readonly string[];
  readonly supporterUrl?: string;
}
export interface Room {
  readonly roomId: string;
  readonly mode: RoomMode;
  offer(input: { seat: Seat; controller: 'guest' }): Promise<GuestLease>;
  offer(input: { seat: Seat; controller: 'policy'; policy: Policy }): Promise<PolicyLease>;
  decide(input: Omit<PublicView, 'seat'> & { lease: Lease; meetingId: string; revision: number; ttlMs: number }): Promise<Proposal | null>;
  acknowledge(submissionId: string, accepted: boolean): Promise<SeatScope & { status: 'accepted' | 'rejected'; submissionId: string }>;
  /** Reconcile a lost response with the game; this is not permission to resend the action. */
   pending(lease: Lease): Promise<Proposal | null>;
   status(lease: Lease): Promise<DecisionStatus>;
   revoke(lease: Lease): Promise<{ ok: true }>;
  seal(input: { meetingId: string; points: FirstPoints }): Promise<Seal>;
   confirmSeal(input: { meetingId: string }): Promise<{ confirmed: boolean; hash?: string }>;
  prove(input: { meetingId: string; finalChoice: Exclude<ChoiceId, 'seat-4'>; outcome: Point }): Promise<VerdictProof>;
  abandon(input: { meetingId: string }): Promise<{ ok: true }>;
  close(): Promise<void>;
}
export interface GuestSeat {
  view(): Promise<DecisionView | DecisionStatus>;
  propose(view: DecisionView, choiceId: ChoiceId): Promise<{ status: 'pending'; submissionId: string }>;
  disconnect(): Promise<void>;
}
export class KitError extends Error {
  readonly status: number;
  constructor(status: number, message: string);
}
/** Validates identifiers and bounds; the author is responsible for submitting only public text. */
export function validateView(view: PublicView): void;
export function createRoom(input: { gameId: string; rules: Rules; mode?: RoomMode }): Promise<Room>;
export function joinSeat(input?: { invite?: string }): Promise<GuestSeat>;
/** Ask for a quote with the signer capability; this does not sign or submit anything. */
export function checkout(input: { roomId: string; meetingId: string; token?: string; [key: string]: unknown }): Promise<unknown>;

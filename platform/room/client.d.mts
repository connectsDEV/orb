export const ROOM_VERSION: 'bagle/room/v2';
export type Scope = Readonly<{ projectId: string; buildId: string; roomId: string }>;
export type Authority = Readonly<{ seatId: string; generation: number }>;
export type Cursor = Readonly<{ epoch: number; sequence: number }>;
export type Selection = Readonly<{ gameId: string; definitionVersion: string }>;
export type Offer = Readonly<{ offerId: string; seatId: string; expiresAtMs: number }>;
export type Outcome = 'applied' | 'rejected';
export type SubmissionStatus = 'proposed' | Outcome;
export type Submission<Status extends SubmissionStatus = SubmissionStatus> = Readonly<{ submissionId: string; status: Status }>;
export type Projection<Public = unknown, Private = unknown, Choice = unknown> = Readonly<{
  public: Public;
  private: Private | null;
  choices: readonly Choice[];
  revision: number;
  deadlineMs: number | null;
  authority: Authority | null;
}>;
export type ErrorCode = 'malformed' | 'unsupported_version' | 'unsupported_game' | 'forbidden' | 'expired' | 'revoked' |
  'stale' | 'conflict' | 'unavailable' | 'pending_effect' | 'illegal_choice' | 'already_acted' | 'closed';
export type WireMeta = Readonly<{
  version: typeof ROOM_VERSION; messageId: string; tick: number; serverTimeMs: number;
}>;
export type WireReply<T> = WireMeta & Readonly<{ scope: Scope; result: T; error?: never }> & (Cursor | {
  epoch?: never; sequence?: never;
});
export type WireFailure = WireMeta & Readonly<{ scope?: Scope; error: ErrorCode; result?: never }> & (Cursor | {
  epoch?: never; sequence?: never;
});
export class RoomError extends Error {
  constructor(code: ErrorCode, reply?: WireFailure);
  readonly code: ErrorCode;
  readonly reply?: WireFailure;
}

type Empty = Readonly<Record<string, never>>;
export interface Commands<Choice, Input> {
  create: Selection;
  join: Selection & { admission: string };
  resume: Selection & { memberId: string; after: Cursor | null };
  leave: Empty;
  observe: Empty;
  offer: { seatId: string; memberId: string; expiresAtMs: number };
  claim: { offerId: string };
  revoke: Authority;
  snapshot: Empty;
  action: Authority & { revision: number; key: string; choice: Choice };
  input: Authority & { epoch: number; frame: number; sampleTick: number; value: Input };
  acknowledge: { submissionId: string; outcome: Outcome };
  close: Empty;
}

type Joined<Public, Private, Choice> = Selection & Readonly<{
  memberId: string; projection: Projection<Public, Private, Choice>; offers: readonly Offer[];
}>;
export interface Results<Public, Private, Choice> {
  create: Selection & { readonly public: Public };
  join: Joined<Public, Private, Choice>;
  resume: Joined<Public, Private, Choice>;
  leave: Empty;
  observe: Projection<Public, Private, Choice>;
  offer: Offer;
  claim: Authority;
  revoke: { readonly status: 'vacant' | 'draining' };
  snapshot: Projection<Public, Private, Choice>;
  action: Submission;
  input: Empty;
  acknowledge: Submission<Outcome>;
  close: Empty;
}

type Named<Values> = { [Name in keyof Values & string]: Readonly<{ name: Name; value: Values[Name] }> }[keyof Values & string];
type Reserved<Public, Private, Choice> = {
  projection: Projection<Public, Private, Choice>;
  offer: Offer;
  outcome: Submission<Outcome>;
};
export type PushResult<Public, Private, Choice, Events extends object> = Named<
  Omit<Events, keyof Reserved<Public, Private, Choice>> & Reserved<Public, Private, Choice>
>;
export type Delivery<Public, Private, Choice, Events extends object> = WireReply<PushResult<Public, Private, Choice, Events>> & Cursor;

type MemberCommand = 'join' | 'resume' | 'leave' | 'observe' | 'claim' | 'snapshot' | 'action' | 'input';

export interface RoomClient<Public, Private, Choice, Input, Events extends object> {
  readonly scope: Scope | null;
  readonly memberId: string | null;
  readonly cursor: Cursor | null;
  request<Op extends keyof Commands<Choice, Input>>(op: Op, data: Readonly<Commands<Choice, Input>[Op]>, scope?: Scope):
    Promise<WireReply<Results<Public, Private, Choice>[Op]> & (Op extends MemberCommand ? Cursor : unknown)>;
  /** Receive contiguous pushes. After a carrier gap, resume from cursor or request a fresh snapshot. */
  poll(): Promise<readonly Delivery<Public, Private, Choice, Events>[]>;
  /** Drops only the carrier. Use leave to end membership. */
  disconnect(): Promise<void>;
}

export function createRoomClient<Public = unknown, Private = unknown, Choice = unknown, Input = unknown, Events extends object = {}>(options: {
  url: string;
  token: string;
  onEvent?: (message: Delivery<Public, Private, Choice, Events>) => void;
  fetch?: typeof globalThis.fetch;
}): RoomClient<Public, Private, Choice, Input, Events>;

import type { Authority, Delivery, Offer, Outcome, Projection, RoomClient, Scope, Selection, Submission, SubmissionStatus } from './client.mjs';
export { ROOM_VERSION } from './client.mjs';

type ScalarSchema = { type: 'null' | 'boolean' } |
  { type: 'string'; minLength?: number; maxLength?: number } |
  { type: 'integer' | 'number'; minimum?: number; maximum?: number };
export type Schema = ScalarSchema | { const: unknown } | { enum: readonly unknown[] } | { anyOf: readonly Schema[] } |
  { type: 'array'; items: Schema; minItems?: number; maxItems?: number } |
  { type: 'object'; properties: Readonly<Record<string, Schema>>; required?: readonly string[]; additionalProperties: false };
export interface GameSchemas {
  readonly public: Schema;
  readonly private: Schema;
  readonly choice: Schema;
  readonly input: Schema;
  readonly events: Readonly<Record<string, Schema>>;
}
export interface GameDefinition extends Selection {
  readonly projectId: string;
  readonly buildId: string;
  readonly maxInputAgeMs: number;
  readonly schemas: GameSchemas;
}
export type GameFrame = Authority & Readonly<{ epoch: number; frame: number; sampleTick: number; expiresAtMs: number; value: unknown }>;
export type GameEvent = Readonly<{ memberId: string; authority: Authority | null; name: string; value: unknown }>;
export type GameProjection = Readonly<{
  public: unknown; private: unknown; choices: readonly unknown[]; deadlineMs: number | null; decisionId: string | null;
}>;
export type Checkpoint = Readonly<{ checkpointId: string; tick: number }>;
export interface GameCommands {
  membership: { memberId: string; change: 'join' | 'leave' | 'claim' | 'revoke'; authority: Authority | null };
  project: { memberId: string; authority: Authority | null; tick: number; serverTimeMs: number };
  submit: Authority & { submissionId: string; memberId: string; revision: number; decisionId: string; deadlineMs: number | null; choice: unknown };
  advance: { tick: number; serverTimeMs: number; frames: readonly GameFrame[] };
  lookup: { submissionId: string };
  checkpoint: { tick: number };
  restore: Checkpoint;
}
export interface GameResults {
  membership: { accepted: boolean };
  project: GameProjection;
  submit: { status: 'proposed' | 'rejected' };
  advance: { events: readonly GameEvent[] };
  lookup: { status: SubmissionStatus | 'unknown' };
  checkpoint: Checkpoint;
  restore: { restored: boolean };
}
export type ExchangeMeta = Readonly<{ version: typeof import('./client.mjs').ROOM_VERSION; scope: Scope; messageId: string }>;
export type GameRequest = { [Op in keyof GameCommands]: ExchangeMeta & Readonly<{ op: Op; data: Readonly<GameCommands[Op]> }> }[keyof GameCommands];
export type GameReply = ExchangeMeta & (Readonly<{ result: GameResults[keyof GameResults]; error?: never }> |
  Readonly<{ error: string; result?: never }>);
export type GameExchange = (request: GameRequest, signal: AbortSignal) => GameReply | Promise<GameReply>;
export interface GameBinding extends GameDefinition {
  /**
   * Bind one authenticated endpoint. Deduplicate by messageId and enforce the durable
   * generation, decision, cutoff and tick order even when delivery is delayed.
   * Cancellation of setup or a call is advisory, never evidence of non-dispatch.
   */
  exchange(context: Readonly<{ scope: Scope; definition: GameDefinition; clock: () => number; signal: AbortSignal }>):
    GameExchange | Promise<GameExchange>;
}
export type Evidence = Scope & Authority & Submission & Readonly<{ memberId: string; revision: number }>;
export type ActionTrace = Scope & Readonly<{
  actionId: string; atMs: number; generation: number | null; revision: number | null; source: 'room' | 'lobby';
  submissionId: string | null; proposal: SubmissionStatus | 'refused'; reason: string | null;
  effect: Outcome | 'unknown' | 'not_sent'; receipt: Submission<Outcome> | null;
}>;
export interface RoomHost {
  /** Parse one bounded JSON message without silently discarding duplicate keys. */
  decodeJson(text: string): unknown;
  /** Sensitive: identifies the projection permissions used to filter event replay. Never log or transmit. */
  permissionKey(projection: Projection): string;
  /** Issues a single-use admission bound to the authenticated participant principal. */
  admit(scope: Scope, principal: string, expiresAtMs: number): string;
  advance(scope: Scope): Promise<void>;
  /** Trusted host-only. Returns the live connected binding without refreshing member activity. */
  seatAuthority(scope: Scope, seatId: string): Promise<Authority | null>;
  /** Compare the current connected principal, member and generation; preflight a directed recipient if supplied. */
  surrenderSeat(scope: Scope, request: Authority & { memberId: string; principal: string; surrenderId: string;
    recipient?: { memberId: string; expiresAtMs: number } }): Promise<{ status: 'vacant' | 'draining' }>;
  /** Reads the latest durable displacement receipt for this seat and matches the exact operation. */
  surrenderedSeat(scope: Scope, locator: Authority & { surrenderId: string }): Promise<boolean>;
  /** Trusted host-only. Offer the surrendered generation to one recipient, who must explicitly claim it. */
  offerAfterSurrender(scope: Scope, request: Authority & { surrenderId: string; memberId: string; expiresAtMs: number }): Promise<Offer>;
  checkpoint(scope: Scope): Promise<Checkpoint>;
  restore(scope: Scope): Promise<void>;
  /** Game-only. Report an already durable terminal result; never use this to apply it. */
  acknowledge(scope: Scope, submissionId: string, outcome: Outcome): Promise<Submission<Outcome>>;
  reconcile(scope: Scope, submissionId: string): Promise<Submission>;
  /** Record an authenticated pre-dispatch refusal, never a submission or receipt. */
  recordRefusal(scope: Scope, refusal: {
    generation: number | null; revision: number | null;
    reason: 'stale' | 'disconnected' | 'wrong_phase' | 'forbidden' | 'malformed';
  }): void;
  /** Trusted server-only metadata. Neither choice nor credentials cross this seam. */
  inspectRoom(scope: Scope): Readonly<{
    timeline(): ActionTrace[];
    reconcile(actionId: string): Promise<ActionTrace>;
  }>;
  evidence(scope: Scope, submissionId: string): Evidence | null;
  evidenceByKey(scope: Scope, locator: Authority & { memberId: string; key: string }): Evidence | null;
  /** Stops this runtime without closing durable rooms; use close on the room protocol to end play. */
  shutdown(): Promise<void>;
}
export function createRoomHost(options: Readonly<{
  filename?: string;
  clock?: () => number;
  graceMs?: number;
  idleMs?: number;
  /** Defaults to 50 with the system clock, or 0 (explicit advance) with an injected clock. */
  tickMs?: number;
  /** Wall-clock wait per trusted setup or call. Defaults to 1,000 ms, independent of the game clock. */
  exchangeTimeoutMs?: number;
  games: readonly GameBinding[];
}>): RoomHost;
export interface ConnectionContext {
  readonly principal: string;
  readonly projectId: string;
  readonly buildId: string;
}
export type CredentialContext = ConnectionContext & (
  Readonly<{ role: 'host' | 'participant'; scope?: Scope }> | Readonly<{ role: 'game'; scope: Scope }>
);
/** Server-only: the host has already authenticated this principal. No network listener. */
export function connectLocal<Public = unknown, Private = unknown, Choice = unknown, Input = unknown, Events extends object = {}>(
  host: RoomHost, context: CredentialContext, onEvent?: (message: Delivery<Public, Private, Choice, Events>) => void,
): RoomClient<Public, Private, Choice, Input, Events>;
/** includeProjection ends each poll with the projection that authorized the batch. */
export function listenLoopback(host: RoomHost, options?: { includeProjection?: boolean }): Promise<Readonly<{
  url: string;
  credential(context: CredentialContext): string;
  /** Trusted unscoped host only. The synchronous callback runs once, after scope allocation and before game setup. */
  credential(context: ConnectionContext & Readonly<{ role: 'host'; scope?: never }>, prepareCreate: (scope: Scope) => void): string;
  close(): Promise<void>;
}>>;

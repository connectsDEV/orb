import type { ReactElement, ReactNode } from 'react';

type ReadonlyValue<T> = T extends object ? { readonly [K in keyof T]: ReadonlyValue<T[K]> } : T;
export type Action<Choice> = Readonly<{ choice: ReadonlyValue<Choice>; revision: number }>;
export type ActionRequest<Choice> = Action<Choice> & Readonly<{ attemptId: string }>;
export type SubmissionStatus = 'proposed' | 'applied' | 'rejected';
export type Submission = Readonly<{ submissionId: string; status: SubmissionStatus }>;
export type ActionReply = Submission | Readonly<{ error: string }>;
export type ActionReceipt = Readonly<{
  submissionId: string;
  revision: number;
  status: Exclude<SubmissionStatus, 'proposed'>;
  attemptId?: string;
}>;
export type UnconfirmedAction = Readonly<{ status: 'unknown'; revision: number }>;
export type ActionOutcome = ActionReply | ActionReceipt | UnconfirmedAction;
/** Returns the immediate Lobby reply or a local pending_effect refusal; use useActionOutcome for reconciliation. */
export type SubmitAction<Choice> = (action: Action<Choice>) => Promise<ActionReply | undefined>;

export type GameView<Public, Private, Choice> = Readonly<{
  public: ReadonlyValue<Public>;
  private?: ReadonlyValue<Private>;
  choices?: readonly ReadonlyValue<Choice>[];
  revision?: number;
  deadlineMs?: number | null;
  events?: readonly Readonly<{ epoch: number; sequence: number; name: string; value: unknown }>[];
}>;
export type LobbyPlayer = Readonly<{
  id: string;
  role: 'player' | 'spectator' | 'bot';
  seatId: string | null;
  connected: boolean;
  ready: boolean;
  isHost: boolean;
  canAct: boolean;
  canStart: boolean;
  generation: number | null;
  receipt: ActionReceipt | null;
  graceUntil: number | null;
  promotion: Readonly<{ seatId: string; expiresAt: number }> | null;
}>;
export type LobbyRoom = Readonly<{
  id: string;
  phase: 'lobby' | 'playing' | 'finished';
  spectatorDelayMs: number;
  busy: boolean;
}>;
export type LobbySeat = Readonly<{ id: string; generation: number | null }>;
export type LobbyView<Public, Private, Choice> = Omit<LobbyRoom, 'id'> & Readonly<{
  roomId: string;
  game: GameView<Public, Private, Choice> | null;
  you: LobbyPlayer;
}>;
export type LobbySnapshot<Public, Private, Choice> = Readonly<{
  view: LobbyView<Public, Private, Choice> | null;
  outcome: ActionOutcome | null;
  submit: SubmitAction<Choice>;
}>;
export type LobbyBinding<Public, Private, Choice> = Readonly<{
  render(view: LobbyView<Public, Private, Choice> | null): void;
  getSnapshot(): LobbySnapshot<Public, Private, Choice>;
  subscribe(listener: () => void): () => void;
}>;

export function createLobbyBinding<Public = unknown, Private = unknown, Choice = unknown>(options: {
  submit: (action: ActionRequest<Choice>) => Promise<ActionReply | undefined>;
  signal: AbortSignal;
}): LobbyBinding<Public, Private, Choice>;
export function LobbyProvider<Public, Private, Choice>(props: {
  binding: LobbyBinding<Public, Private, Choice>;
  children?: ReactNode;
}): ReactElement;
export function useGameView<Public = unknown, Private = unknown, Choice = unknown>(): GameView<Public, Private, Choice> | null;
export function usePlayer(): LobbyPlayer | null;
export function useRoom(): LobbyRoom | null;
export function useSeat(): LobbySeat | null;
export function useConnection(): 'outside-room' | 'connected' | 'disconnected';
export function useActionOutcome(): ActionOutcome | null;
export function useSubmitAction<Choice = unknown>(): SubmitAction<Choice>;

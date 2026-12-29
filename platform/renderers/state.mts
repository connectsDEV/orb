import type { Projection, Submission, Outcome } from '@bagle/room';

type Side = 'L' | 'R';
type Choice = 'push' | 'hold';
type Board = { position: number; turn: number; resolvedTurn: number; L: string; R: string; winner: Side | 'tie' | null };
type Observation = { distanceToHome: number; intent: (Submission<'applied'> & { choice: Choice }) | null };
type Recorded = { name: 'intentRecorded'; value: { seatId: Side; turn: number; submissionId: string } };
type Receipt = Submission<Outcome> & { turn: number };
export type Beacon = Pick<Projection<Board, Observation, Choice>, 'public' | 'authority' | 'private' | 'choices'>;

type LobbyView = {
  game: { public: Board; private?: Observation & { choices: Choice[]; event: Recorded | null } } | null;
  you: { seatId: Side | null; generation: number | null; receipt: Receipt | null; connected: boolean; canAct: boolean };
  busy: boolean;
};

// A lookup and a directed message can arrive in different snapshots. Never
// combine the previous notification with the next action's receipt.
export function recordedTurn(seatId: Side, receipt: Receipt | null, event: Recorded | null) {
  if (!receipt || receipt.status !== 'applied' || event?.name !== 'intentRecorded') return null;
  const { value } = event;
  return value.seatId === seatId && value.turn === receipt.turn && value.submissionId === receipt.submissionId
    ? value.turn : null;
}

export function fromLobby(view: LobbyView | null) {
  if (!view?.game || !view.you.connected) return null;
  const { game, you, busy } = view;
  const { seatId, generation } = you;
  const authority = seatId && generation !== null ? { seatId, generation } : null;
  const observation = authority ? game.private : null;
  const projection: Beacon = {
    public: game.public, authority, private: observation ?? null,
    choices: !busy && you.canAct && observation ? observation.choices : [],
  };
  return { projection, recorded: authority && observation ? recordedTurn(authority.seatId, you.receipt, observation.event) : null };
}

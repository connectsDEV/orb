import { createContext, createElement, useContext, useSyncExternalStore } from 'react';

const LobbyContext = createContext(null);
const inactive = async () => undefined;
const empty = { view: null, outcome: null, submit: inactive };
const getEmpty = () => empty;

/** Adapt the structured Lobby renderer and its lifetime to an external store. */
export function createLobbyBinding({ submit, signal }) {
  const listeners = new Set();
  let snapshot = empty;
  let attempt;

  function publish(view, action) {
    const receipt = view?.you.receipt ?? null;
    if (attempt && receipt && receipt.revision === attempt.revision &&
        (attempt.outcome.status === 'unknown'
          ? receipt.attemptId === attempt.id
          : receipt.submissionId === attempt.outcome.submissionId)) {
      attempt.outcome = receipt;
    }
    const outcome = attempt?.outcome ?? receipt;
    if (snapshot.view === view && snapshot.submit === action && snapshot.outcome === outcome) return;
    snapshot = { view, outcome, submit: action };
    for (const listener of listeners) listener();
  }

  function scopedSubmit() {
    let sending = false;
    async function send(envelope) {
      if (signal.aborted || snapshot.submit !== send) return;
      const status = attempt?.outcome.status;
      if (sending || status === 'proposed' || status === 'unknown') return { error: 'pending_effect' };
      const { revision } = envelope;
      const id = crypto.randomUUID();
      sending = true;
      try {
        const result = await submit({ ...envelope, attemptId: id });
        if (signal.aborted || snapshot.submit !== send) return;
        if (result !== undefined) {
          // A missing reply leaves the outcome unknown until Lobby publishes this attempt's receipt.
          attempt = { id, revision, outcome: result.error === 'unavailable' ? { status: 'unknown', revision } : result };
          publish(snapshot.view, send);
        }
        return result;
      } finally {
        sending = false;
      }
    }
    return send;
  }

  if (!signal.aborted) signal.addEventListener('abort', () => {
    attempt = undefined;
    publish(null, inactive);
    listeners.clear();
  }, { once: true });

  return {
    render(view) {
      if (signal.aborted) return;
      const previous = snapshot.view;
      const you = view?.you;
      const before = previous?.you;
      let action = snapshot.submit;
      if (view?.roomId !== previous?.roomId || you?.id !== before?.id || you?.seatId !== before?.seatId ||
          you?.generation !== before?.generation || you?.connected !== before?.connected) {
        attempt = undefined;
        action = you?.connected && you.generation != null ? scopedSubmit() : inactive;
      }
      publish(view, action);
    },
    getSnapshot: () => snapshot,
    subscribe(listener) {
      if (!signal.aborted) listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export function LobbyProvider({ binding, children }) {
  const snapshot = useSyncExternalStore(binding.subscribe, binding.getSnapshot, getEmpty);
  return createElement(LobbyContext.Provider, { value: snapshot }, children);
}

function useLobbySnapshot() {
  const snapshot = useContext(LobbyContext);
  if (!snapshot) throw new Error('Lobby hooks require a LobbyProvider.');
  return snapshot;
}

export function useGameView() {
  return useLobbySnapshot().view?.game ?? null;
}

export function usePlayer() {
  return useLobbySnapshot().view?.you ?? null;
}

export function useRoom() {
  const { view } = useLobbySnapshot();
  return view ? { id: view.roomId, phase: view.phase, spectatorDelayMs: view.spectatorDelayMs, busy: view.busy } : null;
}

export function useSeat() {
  const you = usePlayer();
  return you?.seatId == null ? null : { id: you.seatId, generation: you.generation };
}

/** Session presence in the most recent Lobby view, not transport health. */
export function useConnection() {
  const you = usePlayer();
  return !you ? 'outside-room' : you.connected ? 'connected' : 'disconnected';
}

export function useActionOutcome() {
  return useLobbySnapshot().outcome;
}

export function useSubmitAction() {
  return useLobbySnapshot().submit;
}

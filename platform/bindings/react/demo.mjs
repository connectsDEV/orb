import { createElement as h, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  createLobbyBinding, LobbyProvider, useActionOutcome, useConnection, useGameView,
  usePlayer, useRoom, useSeat, useSubmitAction,
} from '@bagle/react';

function outcomeLabel(outcome) {
  if (!outcome) return '';
  if ('error' in outcome) return `Action refused: ${outcome.error}`;
  if (outcome.status === 'unknown') return 'Action outcome unknown · awaiting receipt';
  if (outcome.status === 'proposed') return 'Action pending confirmation';
  return `Action outcome: ${outcome.status}`;
}

function LastLight() {
  const game = useGameView();
  const player = usePlayer();
  const room = useRoom();
  const seat = useSeat();
  const connection = useConnection();
  const outcome = useActionOutcome();
  const submit = useSubmitAction();
  const [previous, setPrevious] = useState(null);
  const board = game?.public;
  const label = board ? `${board.lights} ${board.lights === 1 ? 'light' : 'lights'} left · ${board.winner ?
    `${board.winner} wins!` : `${board.active} to play`}` : 'Sun plays first.';
  const blocked = room?.busy || outcome?.status === 'unknown' || outcome?.status === 'proposed';
  const canReplay = !blocked && !!previous && previous.submit === submit && room?.phase === 'playing' &&
    game?.revision != null && previous.envelope.revision !== game.revision;

  function take(amount) {
    const choice = game?.choices?.find(candidate => candidate.take === amount);
    if (!player?.canAct || blocked || !choice) return;
    const envelope = { choice, revision: game.revision };
    setPrevious({ submit, envelope });
    void submit(envelope);
  }

  return h('section', { 'aria-label': 'Last Light game' },
    h('p', { className: 'bagle-eyebrow' }, 'Last Light'),
    h('h3', { role: 'status' }, label),
    h('p', { className: 'bagle-sub' }, `${connection}${seat ? ` · Seat ${seat.id}` : ''}`),
    h('div', { className: 'bagle-line' }, [1, 2].map(amount => h('button', {
      key: amount,
      type: 'button',
      className: amount === 1 ? 'bagle-primary' : undefined,
      disabled: !player?.canAct || blocked || !game?.choices?.some(choice => choice.take === amount),
      onClick: () => take(amount),
    }, `Take ${amount}`))),
    h('button', { type: 'button', disabled: !canReplay, onClick: () => {
      if (canReplay) void submit(previous.envelope);
    } }, 'Replay previous revision'),
    h('p', { role: 'status', 'aria-label': 'Action outcome' }, outcomeLabel(outcome)));
}

export function mountGame(container, submit, signal) {
  if (signal.aborted) return () => {};
  const binding = createLobbyBinding({ submit, signal });
  const host = container.ownerDocument.createElement('div');
  container.append(host);
  const root = createRoot(host);
  signal.addEventListener('abort', () => {
    root.unmount();
    host.remove();
  }, { once: true });
  root.render(h(LobbyProvider, { binding }, h(LastLight)));
  return binding.render;
}

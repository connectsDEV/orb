import { EventEmitter, once } from 'node:events';
import { beacon } from '../room/beacon/index.mjs';
import { RoomError } from '../room/client.mjs';

/** One local participant, one private match-lifetime port. The port stays connected
 * across RoomHost restarts, including when there is no room left to resume. */
export function openParticipant(notices, onView) {
  const changes = new EventEmitter();
  let client, view, failure, generation = 0;
  function publish(status, board) {
    view = Object.freeze({ status, board: board && Object.freeze(board) });
    onView?.(view);
    changes.emit('view', view);
  }
  notices.on('message', status => {
    if (view?.status === 'interrupted') return;
    generation++;
    try { publish(status === 'frozen' ? 'frozen' : 'interrupted', null); }
    catch (cause) {
      failure = new Error('Participant status delivery failed', { cause });
      changes.emit('view', view);
    }
  });
  async function enter(connection, op, data, scope) {
    const before = generation;
    const reply = await connection.request(op, { ...beacon, ...data }, scope);
    if (generation !== before) throw new RoomError('unavailable');
    client = connection;
    publish(op === 'join' ? 'joined' : 'resumed', reply.result.projection.public);
    return reply;
  }
  return Object.freeze({
    get view() { return view; },
    get memberId() { return client.memberId; },
    join(connection, admission, scope) {
      if (view) throw new RoomError('unavailable');
      return enter(connection, 'join', { admission }, scope);
    },
    resume(connection) {
      if (view?.status !== 'frozen') throw new RoomError('unavailable');
      return enter(connection, 'resume', { memberId: client.memberId, after: client.cursor }, client.scope);
    },
    async request(op, data) {
      if (!view?.board || op === 'join' || op === 'resume') throw new RoomError('unavailable');
      const before = generation;
      const reply = await client.request(op, data);
      if (generation !== before) throw new RoomError('unavailable');
      return reply;
    },
    async observe(status) {
      if (!failure && view?.status !== status) await once(changes, 'view', { signal: AbortSignal.timeout(3000) });
      if (failure) throw failure;
      if (view?.status !== status) throw new RoomError('unavailable');
      return view;
    },
    close() { notices.close(); },
  });
}

import { once } from 'node:events';
import { createServer } from 'node:http';
import { lstat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createRoom, joinSeat, KitError } from '@bagle/game-kit/client';
import { createKit } from '@bagle/game-kit/server';

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

async function refused(request, statuses, message) {
  try {
    await request;
  } catch (error) {
    if (error instanceof KitError && statuses.includes(error.status)) return;
    throw error;
  }
  throw new Error(message);
}

function bindBrowser(origin) {
  // This check owns its CLI process. Use the unmodified browser client against
  // a real HTTP server, with a fresh guest session and no persistent storage.
  const fetch = globalThis.fetch;
  const storage = new Map();
  const values = {
    location: new URL(origin),
    sessionStorage: {
      getItem: key => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, value),
      removeItem: key => storage.delete(key),
    },
    fetch: (path, init) => fetch(new URL(path, origin), {
      ...init, headers: { ...init.headers, Origin: origin },
    }),
  };
  const originals = Object.entries(values).map(([key, value]) => {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    return [key, previous];
  });
  return () => {
    for (const [key, previous] of originals) {
      if (previous) Object.defineProperty(globalThis, key, previous);
      else delete globalThis[key];
    }
  };
}

async function guestView(guest) {
  const until = performance.now() + 2500;
  while (performance.now() < until) {
    const view = await guest.view();
    if (view.choices) return view;
    if (view.status !== 'idle') throw new Error(`Guest decision did not open (${view.status}).`);
    await delay(10);
  }
  throw new Error('Guest decision did not open. Check the seat, revision and room scope.');
}

function decision(game, lease) {
  const view = game.readSeat(lease.seat);
  expect(view?.seat === lease.seat && view.choices?.length, 'readSeat(guestSeat) must return the active seat and legal choices.');
  return { lease, meetingId: view.meetingId, revision: view.revision, choices: view.choices, observations: view.observations, ttlMs: 3000 };
}

async function apply(game, room, proposal) {
  expect(game.tryApply(proposal) === true, 'tryApply must accept the legal, current proposal.');
  expect(game.tryApply(proposal) === false, 'tryApply must reject a duplicate submission without applying it again.');
  const ack = await room.acknowledge(proposal.submissionId, true);
  expect(ack.status === 'accepted' && ack.submissionId === proposal.submissionId, 'Room did not record the accepted game effect.');
}

async function checkGuest(game, room, seat) {
  const lease = await room.offer({ seat, controller: 'guest' });
  const guest = await joinSeat({ invite: lease.invite });
  const offered = decision(game, lease);
  let submitted;
  const [proposal] = await Promise.all([
    room.decide(offered),
    (async () => {
      const view = await guestView(guest);
      expect(view.seat === seat && view.meetingId === offered.meetingId && view.revision === offered.revision,
        'Guest did not receive the offered seat and game revision.');
      submitted = await guest.propose(view, view.choices[0]);
      await refused(guest.propose(view, view.choices[0]), [409], 'Guest could replay its proposal.');
    })(),
  ]);
  expect(proposal && submitted.status === 'pending' && proposal.submissionId === submitted.submissionId &&
    proposal.choiceId === offered.choices[0], 'Guest submission did not yield the same pending proposal to the host.');
  await room.revoke(lease);
  await refused(room.offer({ seat, controller: 'policy', policy: { decide: () => null } }), [409],
    'The room allowed reassignment before the pending effect was acknowledged.');
  const pending = await room.pending(lease);
  expect(pending?.submissionId === proposal.submissionId && pending.choiceId === proposal.choiceId,
    'Revocation lost the unresolved effect; the game cannot reconcile it.');
  await apply(game, room, pending);
  await refused(room.acknowledge(proposal.submissionId, true), [409], 'The room accepted a duplicate acknowledgment.');
}

async function checkReplacement(game, room, seat) {
  const lease = await room.offer({ seat, controller: 'guest' });
  const guest = await joinSeat({ invite: lease.invite });
  const [canceled] = await Promise.all([
    room.decide(decision(game, lease)),
    (async () => {
      const view = await guestView(guest);
      await room.revoke(lease);
      await refused(guest.propose(view, view.choices[0]), [401, 403, 409], 'A revoked guest could still submit.');
    })(),
  ]);
  expect(canceled === null, 'Revocation did not cancel the outstanding decision.');
  const policy = { decide: view => view.choices[0] };
  const replacement = await room.offer({ seat, controller: 'policy', policy });
  expect(replacement.generation > lease.generation, 'The policy inherited the revoked guest generation.');
  const offered = decision(game, replacement);
  const proposal = await room.decide(offered);
  expect(proposal?.generation === replacement.generation && proposal.choiceId === offered.choices[0],
    'Replacement policy did not control the active decision.');
  await apply(game, room, proposal);
}

export async function check(directoryName) {
  const path = resolve(directoryName, 'game.mjs');
  if (!await lstat(path).then(stat => stat.isFile(), error => {
    if (error.code === 'ENOENT') return false;
    throw error;
  })) throw new Error('Expected a regular game.mjs in the game directory. Use init to see the game harness contract.');
  const { createGame, gameId, rules, guestSeat } = await import(pathToFileURL(path).href);
  expect(typeof createGame === 'function' && Number.isInteger(guestSeat) && guestSeat >= 1 && guestSeat <= 7,
    'game.mjs must export createGame, gameId, rules and guestSeat. See the Council starter.');
  const kit = createKit();
  const server = createServer((req, res) => {
    void kit.handle(req, res).then(handled => {
      if (!handled) res.writeHead(404).end();
    }, () => res.destroy());
  });
  let restore;
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    restore = bindBrowser(`http://127.0.0.1:${server.address().port}`);
    for (const [label, exercise] of [['Guest and acknowledgment', checkGuest], ['Revocation and policy replacement', checkReplacement]]) {
      let room;
      try {
        const game = createGame({ meetingId: '1' });
        expect(typeof game?.readSeat === 'function' && typeof game.tryApply === 'function',
          'createGame must return readSeat(seat) and tryApply(proposal) methods.');
        room = await createRoom({ gameId, rules });
        await exercise(game, room, guestSeat);
      } catch (error) {
        throw new Error(`${label}: ${error.message}`, { cause: error });
      } finally {
        await room?.close();
      }
    }
  } finally {
    restore?.();
    try {
      await kit.close();
    } finally {
      if (server.listening) await new Promise((done, fail) => server.close(error => error ? fail(error) : done()));
    }
  }
}

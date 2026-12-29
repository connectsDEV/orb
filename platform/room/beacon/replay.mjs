import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { beacon, openLocalBeacon } from './local.mjs';
import { compareBeacon } from './compare.mjs';

const startMs = 1_700_000_000_000;
const participant = binding => binding.split(':')[0];
const isOffer = event => event.result.name === 'offer';

async function runCase(pin, { browserFactory, browserPeers, openLocal }, play) {
  const directory = await mkdtemp(join(tmpdir(), 'beacon-v2-'));
  let local;
  let elapsed = 0;
  const peers = new Map();
  const bindings = new Map();
  const attempts = new Map();
  const submissions = new Map();
  const boardKeys = ['L', 'R', 'position', 'resolvedTurn', 'turn', 'winner'];
  const counts = {};

  try {
    local = await openLocal({
      directory, startMs, clock: () => startMs + elapsed,
      idleMs: pin.turnMs * (pin.maxTurns + 2), withholdOutcomeResponses: true,
    });
    const { scope } = await local.create();
    const admin = (op, data) => local.operator.request(op, data, scope);
    const unwrap = async operation => {
      try { return (await operation()).result; }
      catch (error) { if (typeof error.code === 'string') return error.code; throw error; }
    };
    const connect = peer => local.connect(peer.name, event => peer.inbox.push(event),
      browserPeers.includes(peer.name) && browserFactory ? options => browserFactory(options, peer.name) : undefined);

    function projection(peer, view) {
      assert.deepEqual(Object.keys(view.public).sort(), boardKeys);
      if (!view.authority) assert.deepEqual([view.private, view.choices], [null, []]);
      else {
        const binding = bindings.get(`${peer.name}:${view.authority.generation}`);
        assert.equal(view.authority.seatId, binding?.seatId);
        assert.deepEqual(Object.keys(view.private).sort(), ['distanceToHome', 'intent']);
        const intent = view.private.intent;
        if (intent) {
          const original = submissions.get(intent.submissionId);
          assert.equal(participant(original?.holder ?? '?'), peer.name);
          assert.equal(original.holder, `${peer.name}:${view.authority.generation}`);
          assert.equal(intent.choice, original.choice);
          assert.equal(intent.status, 'applied');
        }
        if (binding && view.revision !== null) binding.revision = view.revision;
      }
      if (view.public.winner !== null) assert.deepEqual(view.choices, []);
      return view;
    }

    async function pollPeer(peer) {
      if (!peer.client) return;
      await peer.client.poll();
      for (const { result: { name, value } } of peer.inbox) {
        switch (name) {
          case 'projection': projection(peer, value); break;
          case 'offer': assert(peer.offered.has(value.offerId), 'offer went to a different member'); break;
          case 'intentRecorded': {
            const original = submissions.get(value.submissionId);
            assert.equal(participant(original?.holder ?? '?'), peer.name, 'directed RPC went off-seat');
            assert.equal(bindings.get(original.holder).seatId, value.seatId);
            assert.equal(value.turn, original.turn);
            assert(!peer.recorded.has(value.submissionId), 'duplicate directed RPC');
            peer.recorded.add(value.submissionId);
            break;
          }
          case 'outcome': {
            const original = submissions.get(value.submissionId);
            assert.equal(participant(original?.holder ?? '?'), peer.name, 'outcome went off-seat');
            assert(!peer.outcomes.has(value.submissionId), 'duplicate effect confirmation');
            peer.outcomes.add(value.submissionId);
            break;
          }
          default: assert.fail(`Unexpected delivery ${name}`);
        }
      }
      peer.inbox.length = 0;
    }

    const poll = () => Promise.all([...peers.values()].map(pollPeer));
    const snapshots = async () => Object.fromEntries(await Promise.all([...peers.values()].filter(peer => peer.client).map(async peer =>
      [peer.name, projection(peer, (await peer.client.request('snapshot', {}, scope)).result)])));

    async function offer(seatId, name) {
      const peer = peers.get(name);
      const result = await unwrap(() => admin('offer', { seatId, memberId: peer.id, expiresAtMs: startMs + elapsed + pin.turnMs }));
      if (typeof result === 'string') return result;
      assert.equal(result.seatId, seatId);
      peer.offered.add(result.offerId);
      const deliveries = await peer.client.poll();
      assert.deepEqual(deliveries.filter(isOffer).map(event => event.result.value), [result]);
      peer.offer = result;
      return 'offered';
    }

    async function claim(name, seatId) {
      const peer = peers.get(name);
      const authority = (await peer.client.request('claim', { offerId: peer.offer.offerId }, scope)).result;
      assert.equal(authority.seatId, seatId);
      const holder = `${name}:${authority.generation}`;
      bindings.set(holder, { ...authority });
      return holder;
    }

    async function advance(at) {
      assert(at >= elapsed);
      elapsed = at;
      await local.advance(scope);
    }

    async function action(holder, key, choice, keepRevision = false) {
      const peer = peers.get(participant(holder));
      const binding = bindings.get(holder);
      const original = attempts.get(key);
      let turn = original?.turn;
      if (!original && !keepRevision) {
        const view = projection(peer, (await peer.client.request('snapshot', {}, scope)).result);
        turn = view.public.turn;
      }
      const revision = original?.revision ?? binding.revision;
      const { seatId, generation } = binding;
      const result = await unwrap(() => peer.client.request('action', { seatId, generation, revision, key, choice }, scope));
      if (typeof result === 'string') return result;
      if (original) assert.equal(result.submissionId, original.submissionId);
      else {
        assert(!submissions.has(result.submissionId), 'reused submission ID');
        const record = { ...result, key, holder, choice, revision, turn };
        attempts.set(key, record);
        submissions.set(result.submissionId, record);
      }
      return result.status;
    }

    async function acknowledge(key) {
      const { submissionId } = attempts.get(key);
      const reply = await local.acknowledge(scope, submissionId);
      const result = reply.result ?? reply;
      assert.equal(result.submissionId, submissionId);
      return result.status;
    }

    async function revoke(holder) {
      const { seatId, generation } = bindings.get(holder);
      return (await admin('revoke', { seatId, generation })).result.status;
    }

    async function effects() {
      return (await local.effects(scope)).map(([id, label]) => {
        const action = submissions.get(id);
        assert.equal(label, action?.holder);
        return [action.key, label];
      });
    }

    async function board() {
      const boards = Object.values(await snapshots()).map(({ public: view }) => ({ ...view }));
      assert(boards.length > 1, 'need independent recipient views');
      for (const view of boards) assert.deepEqual(view, boards[0]);
      return boards[0];
    }

    async function rows(inputs) {
      const observed = [];
      for (const [at, op, a, b, c] of inputs) {
        if (op === 'restart') elapsed = at;
        else await advance(at);
        let result;
        switch (op) {
          case 'action': result = [a, b, c, await action(a, b, c)]; break;
          case 'acknowledge': result = [a, await acknowledge(a)]; break;
          case 'inspect': {
            const peer = peers.get(a);
            const view = projection(peer, (await peer.client.request('snapshot', {}, scope)).result);
            const intent = view.private?.intent;
            result = [a, intent ? submissions.get(intent.submissionId).key : null, intent?.choice ?? null, intent?.status ?? null];
            break;
          }
          case 'resolve': {
            const view = await board();
            result = [view.resolvedTurn, view.position, view.L, view.R, view.winner];
            break;
          }
          case 'revoke': result = [a, await revoke(a)]; break;
          case 'offer': result = [a, b, await offer(a, b)]; break;
          case 'claim': result = [a, b, await claim(a, b)]; break;
          case 'commit':
            // The confirmable effect must survive a reopen from the earlier room cut.
            await local.checkpoint(scope);
            assert.equal(await local.commit(scope, attempts.get(a).submissionId), 'applied');
            result = [a];
            break;
          case 'restart': {
            const carriers = [];
            for (const peer of peers.values()) {
              peer.cursor = peer.client.cursor;
              if (peer.client.waitForDrop) carriers.push(peer.client.waitForDrop);
              peer.client = null;
            }
            await local.restart(scope);
            for (const waitForDrop of carriers) await waitForDrop();
            result = [];
            break;
          }
          case 'disconnect': {
            const peer = peers.get(a);
            peer.cursor = peer.client.cursor;
            await peer.client.disconnect();
            peer.client = null;
            result = [a];
            break;
          }
          case 'resume': {
            const peer = peers.get(a);
            peer.client = connect(peer);
            const reply = await peer.client.request('resume', { ...beacon, memberId: peer.id, after: peer.cursor }, scope);
            assert.equal(reply.result.memberId, peer.id);
            const view = projection(peer, reply.result.projection);
            result = [a, view.authority ? `${a}:${view.authority.generation}` : 'spectator'];
            break;
          }
          default: assert.fail(`Unknown fixture operation: ${op}`);
        }
        await poll();
        observed.push([at, op, ...result]);
      }
      return observed;
    }

    const names = [participant(pin.initial.L), participant(pin.initial.R), ...pin.watchers];
    for (const name of names) {
      const peer = { name, inbox: [], offered: new Set(), recorded: new Set(), outcomes: new Set() };
      peer.client = connect(peer);
      const admission = await local.admit(scope, name, startMs + pin.turnMs * pin.maxTurns);
      const reply = await peer.client.request('join', { ...beacon, admission }, scope);
      peer.id = reply.result.memberId;
      peers.set(name, peer);
      await local.label(peer.id, name);
      projection(peer, (await peer.client.request('observe', {}, scope)).result);
    }
    for (const seat of ['L', 'R']) {
      const name = participant(pin.initial[seat]);
      assert.equal(await offer(seat, name), 'offered');
      assert.equal(await claim(name, seat), pin.initial[seat]);
    }
    await poll();
    const { resolvedTurn, ...initial } = await board();
    assert.equal(resolvedTurn, 0);
    assert.deepEqual(initial, pin.initial);
    const observed = await play({ rows, effects, advance, board, revoke, offer, claim, action, acknowledge, poll });
    await poll();
    for (const [name, peer] of peers) counts[name] = { rpc: peer.recorded.size, outcomes: peer.outcomes.size };
    await admin('close', {});
    for (const peer of peers.values()) {
      if (!peer.client) continue;
      assert.equal(await unwrap(() => peer.client.request('snapshot', {}, scope)), 'closed');
      await peer.client.disconnect();
    }
    return { observed, counts };
  } finally {
    try { await local?.stop(); }
    finally { await rm(directory, { recursive: true, force: true }); }
  }
}

export async function replayBeacon(pin, { browserFactory, browserPeers = ['Dee'], onCase, openLocal = openLocalBeacon } = {}) {
  const options = { browserFactory, browserPeers, openLocal };
  await onCase?.('main');
  const main = await runCase(pin, options, async ({ rows, effects }) => ({ steps: await rows(pin.steps), effects: await effects() }));
  const variants = [];
  const deliveries = { main: main.counts };
  const opening = pin.steps.slice(0, pin.steps.findIndex(step => step[1] === 'resolve') + 1);
  const roles = [pin.initial.L, pin.initial.R];
  const replacement = pin.watchers[0];
  for (const variant of pin.variants) {
    await onCase?.(variant.case === 'timeout' ? `timeout (${variant.firstPush ?? 'no push'})` : variant.case);
    const { observed, counts } = await runCase(pin, options, async run => {
      const { rows, effects, advance, board, offer, claim, action, acknowledge, poll } = run;
      const { case: name } = variant;
      switch (name) {
        case 'reverse-first-turn': {
          const steps = await rows(variant.steps);
          return { case: name, steps, position: (await board()).position, effects: await effects() };
        }
        case 'committed-before-revoke':
        case 'drain-across-deadline': {
          assert.deepEqual(await rows(opening), opening);
          const prior = (await effects()).length;
          const second = pin.steps.slice(opening.length);
          const proposeOld = second.find(step => step[1] === 'action');
          const revokeOld = second.find(step => step[1] === 'revoke');
          const ackOld = second.find(step => step[1] === 'acknowledge');
          const cutoff = second.find(step => step[1] === 'resolve')[0];
          assert.equal((await rows([proposeOld]))[0].at(-1), 'proposed');
          const key = proposeOld[3];
          if (name === 'committed-before-revoke') await rows([[proposeOld[0], 'commit', key]]);
          assert.equal((await rows([revokeOld]))[0].at(-1), 'draining');
          assert.equal(await offer('R', replacement), 'pending_effect');
          if (name === 'drain-across-deadline') {
            await advance(cutoff);
            const view = await board();
            const trace = (await effects()).slice(prior);
            assert.equal(await offer('R', replacement), 'pending_effect');
            assert.equal(await acknowledge(key), 'rejected');
            assert.equal(await offer('R', replacement), 'offered');
            assert.equal((await board()).position, view.position, 'late rejection rewound the board');
            return { case: name, position: view.position, effects: trace, authorityR: view.R };
          }
          await advance(ackOld[0]);
          assert.equal(await acknowledge(key), 'applied');
          assert.equal(await offer('R', replacement), 'offered');
          const holder = await claim(replacement, 'R');
          const replacementAction = await action(holder, 'replacement', 'push');
          await advance(cutoff);
          return { case: name, position: (await board()).position, effects: (await effects()).slice(prior), replacementAction };
        }
        case 'at-deadline': {
          await advance(variant.atMs);
          const error = await action(roles[0], 'at-deadline', 'push', true);
          return { case: name, atMs: variant.atMs, error, position: (await board()).position, effects: await effects() };
        }
        case 'timeout': {
          if (variant.firstPush !== null) {
            const holder = pin.initial[variant.firstPush];
            await advance(1);
            assert.equal(await action(holder, 'timeout-push', 'push'), 'proposed');
            assert.equal(await acknowledge('timeout-push'), 'applied');
          }
          await advance(variant.atMs);
          const final = await board();
          assert.equal(final.resolvedTurn, pin.maxTurns);
          await advance(variant.atMs + pin.turnMs);
          assert.deepEqual(await board(), final, 'board changed after finish');
          await poll();
          return { case: name, firstPush: variant.firstPush, atMs: variant.atMs, position: final.position, winner: final.winner };
        }
        default: assert.fail(`Unknown Beacon variant: ${name}`);
      }
    });
    if (variant.case === 'reverse-first-turn') deliveries.reverse = counts;
    variants.push(observed);
  }
  const report = { fixture: pin.fixture, ...main.observed, variants, deliveries };
  compareBeacon(pin, report);
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , path] = process.argv;
  if (!path) throw new Error('Usage: node replay.mjs path/to/docs/beacon-v2.json');
  console.log(JSON.stringify(await replayBeacon(JSON.parse(await readFile(path, 'utf8')))));
}

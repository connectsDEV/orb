import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { authorityValid, fields, id, int, replyValid, scopeValid } from '../../room/protocol.mjs';
import { compareBeacon } from '../../room/beacon/compare.mjs';
import { beacon, beaconBuild } from '../../room/beacon/definition.mjs';

export const directedEvent = kind => kind === 'outcome' || kind === 'intentRecorded';
const principalOf = holder => holder.split(':')[0];
const sha256 = value => typeof value === 'string' && /^[a-f\d]{64}$/.test(value);
const same = (actual, expected, label) => assert(isDeepStrictEqual(actual, expected), label);
const snapshotFields = ['public', 'private', 'choices', 'revision', 'deadlineMs', 'authority'];

function pairedSources(run, active) {
  const { godot, browser, authority } = run;
  assert(['windows-x64', 'web'].includes(run.target) && typeof run.revision === 'string' && /^[a-f\d]{40}$/.test(run.revision), 'invalid paired target');
  assert(fields(godot, ['principal', 'editorVersion', 'editorSha256', 'addonSha256', 'exportSha256']) &&
    id(godot.editorVersion) && [godot.editorSha256, godot.addonSha256, godot.exportSha256].every(sha256), 'invalid Godot candidate');
  assert(fields(browser, ['principal', 'runtimeSha256', 'artifactSha256']) &&
    [browser.runtimeSha256, browser.artifactSha256].every(sha256), 'invalid browser candidate');
  assert(fields(authority, ['engineSha256', 'artifactSha256']) &&
    [authority.engineSha256, authority.artifactSha256].every(sha256), 'invalid authority candidate');
  const pair = new Set([godot.principal, browser.principal]);
  assert(pair.size === 2 && [...pair].every(name => active.has(name)), 'paired clients must be distinct Beacon players');
  return pair;
}

/** Check one target and room against independently supplied expected scope, capture-source IDs and
 * (for a paired trial) exact runtime/artifact identities. Evidence never grants execution permission.
 *
 * clients[principal] is an ordered stream of { at, kind, source, envelope } records from public
 * replies and directed events, at fixture milliseconds relative to the pinned room clock. Record join,
 * resume, action, outcome, intentRecorded, initial/resolve snapshots for each member, and the fixture inspect snapshots.
 * An action also includes { action: { key, choice, seatId, generation } }, using the fixture alias for the
 * actual request key; omit request credentials, admissions and endpoints. For the two paired clients,
 * initial/resolve snapshots include the independently observed UI surface:
 * { surface: { visibility: 'foreground', board: { position, turn, L, R, winner }, authority } }.
 * Supply the common replay report unchanged and committed as ordered [submissionId, holder] pairs.
 * Agreement checks consistency, not capture provenance, rendering, containment or qualification. */
export function checkBeaconPair(pin, expected, evidence) {
  same(evidence?.run, expected, 'Beacon run identity differs');
  const { kind, scope, startMs, sources } = expected;
  const runFields = ['kind', 'scope', 'startMs', 'sources'];
  assert((kind === 'offline' && fields(expected, runFields)) ||
    (kind === 'paired' && fields(expected, [...runFields, 'target', 'revision', 'godot', 'browser', 'authority'])), 'invalid evidence kind');
  assert(scopeValid(scope) && scope.projectId === beaconBuild.projectId && scope.buildId === beaconBuild.buildId && int(startMs), 'invalid Beacon run scope or clock');
  const holders = new Map(['L', 'R'].map(seat => [pin.initial[seat], seat]));
  for (const [, op, , seat, holder] of pin.steps) if (op === 'claim') holders.set(holder, seat);
  const active = new Set([...holders.keys()].map(principalOf));
  const names = [...new Set([...active, ...pin.watchers])];
  assert(fields(sources, names) && Object.values(sources).every(id) && new Set(Object.values(sources)).size === names.length, 'invalid client sources');
  assert(fields(evidence.clients, names), 'incomplete client evidence');
  const pair = kind === 'paired' ? pairedSources(expected, active) : null;
  compareBeacon(pin, evidence.report);

  const frames = new Map();
  const eventIds = new Set();
  const members = new Set();
  const deliveries = [];
  const frameKey = (name, kind, at) => `${name}/${kind}/${at}`;
  for (const name of names) {
    assert(Array.isArray(evidence.clients[name]), 'invalid client evidence');
    let member, catchup, epoch = 0, sequence = 0, lastAt = 0;
    for (const frame of evidence.clients[name]) {
      const { at, kind, source, envelope } = frame;
      assert(fields(frame, ['at', 'kind', 'source', 'envelope', ...(kind === 'action' ? ['action'] : [])],
        kind === 'snapshot' && pair?.has(name) ? ['surface'] : []), 'invalid Beacon observation');
      assert(source === sources[name], 'Beacon client source differs');
      assert(int(at) && at >= lastAt, 'Beacon client observations out of order');
      lastAt = at;
      replyValid(envelope);
      same(envelope.scope, scope, 'Beacon envelope scope differs');
      assert(envelope.serverTimeMs === startMs + at, 'Beacon envelope time differs');
      assert(!eventIds.has(envelope.messageId), 'reused Beacon envelope');
      eventIds.add(envelope.messageId);
      const attaching = kind === 'join' || kind === 'resume';
      if (attaching) {
        const result = envelope.result;
        assert(id(result?.memberId) && result.gameId === beacon.gameId && result.definitionVersion === beacon.definitionVersion, 'invalid Beacon membership');
        if (kind === 'join') {
          assert(at === 0 && !member && !members.has(result.memberId), 'reused Beacon membership');
          members.add(member = result.memberId);
        } else assert(member && result.memberId === member, 'Beacon reconnect changed member');
      } else assert(member, 'Beacon observation before join');
      const directed = directedEvent(kind);
      assert(int(envelope.epoch, 1) && int(envelope.sequence, 1), 'invalid Beacon cursor');
      // The public SDK delivers catch-up events before it returns the resume reply.
      if (catchup) {
        assert((directed || kind === 'resume') && at === catchup.at && envelope.epoch === catchup.epoch &&
          envelope.sequence > catchup.sequence, 'stale Beacon cursor during catch-up');
        catchup = kind === 'resume' ? undefined : { at, epoch: envelope.epoch, sequence: envelope.sequence };
      } else if (directed && envelope.epoch > epoch) {
        catchup = { at, epoch: envelope.epoch, sequence: envelope.sequence };
      } else {
        assert(attaching ? envelope.epoch > epoch : envelope.epoch === epoch && envelope.sequence > sequence, 'stale Beacon cursor');
      }
      if (!catchup) ({ epoch, sequence } = envelope);
      if (directed) {
        assert(fields(envelope.result, ['name', 'value']) && envelope.result.name === kind, 'invalid Beacon directed event');
        deliveries.push({ name, at, kind, value: envelope.result.value });
      } else {
        const key = frameKey(name, kind, at);
        assert(!frames.has(key), 'duplicate Beacon observation');
        frames.set(key, frame);
      }
    }
    assert(!catchup, 'Beacon catch-up is missing its resume reply');
  }

  function take(name, kind, at) {
    const key = frameKey(name, kind, at);
    const frame = frames.get(key);
    assert(frame, `missing ${kind} for ${name} at ${at}`);
    frames.delete(key);
    return frame;
  }

  function projection(view) {
    assert(fields(view, snapshotFields), 'invalid Beacon projection');
    if (view.authority === null) same([view.private, view.choices, view.revision, view.deadlineMs], [null, [], 0, null], 'spectator received seat data');
    else assert(authorityValid(view.authority) && fields(view.private, ['distanceToHome', 'intent']), 'invalid Beacon seat projection');
    return view;
  }

  function authority(holder) {
    return holder === 'spectator' ? null : { seatId: holders.get(holder), generation: Number(holder.split(':')[1]) };
  }

  function holderOn(board, name) {
    return principalOf(board.L) === name ? board.L : principalOf(board.R) === name ? board.R : 'spectator';
  }

  function checkView(view, board, holder, intent, label) {
    projection(view);
    same(view.public, board, `Beacon ${label} board differs`);
    const seat = authority(holder);
    same(view.authority, seat, `Beacon ${label} seat differs`);
    if (seat) {
      same(view.private.distanceToHome, Math.abs(board.position - pin.endpoints[seat.seatId]), `Beacon ${label} distance differs`);
      same(view.private.intent, intent, `Beacon ${label} private intent differs`);
      const playing = board.winner === null;
      same(view.choices, playing && !intent ? ['push', 'hold'] : [], `Beacon ${label} choices differ`);
      same(view.revision, playing ? board.turn : 0, `Beacon ${label} revision differs`);
      same(view.deadlineMs, playing ? startMs + board.turn * pin.turnMs : null, `Beacon ${label} deadline differs`);
    } else assert(intent === null, `Beacon ${label} spectator has an expected intent`);
  }

  function board(at, expectedBoard) {
    for (const name of names) {
      const { envelope: { result: view }, surface } = take(name, 'snapshot', at);
      checkView(view, expectedBoard, holderOn(expectedBoard, name), null, 'resolved');
      if (pair?.has(name)) {
        const { resolvedTurn, ...displayedBoard } = expectedBoard;
        assert(surface?.visibility === 'foreground', 'Beacon visible sample is missing or hidden');
        same(surface, { visibility: 'foreground', board: displayedBoard, authority: view.authority }, 'Beacon visible sample differs');
      }
    }
  }

  for (const name of names) same(projection(take(name, 'join', 0).envelope.result.projection).authority, null, 'Beacon join exposed authority');
  let currentBoard = { ...pin.initial, resolvedTurn: 0 };
  board(0, currentBoard);
  const submissions = new Map();
  const submissionIds = new Set();
  const appliedAt = new Map();
  const intents = new Map();
  const commit = key => {
    const { id: submissionId, holder, choice } = submissions.get(key);
    intents.set(holder, { submissionId, choice, status: 'applied' });
  };
  for (const [at, op, a, b, c, d, winner] of pin.steps) {
    if (op === 'resolve') {
      currentBoard = { resolvedTurn: a, turn: a + (winner === null ? 1 : 0), position: b, L: c, R: d, winner };
      intents.clear();
      board(at, currentBoard);
    } else if (op === 'revoke') {
      currentBoard[holders.get(a)] = b;
      intents.delete(a);
    } else if (op === 'claim') currentBoard[b] = c;
    else if (op === 'resume') {
      const { projection: resumed } = take(a, 'resume', at).envelope.result;
      checkView(resumed, currentBoard, b, intents.get(b) ?? null, 'reconnect');
    } else if (op === 'action') {
      const frame = take(principalOf(a), 'action', at);
      same(frame.action, { key: b, choice: c, ...authority(a) }, 'Beacon action binding differs');
      const { result, error } = frame.envelope;
      if (!['proposed', 'applied'].includes(d)) {
        assert(error === d, 'Beacon action result differs');
        continue;
      }
      assert(fields(result, ['submissionId', 'status']) && id(result.submissionId) && result.status === d, 'Beacon action result differs');
      const prior = submissions.get(b);
      if (prior) assert(result.submissionId === prior.id, 'Beacon action replay changed submission');
      else {
        assert(!submissionIds.has(result.submissionId), 'reused Beacon submission');
        submissionIds.add(result.submissionId);
        submissions.set(b, { id: result.submissionId, holder: a, choice: c, turn: currentBoard.turn });
      }
    } else if (op === 'commit') commit(a);
    else if (op === 'acknowledge') {
      if (b === 'applied' && !appliedAt.has(a)) {
        appliedAt.set(a, at);
        commit(a);
      } else if (b === 'rejected') {
        const seat = holders.get(submissions.get(a).holder);
        if (currentBoard[seat] === 'draining') currentBoard[seat] = 'vacant';
      }
    } else if (op === 'inspect') {
      const intent = b === null ? null : { submissionId: submissions.get(b)?.id, choice: c, status: d };
      checkView(take(a, 'snapshot', at).envelope.result, currentBoard, holderOn(currentBoard, a), intent, 'inspection');
    }
  }
  assert(frames.size === 0, 'unexpected Beacon observations');
  same(evidence.committed, pin.effects.map(([key, holder]) => [submissions.get(key)?.id, holder]), 'Beacon committed effects differ');
  const applied = new Map(pin.effects.map(([key, holder]) => {
    const { id, turn } = submissions.get(key);
    return [id, { name: principalOf(holder), at: appliedAt.get(key), seatId: holders.get(holder), turn }];
  }));
  const counts = () => Object.fromEntries(names.map(name => [name, { rpc: 0, outcomes: 0 }]));
  const main = counts();
  const received = new Set();
  const directed = new Set();
  for (const { name, at, kind, value } of deliveries) {
    const match = applied.get(value?.submissionId);
    assert(match?.name === name && at >= match.at, 'unexpected or misdirected Beacon delivery');
    if (kind === 'outcome') {
      assert(fields(value, ['submissionId', 'status']) && value.status === 'applied' &&
        !received.has(value.submissionId), 'invalid or repeated Beacon receipt');
      received.add(value.submissionId);
      main[name].outcomes++;
    } else {
      assert(fields(value, ['submissionId', 'seatId', 'turn']) && value.seatId === match.seatId && value.turn === match.turn &&
        !directed.has(value.submissionId), 'invalid or repeated Beacon directed delivery');
      directed.add(value.submissionId);
      main[name].rpc++;
    }
  }
  assert(received.size === applied.size, 'missing Beacon applied receipts');
  assert(directed.size === applied.size, 'missing Beacon directed delivery evidence');
  const reverse = counts();
  for (const [, holder] of pin.variants.find(variant => variant.case === 'reverse-first-turn').effects) {
    const recipient = reverse[principalOf(holder)];
    recipient.outcomes++;
    recipient.rpc++;
  }
  same(evidence.report.deliveries, { main, reverse }, 'Beacon replay delivery evidence differs');
  return { kind, target: kind === 'paired' ? expected.target : null };
}

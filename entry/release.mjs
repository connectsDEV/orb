import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { listenConsole } from '../platform/console/server.mjs';

function post(origin, path, headers, body) {
  assert.match(origin, /^http:\/\/127\.0\.0\.1:[1-9]\d*$/, 'Expected a disposable loopback listener');
  return fetch(origin + path, { method: 'POST', headers: { origin, ...headers }, body,
    redirect: 'error', signal: AbortSignal.timeout(5000) });
}

async function session(desk, role) {
  const headers = { authorization: `Bearer ${randomBytes(32).toString('hex')}`, 'content-type': 'application/json' };
  const request = await post(desk.url, '/request', headers, '{}');
  assert.equal(request.status, 200, 'Requesting a desk tab');
  const { code } = await request.json();
  desk.allow(code, role, ['alpha']);
  return async (action, data = {}, status = 200, error) => {
    const response = await post(desk.url, '/api', headers, JSON.stringify({ action, ...data }));
    const reply = await response.json();
    assert.equal(response.status, status, `${role} ${action}: ${reply.error ?? 'no error'}`);
    assert.equal(reply.error, error, `${role} ${action}`);
    if (status === 200) assert.ok(reply.state, `${role} ${action}: missing desk state`);
    return reply;
  };
}

async function readRevision(ticket, status = 200) {
  const response = await ticket('/revision');
  assert.equal(response.status, status, 'Reading the paired Beacon revision');
  return status === 200 ? response.json() : response.text();
}

async function openRelease(creator, artifact, version, seat) {
  const { result } = await creator('preview', { artifact });
  assert.equal(result.artifact, artifact);
  const ticket = path => post(result.url, path, {}, `code=${result.pairing}`);
  const page = await ticket('/open');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  assert.match(await page.text(), /<title>Beacon · Local release<\/title>/);
  const revision = await readRevision(ticket);
  assert.deepEqual(revision, { tenant: 'alpha', artifact, version, seat });
  return { ticket, revision };
}

async function promote(creator, version, seat, active) {
  const { result: { artifact }, state } = await creator('build', { version });
  assert.match(artifact, /^[a-f0-9]{64}$/);
  const build = state.releases.artifacts.find(row => row.id === artifact);
  assert.equal(build.version, version);
  assert.equal(build.base, active);
  assert.equal(build.state, 'built');
  const { error: unread } = await creator('stage', { artifact }, 409, 'invalid_transition');
  const first = await openRelease(creator, artifact, version, seat);
  const staged = (await creator('stage', { artifact })).state.releases;
  assert.equal(staged.staged, artifact);
  assert.equal(staged.active, active);
  await readRevision(first.ticket, 403);
  const { error: unchecked } = await creator('promote', { artifact }, 409, 'invalid_transition');
  const second = await openRelease(creator, artifact, version, seat);
  const promoted = (await creator('promote', { artifact })).state.releases;
  assert.equal(promoted.active, artifact);
  assert.equal(promoted.fallback, active);
  await readRevision(second.ticket, 403);
  return { artifact, unread, unchecked };
}

export async function run() {
  const desk = await listenConsole();
  try {
    const creator = await session(desk, 'creator');
    const operator = await session(desk, 'operator');
    const player = await session(desk, 'player');
    const { error: deniedBuild } = await operator('build', { version: '1.0.0' }, 403, 'forbidden');
    const { error: deniedInput } = await creator('build', { version: '1.0.0', path: 'outside' }, 400, 'malformed');
    const initial = (await creator('state')).state;
    assert.deepEqual(initial.releases.artifacts, []);
    assert.deepEqual(initial.events, []);

    const first = await promote(creator, '1.0.0', 'L', null);
    const event = { eventId: 'opening' };
    const content = { version: 'winter', points: 3, cosmetic: 'crest', price: 125, artifact: first.artifact };
    await creator('publish', content);
    await creator('feature', { version: content.version });
    await creator('schedule', { ...event, seasonId: 'winter-cup', duration: 90 });
    await creator('activate', event);
    await operator('open', event);
    const joined = (await player('join', event)).state.events[0];
    assert.equal(joined.room.seatId, 'L');
    assert.equal(joined.room.position, 4);

    const second = await promote(creator, '1.0.1', 'R', first.artifact);
    const pinned = await openRelease(creator, second.artifact, '1.0.1', 'R');
    await creator('publish', { ...content, version: 'spring', points: 9, artifact: second.artifact });
    await creator('feature', { version: 'spring' });
    const play = (choice, turn, status, error) => player('play', { ...event, choice, turn }, status, error);
    const inspection = (await creator('state')).state;
    assert.equal(inspection.activeUsers, 1);
    assert.equal(inspection.featured, 'spring');
    assert.equal(inspection.events[0].content.version, content.version);
    assert.equal(inspection.events[0].room.buildId, first.artifact);
    const moved = (await play('push', 1)).state.events[0];
    assert.equal(moved.room.position, 3);
    assert.equal(moved.stats.score, 3);

    await creator('suspend');
    const { error: suspended } = await play('push', 2, 409, 'closed');
    const rolledBack = (await creator('rollback', { artifact: second.artifact })).state.releases;
    assert.equal(rolledBack.active, first.artifact);
    assert.equal(rolledBack.artifacts.find(row => row.id === second.artifact).state, 'draining');
    const { error: drainBlocked } = await creator('retire', { artifact: second.artifact }, 409, 'draining');
    assert.deepEqual(await readRevision(pinned.ticket), pinned.revision);
    const end = await pinned.ticket('/end');
    assert.equal(end.status, 204);
    await readRevision(pinned.ticket, 403);
    const retired = (await creator('retire', { artifact: second.artifact })).state.releases;
    assert.equal(retired.artifacts.find(row => row.id === second.artifact).state, 'retired');
    await creator('feature', { version: content.version });
    await creator('resume');
    const restored = await openRelease(creator, first.artifact, '1.0.0', 'L');
    const resumed = (await play('push', 2)).state.events[0];
    assert.equal(resumed.room.buildId, restored.revision.artifact);
    assert.equal(resumed.room.position, 2);
    assert.equal(resumed.stats.score, 6);
    const completed = (await operator('complete', event)).state;
    assert.equal(completed.events[0].status, 'completed');
    assert.equal(completed.activeUsers, 0);
    assert.equal((await restored.ticket('/end')).status, 204);

    return [{
      title: 'Creator desk and trusted Beacon release',
      outcome: `Promoted 1.0.0 (${first.artifact}) and 1.0.1 (${pinned.revision.artifact}) after separate private and staged reads. Rollback admitted ${restored.revision.version} (${restored.revision.artifact}) while the 1.0.1 ticket stayed pinned until ended. The ${inspection.events[0].content.version} event kept its original build and scored ${moved.stats.score} → ${resumed.stats.score} across rollout and rollback.`,
      refusal: `Desk refused operator build (${deniedBuild}), a build path field (${deniedInput}), stage and promotion without reads (${first.unread}, ${first.unchecked}), suspended play (${suspended}), and retirement with a live ticket (${drainBlocked}). Fenced or ended release tickets returned HTTP 403.`,
      limitation: 'Trusted first-party bytes and synthetic roles on disposable IPv4 loopback. Preview checks read HTML and revision bytes; no browser rendering, independent approval, untrusted execution, hosting qualification or external release was exercised.',
    }];
  } finally {
    await desk.close();
  }
}

// Copy to the clean unpack root and run there with the platform/releases lock installed.
// Review: node clean-rollback.mjs > EXTERNAL_REVIEW.json (preserve UTF-8 bytes).
// Independently review both plans and rollback records against this source. Retain the
// SHA-256 of the reviewed file outside the unpack; the script never supplies approval.
// Confirm: set BAGLE_ROLLBACK_REVIEW to that external file and
// BAGLE_ROLLBACK_REVIEW_SHA256 to its independently retained hash; run the same command
// without redirection and keep stdin open. Each JSON preview record gives its URL and
// the exact line to send after checking the page. EOF or timeout aborts the exercise.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { captureBundle, openDeployment, readBundle } from './platform/deploy/index.mjs';

const run = promisify(execFile);
const targets = ['self', 'cloudflare'];
const previewMs = 120_000;
const page = 'index.html', style = 'council.css', server = 'game.mjs';
const scope = { tenantId: 'clean-release', gameId: 'council' };
const descriptor = JSON.stringify({ protocol: 'bagle/room/v2', scope, base: null, entry: server, preview: page,
  files: [{ path: page, visibility: 'public' }, { path: style, visibility: 'public' }, { path: server, visibility: 'server' }] });
const css = `:root { color-scheme: dark; font: 18px/1.5 system-ui, sans-serif; background: #0c2030; color: #eef6fa; }
body { margin: 0; padding: clamp(1rem, 6vw, 5rem); }
main { max-width: 42rem; margin: auto; }
h1 { font-size: clamp(2rem, 8vw, 4rem); line-height: 1; margin: .5em 0; }
article { background: #15394a; border: 1px solid #437084; border-radius: 1rem; padding: 1.5rem; }
header, dt, footer { color: #ace1e2; }
dl { display: grid; grid-template-columns: 1fr 1fr; gap: .5rem; }
dd { margin: 0; font-weight: 650; }
footer { margin-top: 1rem; }
`;

function bulletin(number, session, room, seats) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Council — ${session}</title>
<link rel="stylesheet" href="council.css">
</head>
<body>
<main>
<header>COUNCIL / MEETING BULLETIN</header>
<h1>Choose a delegate</h1>
<article>
<h2>${session}</h2>
<dl><dt>Room</dt><dd>${room}</dd><dt>Seats</dt><dd>${seats}</dd></dl>
<p>Vote for another seat or skip. A tie leaves the seat vacant.</p>
</article>
<footer>Build ${number} · Static release preview</footer>
</main>
</body>
</html>
`;
}

const builds = [bulletin('01', 'Morning session', 'East Hall', 7), bulletin('02', 'Evening session', 'North Hall', 7)];
// Copy the verified first-party game harness as server-only bytes. Never import it.
const gameSource = await readFile(new URL('./kit/examples/council/game.mjs', import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

async function writeBuild(scratch, name, html) {
  const directory = join(scratch, name);
  await mkdir(directory);
  for (const [file, text] of [['bagle.json', descriptor], [page, html], [style, css], [server, gameSource]]) {
    await writeFile(join(directory, file), text, { flag: 'wx' });
  }
  return directory;
}

async function retainedReview(root) {
  const { BAGLE_ROLLBACK_REVIEW: file, BAGLE_ROLLBACK_REVIEW_SHA256: pin } = process.env;
  if (file === undefined && pin === undefined) return;
  assert(file && /^[a-f0-9]{64}$/u.test(pin ?? ''), 'Confirmation requires an external review file and its retained SHA-256');
  const reviewPath = await realpath(file);
  const path = relative(root, reviewPath);
  assert(isAbsolute(path) || path.startsWith(`..${sep}`), 'Keep the review file outside the unpack');
  const bytes = await readFile(reviewPath);
  assert.equal(sha256(bytes), pin, 'External review bytes do not match the retained SHA-256');
  return { pin, review: JSON.parse(bytes.toString('utf8')) };
}

function checkRollback(review, baseline, candidate) {
  const { expectedActive, restore, existingRooms, reviewRequired } = candidate.plan.migration.rollback;
  assert.equal(reviewRequired, true);
  assert.deepEqual(review.scope, scope);
  assert.equal(review.expectedActive, expectedActive);
  assert.equal(expectedActive, candidate.plan.snapshot.id);
  assert.equal(review.restore, restore);
  assert.equal(restore, baseline.plan.snapshot.id);
  assert.equal(review.existingRooms, existingRooms);
  assert.equal(existingRooms, 'drain');
  assert.equal(review.from, candidate.digest);
  assert.equal(review.to, baseline.digest);
  assert.match(review.digest, /^[a-f0-9]{64}$/u);
}

async function inspectTarget(cli, target, first, next) {
  const baseline = JSON.parse(await cli('plan', target, first));
  const candidate = JSON.parse(await cli('plan', target, next, first));
  for (const { plan } of [baseline, candidate]) {
    assert.equal(plan.status, 'unsigned');
    assert.equal(plan.snapshot.target, target);
    assert.deepEqual(plan.snapshot.scope, scope);
    assert.equal(plan.host.execute, false);
    assert.equal(plan.transport.publicIngress, false);
    assert.equal(plan.transport.privateOrigin, true);
    assert.deepEqual(new Map(plan.snapshot.manifest.files.map(file => [file.path, file.visibility])),
      new Map([[page, 'public'], [style, 'public'], [server, 'server']]));
  }
  assert.equal(baseline.plan.base, null);
  assert.equal(candidate.plan.base, baseline.plan.snapshot.id);
  assert.equal(candidate.plan.rollback, baseline.plan.snapshot.id);
  assert.equal(baseline.plan.host.migrations.length, 1);
  assert.equal(candidate.plan.host.migrations.length, 0);

  // reviewRollback needs the baseline followed by the candidate to be activated.
  // Prepare both in memory; no detached pack, listener, admission or rollback.
  const old = await captureBundle(first, target);
  const latest = await captureBundle(next, target, old);
  const host = openDeployment(old);
  try {
    for (const [bundle, planned] of [[old, baseline], [latest, candidate]]) {
      assert.deepEqual({ plan: bundle.plan, digest: bundle.digest }, planned);
      host.build(bundle, planned.digest);
      host.activate(bundle, planned.digest);
    }
    const rollback = host.reviewRollback();
    checkRollback(rollback, baseline, candidate);
    return { target, baseline, candidate, rollback };
  } finally { await host.close(); }
}

async function packTarget(cli, { target, baseline, candidate }, first, next, changed) {
  await assert.rejects(cli('pack', target, changed, candidate.digest, first),
    error => error.code === 1 && error.stdout === '' && error.stderr.split(/\r?\n/u).includes('review_changed'));
  const old = readBundle(await cli('pack', target, first, baseline.digest), baseline.digest);
  const text = await cli('pack', target, next, candidate.digest, first);
  const latest = readBundle(text, candidate.digest, old);
  assert.throws(() => readBundle(text, candidate.digest), { code: 'base_changed' });
  const tampered = JSON.parse(text);
  const bytes = Buffer.from(tampered.payload.public[page], 'base64');
  const offset = bytes.indexOf('Evening session');
  assert(offset >= 0, 'Candidate package must contain the evening session bulletin');
  bytes[offset] = 0x65; // Change only the first byte of the bulletin's watch label.
  tampered.payload.public[page] = bytes.toString('base64');
  assert.throws(() => readBundle(JSON.stringify(tampered), candidate.digest, old), { code: 'input_changed' });
  return [old, latest];
}

async function observePreview(host, latest, target, lines, eof) {
  eof.throwIfAborted();
  const preview = await host.preview(latest);
  let timer;
  try {
    const url = new URL(preview.url);
    assert.equal(url.hostname, '127.0.0.1');
    assert.equal(url.protocol, 'http:');
    assert.equal(url.pathname, `/${page}`);
    assert(url.port);
    async function probe(path, status, expected) {
      const response = await fetch(new URL(path, url), {
        redirect: 'error', signal: AbortSignal.any([eof, AbortSignal.timeout(5000)]),
      });
      const bytes = Buffer.from(await response.arrayBuffer());
      assert.equal(response.status, status, path);
      assert.deepEqual(bytes, Buffer.from(expected), path);
    }
    await probe(page, 200, builds[1]);
    await probe(style, 200, css);
    await probe(server, 404, '');
    eof.throwIfAborted();
    const continueWith = `continue ${target}`;
    console.log(JSON.stringify({ phase: 'preview', target, url: url.href, continueWith, timeoutMs: previewMs }));
    const result = await Promise.race([lines.next(), new Promise(resolve => {
      timer = setTimeout(resolve, previewMs);
    })]);
    assert(result, `${target} browser observation timed out`);
    assert(!result.done, `${target} browser observation ended on stdin EOF`);
    assert.equal(result.value, continueWith, `Expected ${continueWith} after browser observation`);
  } finally {
    clearTimeout(timer);
    await preview.close();
  }
}

function checkAdmission(ticket, artifact, build) {
  assert.equal(ticket.artifact, artifact);
  assert.deepEqual(Buffer.from(ticket.read(page)), Buffer.from(build));
  assert.deepEqual(Buffer.from(ticket.read(style)), Buffer.from(css));
  assert.throws(() => ticket.read(server), { code: 'not_found' });
}

async function exercise({ target, baseline, candidate, rollback }, [old, latest], lines, eof) {
  const oldId = old.plan.snapshot.id, latestId = latest.plan.snapshot.id;
  const host = openDeployment(old);
  try {
    host.build(old, baseline.digest);
    host.activate(old, baseline.digest);
    const original = host.admit();
    checkAdmission(original, oldId, builds[0]);
    host.build(latest, candidate.digest);
    await observePreview(host, latest, target, lines, eof);
    host.activate(latest, candidate.digest);
    const pinned = host.admit();
    checkAdmission(pinned, latestId, builds[1]);
    checkAdmission(original, oldId, builds[0]);
    assert.deepEqual(host.reviewRollback(), rollback);
    assert.throws(() => host.rollback(baseline.digest), { code: 'review_changed' });
    assert.equal(host.status().active, latestId);
    assert.equal(host.rollback(rollback.digest).active, oldId);
    const fresh = host.admit();
    checkAdmission(fresh, oldId, builds[0]);
    checkAdmission(pinned, latestId, builds[1]);
    assert.throws(() => host.drain(latestId), { code: 'draining' });
    assert.equal(host.status().artifacts.find(row => row.id === latestId).state, 'draining');
    pinned.end();
    host.drain(latestId);
    const status = host.status();
    assert.equal(status.artifacts.find(row => row.id === latestId).state, 'retired');
    assert.equal(status.active, oldId);
    assert.throws(() => pinned.read(page), { code: 'forbidden' });
    assert.throws(() => host.rollback(rollback.digest), { code: 'invalid_transition' });
    fresh.end();
    original.end();
    return { target, previouslyActive: latestId, newAdmission: fresh.artifact, pinnedAdmission: pinned.artifact,
      drainRefusal: 'draining', retired: latestId, changedSource: 'review_changed', changedPack: 'input_changed' };
  } finally { await host.close(); }
}

async function main() {
  assert.equal(process.argv.length, 2, 'Use the environment, not arguments, to supply the external review and pin');
  const root = await realpath(import.meta.dirname);
  assert.equal(await realpath(process.cwd()), root, 'Run from the clean unpack root');
  const approved = await retainedReview(root);
  const scratch = await mkdtemp(join(tmpdir(), 'bagle-clean-rollback-'));
  const cli = async (...args) => (await run(process.execPath, [join(root, 'platform', 'deploy', 'cli.mjs'), ...args],
    { cwd: root, timeout: 10_000, windowsHide: true })).stdout;
  try {
    const first = await writeBuild(scratch, 'baseline', builds[0]);
    const next = await writeBuild(scratch, 'candidate', builds[1]);
    const review = { phase: 'review', format: 'bagle/clean-rollback/v1', releases: [] };
    for (const target of targets) review.releases.push(await inspectTarget(cli, target, first, next));
    for (const version of ['baseline', 'candidate']) {
      assert.notEqual(review.releases[0][version].digest, review.releases[1][version].digest);
    }
    if (!approved) {
      console.log(JSON.stringify(review, null, 2));
      return;
    }
    assert.deepEqual(review, approved.review, 'Recreated plans or rollback reviews differ from the external review');
    const changed = await writeBuild(scratch, 'changed-candidate', builds[1].replace('Evening session', 'evening session'));
    const packages = [];
    for (const item of approved.review.releases) packages.push(await packTarget(cli, item, first, next, changed));
    // Exercise the detached packages, not files from the source directories.
    for (const directory of [first, next, changed]) await rm(directory, { recursive: true });
    const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
    const eof = new AbortController();
    input.once('close', () => eof.abort(new Error('Browser observation ended on stdin EOF')));
    try {
      const lines = input[Symbol.asyncIterator]();
      const outcomes = [];
      for (const [i, item] of approved.review.releases.entries()) {
        outcomes.push(await exercise(item, packages[i], lines, eof.signal));
      }
      console.log(JSON.stringify({ phase: 'confirmed', reviewSha256: approved.pin, outcomes }));
    } finally { input.close(); }
  } finally { await rm(scratch, { recursive: true, force: true }); }
}

await main();

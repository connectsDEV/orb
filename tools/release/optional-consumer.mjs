// Copy this private check into the clean, offline npm consumer. No game or editor is started.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

assert.equal(process.argv.length, 2, 'Usage: node optional-consumer.mjs');
const consumer = realpathSync(import.meta.dirname);
const nodeModules = join(consumer, 'node_modules');
const read = path => readFileSync(path, 'utf8');
const manifests = new Map();
for (const [name, version] of Object.entries({
  '@bagle/game-kit': '0.1.0', '@bagle/room': '0.2.0', '@bagle/lobby': '0.2.0', '@bagle/treasury': '0.1.0',
  '@bagle/phaser': '0.1.0', '@bagle/three': '0.1.0', '@bagle/react': '0.1.0', '@bagle/godot': '0.1.0',
  '@bagle/practice': '0.2.0', '@bagle/practice-policy': '0.1.0', '@bagle/player-policy-example': '0.1.0',
  '@bagle/proof-profiles': '0.1.0', '@bagle/tournament': '0.1.0', '@bagle/rival-policy': '0.1.0',
  phaser: '3.90.0', three: '0.182.0', react: '19.3.1', 'react-dom': '19.3.1',
})) {
  const root = join(nodeModules, name);
  const path = findPackageJSON(name, import.meta.url);
  assert.ok(path, `${name}: missing package`);
  assert.equal(realpathSync(path), join(root, 'package.json'), `${name}: not installed in the consumer`);
  const manifest = JSON.parse(read(path));
  assert.equal(manifest.name, name);
  assert.equal(manifest.version, version, `${name}: wrong installed version`);
  manifests.set(name, manifest);
}

async function installed(specifier) {
  const [scope, name] = specifier.split('/');
  const pkg = scope.startsWith('@') ? `${scope}/${name}` : scope;
  const entry = realpathSync(fileURLToPath(import.meta.resolve(specifier)));
  assert.ok(entry.startsWith(join(nodeModules, pkg) + sep), `${specifier}: entry is not consumer-local`);
  return import(specifier);
}

async function check(label, exercise) {
  try {
    await exercise();
    console.log(`PASS ${label}`);
  } catch (cause) {
    throw new Error(`FAIL ${label}: ${cause.message}`, { cause });
  }
}

await check('Phaser: buffer projections before scene attachment; refuse work after abort', async () => {
  const { createSceneBinding } = await installed('@bagle/phaser');
  // Phaser's browser entry needs a DOM. Exercise the public pre-scene lifetime without a stand-in scene.
  const lifetime = new AbortController();
  const binding = createSceneBinding({
    signal: lifetime.signal,
    createSprite: (scene, { x, y, texture }) => scene.add.sprite(x, y, texture),
    updateSprite: (_scene, sprite, { x, y }) => sprite.setPosition(x, y),
  });
  assert.equal(binding.render(new Map([['beacon', { x: 4, y: 0, texture: 'beacon' }]])), true);
  assert.equal(binding.render(null), true);
  lifetime.abort();
  assert.equal(binding.render(new Map()), false);
  assert.equal(binding.attach(null), false);
});

await check('Three: interpolate actual Object3D positions and remove only owned objects', async () => {
  const { bindObjects } = await installed('@bagle/three');
  const { Object3D, Vector3 } = await installed('three');
  const parent = new Object3D();
  const unrelated = new Object3D();
  parent.add(unrelated);
  const removed = [];
  const binding = bindObjects(parent, {
    create(id) {
      const child = new Object3D();
      child.name = id;
      return child;
    },
    dispose(child) { removed.push(child.name); },
    interpolationMs: 100,
  });
  assert.equal(binding.update(new Map([['beacon', new Vector3(2, 0, 0)]]), 0), false);
  const child = parent.getObjectByName('beacon');
  assert.deepEqual(child.position.toArray(), [2, 0, 0]);
  assert.equal(binding.update(new Map([['beacon', new Vector3(6, 4, 0)]]), 100), true);
  assert.equal(binding.advance(150), true);
  assert.deepEqual(child.position.toArray(), [4, 2, 0]);
  assert.equal(binding.advance(200), false);
  assert.deepEqual(child.position.toArray(), [6, 4, 0]);
  assert.equal(binding.update(new Map(), 200), false);
  assert.equal(child.parent, null);
  assert.deepEqual(removed, ['beacon']);
  assert.equal(binding.update(new Map([['replacement', new Vector3()]]), 300), false);
  binding.dispose();
  assert.deepEqual(removed, ['beacon', 'replacement']);
  assert.deepEqual(parent.children, [unrelated]);
  assert.equal(binding.update(new Map([['late', new Vector3()]]), 400), false);
  assert.equal(parent.getObjectByName('late'), undefined);
});

await check('React: real server renderer, spectator projection, and disposed binding', async () => {
  const { createElement } = await installed('react');
  const { renderToStaticMarkup } = await installed('react-dom/server');
  const { createLobbyBinding, LobbyProvider, useConnection, useRoom, useSeat } = await installed('@bagle/react');
  const lifetime = new AbortController();
  const binding = createLobbyBinding({ signal: lifetime.signal, submit() {
    throw new Error('This read-only consumer has no action transport.');
  } });
  const view = { roomId: 'release-check', phase: 'lobby', spectatorDelayMs: 0, busy: false, game: null,
    you: { id: 'viewer', role: 'spectator', connected: true, seatId: null, generation: null, receipt: null,
      ready: false, isHost: false, canAct: false, canStart: false, graceUntil: null, promotion: null } };
  let latest;
  const unsubscribe = binding.subscribe(() => { latest = binding.getSnapshot(); });
  binding.render(view);
  assert.equal(latest.view, view);
  assert.equal(await latest.submit({ revision: 1, choice: 'push' }), undefined);
  function Status() {
    const connection = useConnection();
    const room = useRoom();
    const seat = useSeat();
    return createElement('output', null, `${connection}:${room?.id ?? 'no-room'}:${seat?.id ?? 'no-seat'}`);
  }
  // SSR uses the provider's empty server snapshot even if the client store has a view.
  assert.equal(renderToStaticMarkup(createElement(LobbyProvider, { binding }, createElement(Status))),
    '<output>outside-room:no-room:no-seat</output>');
  assert.throws(() => renderToStaticMarkup(createElement(Status)), /Lobby hooks require a LobbyProvider/);
  lifetime.abort();
  assert.equal(latest.view, null);
  const cleared = binding.getSnapshot();
  binding.render(view);
  assert.equal(binding.getSnapshot(), cleared);
  unsubscribe();
});

await check('Godot: copy the add-on alone and resolve the separate sample scene and scripts', () => {
  const pack = join(nodeModules, '@bagle/godot');
  const addon = 'addons/bagle_room';
  const client = `${addon}/room_client.gd`;
  const strict = `${addon}/strict_json.gd`;
  const resource = (root, uri, expected) => {
    assert.equal(uri, `res://${expected}`);
    return read(join(root, expected));
  };
  const preloaded = source => source.match(/\bpreload\("([^"]+)"\)/u)?.[1];
  const staging = mkdtempSync(join(consumer, '.godot-addon-'));
  try {
    const target = join(staging, addon);
    mkdirSync(join(staging, 'addons'));
    cpSync(join(pack, addon), target, { recursive: true, force: false, errorOnExist: true });
    assert.deepEqual(readdirSync(staging), ['addons']);
    assert.deepEqual(readdirSync(target).sort(), ['room_client.gd', 'strict_json.gd']);
    const roomClient = read(join(staging, client));
    assert.match(roomClient, /^class_name BagleRoomClient$/mu);
    assert.match(resource(staging, preloaded(roomClient), strict), /^extends RefCounted$/mu);

    const project = read(join(pack, 'project.godot'));
    const scene = resource(pack, project.match(/^run\/main_scene="([^"]+)"$/mu)?.[1], 'beacon/player.tscn');
    const script = scene.match(/^\[ext_resource type="Script" path="([^"]+)" id="([^"]+)"\]$/mu);
    assert.ok(script, 'Beacon scene needs an external script');
    assert.ok(scene.split(/\r?\n/u).includes(`script = ExtResource("${script[2]}")`), 'Beacon scene must attach its script');
    const player = resource(pack, script[1], 'beacon/player.gd');
    assert.equal(resource(pack, preloaded(player), client), roomClient);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
});

// The tournament checks both installed policy digests before loading either.
const tournament = await installed('@bagle/tournament');
const [practicePolicy, rivalPolicy] = await Promise.all([
  installed('@bagle/practice-policy'), installed('@bagle/rival-policy'),
]);
const projection = (seatId, position, turn, choices = ['push', 'hold']) => ({
  authority: seatId === null ? null : { seatId, generation: 1 }, choices, public: { position, turn },
});
await check('Treasury: proposer cannot stop the project and owner Stop survives reopening', async () => {
  const { openTreasury, treasuryRoles } = await installed('@bagle/treasury');
  const principals = Object.fromEntries(treasuryRoles.map(role => [role, Object.freeze({})]));
  const root = mkdtempSync(join(consumer, 'operator-'));
  const open = () => openTreasury({ path: join(root, 'review.sqlite'), principals, clock: Date.now });
  const request = { obligation: 'local-inventory', lane: 'cctp', direction: 'forward' };
  let treasury;
  try {
    treasury = open();
    assert.throws(() => treasury.stop(principals.proposer), /Treasury role required/);
    assert.equal(treasury.status(principals.auditor, request.obligation).stopped, false);
    treasury.stop(principals.owner);
    treasury.close();
    treasury = open();
    assert.deepEqual(treasury.propose(principals.proposer, request), { status: 'abstain', reason: 'stopped' });
  } finally {
    treasury?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

await check('Practice policy and rival: distinct legal moves, fallback, and absent authority', () => {
  const lead = projection('L', 2, 2);
  assert.equal(practicePolicy.choose(lead), 'push');
  assert.equal(rivalPolicy.choose(lead), 'hold');
  assert.equal(practicePolicy.choose(projection('R', 6, 15)), 'hold');
  assert.equal(rivalPolicy.choose(projection('R', 7, 2)), 'push');
  for (const policy of [practicePolicy, rivalPolicy]) {
    assert.equal(policy.choose(projection('L', 4, 1, ['hold'])), 'hold');
    assert.equal(policy.choose(projection(null, 4, 1)), null);
    assert.equal(policy.choose(projection('L', 4, 1, [])), null);
  }
});

await check('Practice: reject unsupported pins and require explicit controls on both entry points', async () => {
  const [{ runPractice }, { runGamePractice }] = await Promise.all([
    installed('@bagle/practice'), installed('@bagle/practice/game'),
  ]);
  const policy = tournament.practicePolicy();
  const kit = { policy };
  const binding = { policy };
  await assert.rejects(runPractice(kit, { policyRef: rivalPolicy.reference }), /Unsupported policy reference/);
  await assert.rejects(runPractice(kit, { policyRef: policy.reference }), /Explicit practice controls required/);
  await assert.rejects(runGamePractice(kit, binding, { policyRef: rivalPolicy.reference }), /Unsupported policy reference/);
  await assert.rejects(runGamePractice(kit, binding, { policyRef: policy.reference }), { code: 'consent_required' });
});

await check('Player policy: reject the real Kit author MCP peer rather than assuming seat access', async () => {
  const { connectPlayerPolicy, explainRejection } = await installed('@bagle/player-policy-example');
  assert.match(explainRejection({ code: 'decision_expired' }), /seat lease is still valid/);
  assert.match(explainRejection({ code: 'expired' }), /Fresh consent is required/);
  assert.match(explainRejection({ code: 'not-a-refusal' }), /unrecognized refusal/);
  const kitCli = join(nodeModules, '@bagle/game-kit', manifests.get('@bagle/game-kit').bin['bagle-kit']);
  const child = spawn(process.execPath, [kitCli, 'mcp'], {
    cwd: consumer, env: { SystemRoot: process.env.SystemRoot }, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  child.once('error', error => child.stdout.destroy(error));
  try {
    await assert.rejects(connectPlayerPolicy({ fromBridge: child.stdout, toBridge: child.stdin }),
      /Player MCP must expose exactly the four seat tools/);
  } finally {
    child.kill();
    await closed;
  }
});

await check('Proof profiles: scope binding interoperates with Kit; reject wrong scope and reserved profiles', async () => {
  const [{ parsePublicProfileJson, createProfileRegistry }, { bindPluralityEvent, verifyPluralityEvent }, operator] =
    await Promise.all([installed('@bagle/proof-profiles'), installed('@bagle/proof-profiles/plurality'),
      installed('@bagle/game-kit/operator')]);
  const scope = { projectId: 'release-check', buildId: 'offline-1', eventId: 'equipment-council',
    sessionId: 'shift-1', networkId: 'local' };
  assert.deepEqual(parsePublicProfileJson(Buffer.from(JSON.stringify(scope))), scope);
  assert.throws(() => parsePublicProfileJson(Buffer.from('{"networkId":"local","networkId":"other"}')),
    /Duplicate public JSON member name/);
  const binding = bindPluralityEvent(scope);
  assert.equal(binding.context, operator.contextFor(binding.identity));
  assert.equal(binding.rules, operator.rules);
  assert.equal(binding.manifestDigest, operator.manifestDigest);
  const otherScope = { ...scope, sessionId: 'shift-2' };
  assert.notEqual(bindPluralityEvent(otherScope).context, binding.context);
  assert.throws(() => bindPluralityEvent({ ...scope, networkId: 'remote' }), /offline only/);
  // Checked against the wrong expected session before reaching the verifier. No key/proof is produced.
  await assert.rejects(verifyPluralityEvent({ format: 'bagle/verdict/v1', rules: binding.rules,
    ...binding.identity, proof: null, publicSignals: [] }, otherScope), /Wrong plurality event context/);

  const review = { ruleId: 'release-check', version: 1, reviewSha256: '1'.repeat(64), state: 'active' };
  const registry = createProfileRegistry({ reviews: [review] });
  const request = { ruleId: review.ruleId, version: review.version, scope };
  assert.throws(() => registry.bind(request), /not registered/);
  registry.retire(review.ruleId, review.version);
  assert.throws(() => registry.bind(request), /retired/);
  assert.throws(() => createProfileRegistry({ reviews: [{ ...review, ruleId: 'lap-target-3-v1' }] }), /Reserved proof profile identity/);
});

await check('Tournament: installed policy roster, invitation consent, and unregistered entry refusal', async () => {
  const { createTournament, pins, rules, verifyStandings } = tournament;
  assert.deepEqual(pins.map(({ reference }) => reference), [practicePolicy.reference, rivalPolicy.reference]);
  const contest = createTournament();
  const guest = contest.invite(pins[0].author);
  assert.throws(() => contest.invite('unknown-author'), /Unknown author/);
  await assert.rejects(guest.register(pins[1]), /Invalid policy pin/);
  await assert.rejects(guest.register(pins[0]), /Registration consent refused/);
  assert.throws(() => guest.revoke(), /No entry/);
  await assert.rejects(contest.play([]), /Stale or invalid entry/);
  assert.throws(() => verifyStandings({ tournamentId: 'release-check', rules, entries: [], legs: [] }),
    /Invalid tournament evidence/);
});

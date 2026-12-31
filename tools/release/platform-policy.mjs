import { combined } from './combined-policy.mjs';
import { kitPaths, kitRoots, kitToolPaths, liveReceipt } from './kit-policy.mjs';
import { platformNativePaths, review } from './policy.mjs';
import { packageInventory } from './platform-pack.mjs';

const tools = [...kitToolPaths, 'tools/release/combined-policy.mjs',
  'tools/release/platform-policy.mjs', 'tools/release/platform-pack.mjs'];

// Reuse reviewed source paths from the narrower profiles, not their entry,
// live evidence, or receipts. Enroll additional tracked files by exact name.
const additional = `
tools/release/PLATFORM.md evidence/synthetic.json evidence/stellar-synthetic.json
platform/achievement/README.md
platform/bindings/bindings.mjs platform/bindings/install.mjs platform/bindings/switch.mjs
platform/bindings/phaser/demo.mjs platform/bindings/phaser/index.mjs platform/bindings/phaser/package.json
platform/bindings/react/binding.test.mjs platform/bindings/react/demo.mjs platform/bindings/react/index.d.mts platform/bindings/react/index.mjs platform/bindings/react/package.json
platform/bindings/three/demo.mjs platform/bindings/three/index.mjs platform/bindings/three/package.json platform/bindings/three/three.test.mjs
platform/cf/cloudflare.config.ts platform/cf/package-lock.json platform/cf/package.json platform/cf/project.mjs platform/cf/wrangler.config.ts
platform/console/README.md
platform/deploy/README.md platform/deploy/authority.test.mjs platform/deploy/bundle.mjs platform/deploy/cli.mjs platform/deploy/deploy.test.mjs platform/deploy/index.mjs platform/deploy/participant.mjs platform/deploy/peer.mjs platform/deploy/rehearse.mjs platform/deploy/simulation.mjs platform/deploy/tls.mjs
platform/deploy/catalog.mjs platform/deploy/catalog.test.mjs
platform/deploy/managed.mjs platform/deploy/managed.test.mjs
platform/external-consent/README.md platform/fleet/README.md
platform/godot/README.md platform/godot/addons/bagle_room/room_client.gd platform/godot/addons/bagle_room/strict_json.gd
platform/godot/authority.mjs platform/godot/authority.test.mjs platform/godot/beacon/authority.gd platform/godot/beacon/native.mjs platform/godot/beacon/native.test.mjs
platform/godot/beacon/player.gd platform/godot/beacon/player.tscn platform/godot/beacon/replay-sidecar.mjs platform/godot/beacon/replay-sidecar.test.mjs
platform/godot/beacon/strict_json_test.gd platform/godot/beacon/wss.test.mjs platform/godot/export_presets.cfg platform/godot/json-lines.mjs platform/godot/loopback-wss.mjs
platform/godot/package.json platform/godot/player-gateway.mjs platform/godot/project.godot platform/godot/sidecar.mjs platform/godot/test-carriers.mjs platform/godot/wire.mjs
platform/identity/README.md platform/install-web.mjs platform/inventory/README.md platform/lobby/README.md platform/lobby/browser-check.mjs
platform/lap-rule/circuit.go platform/lap-rule/consumer.test.mjs platform/lap-rule/go.mod platform/lap-rule/go.sum platform/lap-rule/lap_rule_test.go platform/lap-rule/main.go platform/lap-rule/verify-lap.mjs
platform/metering/preflight/cpu.json platform/metering/preflight/index.mjs platform/metering/preflight/plan.json platform/metering/preflight/preflight.test.mjs platform/metering/preflight/routes.mjs platform/metering/preflight/service.mjs
platform/local-artifacts.mjs platform/metering/preflight/staging.mjs
platform/metering/preflight/worker-child.mjs platform/metering/preflight/worker-protocol.mjs platform/metering/preflight/worker-protocol.test.mjs platform/metering/preflight/worker-wire.mjs
platform/policy-example/cli.mjs platform/policy-example/package.json platform/policy-example/policy.test.mjs
platform/practice/README.md platform/practice/game.mjs platform/practice/game.test.mjs platform/practice/last-light.mjs
platform/profiles/README.md platform/profiles/consumer.test.mjs platform/profiles/index.mjs platform/profiles/package.json platform/profiles/plurality.mjs platform/profiles/scope.mjs platform/profiles/verifier.mjs platform/profiles/verify-resource.mjs
platform/releases/beacon-trial.test.mjs platform/renderers/install.mjs
platform/resource-rule/circuit.go platform/resource-rule/go.mod platform/resource-rule/go.sum platform/resource-rule/main.go platform/resource-rule/resource_rule_test.go
platform/room/beacon/README.md
platform/room/dotnet/Beacon.Conformance.csproj platform/room/dotnet/BeaconGame.cs platform/room/dotnet/NativeBeacon.cs platform/room/dotnet/NuGet.Config platform/room/dotnet/Program.cs platform/room/dotnet/packages.lock.json platform/room/dotnet/replay.mjs
platform/room/entities-consumer.mts platform/room/entities.d.mts platform/room/entities.mjs platform/room/entities.test.mjs
platform/room/input-browser-host.mjs platform/room/input-browser.html platform/room/input-browser.mjs platform/room/input-browser.test.mjs
platform/room/input-consumer.mts platform/room/input.d.mts platform/room/input.mjs platform/room/input.test.mjs
platform/room/motion-consumer.mts platform/room/motion.d.mts platform/room/motion.mjs platform/room/motion.test.mjs
platform/rooms/README.md platform/rooms/address.mjs platform/rooms/beacon-worker.mjs platform/rooms/build.mjs platform/rooms/client-entry.mjs platform/rooms/client.d.mts platform/rooms/client.mjs
platform/rooms/conformance.mjs platform/rooms/durable-room.mjs platform/rooms/local-control.mjs platform/rooms/package-lock.json platform/rooms/package.json platform/rooms/physical.mjs
platform/rooms/recoverable-game.mjs platform/rooms/recoverable-game.test.mjs
platform/rooms/report.mjs platform/rooms/sqlite.mjs platform/rooms/transport.test.mjs platform/rooms/worker.d.mts platform/rooms/worker.mjs platform/rooms/wrangler.jsonc
platform/spending/preflight/bindings.mjs platform/spending/preflight/cli.mjs platform/spending/preflight/index.mjs platform/spending/preflight/package.json platform/spending/preflight/preflight.test.mjs platform/spending/preflight/spec.mjs
platform/sponsor/README.md
platform/tenants/README.md platform/tenants/index.mjs platform/tenants/tenants.test.mjs
platform/treasury/award/preflight.test.mjs platform/treasury/cctp/preflight.test.mjs platform/treasury/its/its.test.mjs platform/treasury/oft/preflight.test.mjs
platform/wallet/browser.mjs platform/wallet/capture.mjs platform/wallet/check-artifacts.mjs platform/wallet/client.mjs platform/wallet/index.html platform/wallet/snapshot-events.mjs platform/wallet/wallet.test.mjs
platform/web.test.mjs platform/web/check.mjs platform/web/game.mjs platform/web/host.mjs platform/web/index.html platform/web/package.json platform/web/play.mjs
`.trim().split(/\s+/u);

// Tracked internal notes and research are not developer/package documentation.
const excluded = new Set(`
platform/contributors/README.md platform/fleet/audit/README.md platform/market/README.md platform/metering/README.md
platform/releases/README.md platform/renderers/README.md platform/routes/README.md platform/spending/README.md
platform/spending/preflight/README.md platform/tournament/README.md platform/treasury/README.md platform/wallet/README.md
platform/wallet/check-artifacts.test.mjs
`.trim().split(/\s+/u));

const http = 'http:' + '//', https = 'https:' + '//', wss = 'wss:' + '//';
const registry = https + 'registry.npmjs.org/';
const funding = [
  'github.com/sindresorhus/is?sponsor=1', 'github.com/sponsors/antfu', 'github.com/sponsors/colinhacks',
  'github.com/chalk/supports-color?sponsor=1', 'opencollective.com/express', 'opencollective.com/libvips',
].map(domain => https + domain);
const controlOrigins = suffix => ['console', 'identity', 'signer', 'operator'].map(name => https + name + '.' + suffix);
const approvedUrls = new Map([
  ['docs/room-v2.md', [http + '127.0.0.1:PORT']],
  ['platform/bindings/install.mjs', [registry]],
  ['platform/cf/package-lock.json', funding],
  ['platform/deploy/bundle.mjs', [...controlOrigins('platform.test'), https + 'live.${suffix', https + 'preview.${suffix']],
  ['platform/deploy/peer.mjs', [wss + '127.0.0.1:${port']],
  ['platform/godot/authority.test.mjs', [wss + 'authority.invalid/game']],
  ['platform/godot/beacon/native.test.mjs', [wss + 'authority.invalid/takeover']],
  ['platform/godot/beacon/replay-sidecar.mjs', [wss + 'authority.invalid/game', wss + 'player.invalid/room']],
  ['platform/godot/beacon/replay-sidecar.test.mjs', [wss + 'player.invalid/room']],
  ['platform/godot/loopback-wss.mjs', [wss + '${host']],
  ['platform/releases/beacon-trial.test.mjs', controlOrigins('bagle.test')],
  ['platform/renderers/install.mjs', [registry]],
  ['platform/room/beacon/README.md', [http + '127.0.0.1:…/']],
  ['platform/room/input-browser-host.mjs', [http + '${address']],
  ['platform/rooms/conformance.mjs', [http + '127.0.0.1:PORT']],
  ['platform/rooms/package-lock.json', [...funding, ...['github.com/sponsors/ai', 'github.com/chalk/chalk?sponsor=1',
    'github.com/motdotla/dotenv?sponsor=1'].map(domain => https + domain)]],
  ['platform/rooms/transport.test.mjs', [https + 'play.example.evil', http + '0.0.0.0:8000/',
    http + '127.0.0.1:8000/parties/room/${roomName(a', https + 'rooms.example/parties/room/${roomName(a']],
  ['platform/sponsor/README.md', [https + 'docs.otari.ai/reference/api-reference/usage', https + 'docs.otari.ai/guides/organize/billing']],
  ['platform/web.test.mjs', [http + '127.0.0.1:${preview.address(']],
]);

const packRoots = new Set([
  'kit', 'platform/bindings/phaser', 'platform/bindings/react', 'platform/bindings/three', 'platform/godot',
  'platform/lobby', 'platform/policy-example', 'platform/practice', 'platform/practice/policy', 'platform/profiles',
  'platform/room', 'platform/tournament', 'platform/tournament/rival', 'platform/treasury',
]);
const required = new Set([...kitPaths, ...tools, ...platformNativePaths, ...additional,
  ...[...combined.required].filter(path => /^(?:platform|contracts|docs|tools\/stellar)\//u.test(path))]);
required.delete(liveReceipt);

export const platform = {
  name: 'platform', tools, required,
  pathspecs: ['platform', ...kitRoots, ...[...required].filter(path =>
    !path.startsWith('platform/') && !kitRoots.some(root => path.startsWith(`${root}/`)))],
  select(path) {
    if (path === liveReceipt) throw new Error(`${path}: live receipts are not admitted to the platform profile`);
    if (excluded.has(path) || path.startsWith('platform/wallet/comparison/')) return false;
    if (!required.has(path)) throw new Error(`Unclassified committed path: ${JSON.stringify(path)}`);
    return true;
  },
  inspect(path, bytes, digest) {
    // The URL scanner ends at ')' inside roomName(a). Pin the complete fixture,
    // not just the recognized prefix of its two URL templates.
    if (path === 'platform/rooms/transport.test.mjs' &&
        digest !== 'ba1d71ddf318bb3645c7f2b2faac891bb9469fb4aa1910cecd8355f8e3471ea4') {
      throw new Error(`${path}: changed reviewed transport fixture`);
    }
    if (path.startsWith('examples/crew/')) review(path, bytes, digest, false);
    else if (approvedUrls.has(path)) review(path, bytes, digest, true, approvedUrls.get(path));
    else combined.inspect(path, bytes, digest);
  },
  checkSource(selected) {
    return packageInventory(selected, packRoots);
  },
};

import { combined } from './combined-policy.mjs';
import { kitPaths, kitRoots, kitToolPaths, liveReceipt } from './kit-policy.mjs';
import { platformNativePaths, review } from './policy.mjs';
import { packageInventory } from './platform-pack.mjs';

const tools = [...kitToolPaths, 'tools/release/combined-policy.mjs',
  'tools/release/platform-policy.mjs', 'tools/release/platform-pack.mjs',
  'tools/release/optional-consumer.mjs', 'tools/release/clean-rollback.mjs', 'tools/release/install-consumer.mjs'];

// Reuse reviewed source paths from the narrower profiles, not their entry,
// live evidence, or receipts. Enroll additional tracked files by exact name.
const additional = `
tools/release/PLATFORM.md evidence/synthetic.json evidence/stellar-synthetic.json
platform/achievement/README.md
platform/achievement/portable/contract.mjs platform/achievement/portable/source.mjs platform/achievement/portable/destination.mjs
platform/achievement/portable/portable.test.mjs platform/achievement/portable/race-worker.mjs
platform/cf/cloudflare.config.ts platform/cf/package-lock.json platform/cf/package.json platform/cf/project.mjs platform/cf/wrangler.config.ts
platform/console/README.md
platform/deploy/README.md platform/deploy/authority.test.mjs platform/deploy/bundle.mjs platform/deploy/cli.mjs platform/deploy/deploy.test.mjs platform/deploy/index.mjs platform/deploy/participant.mjs platform/deploy/peer.mjs platform/deploy/rehearse.mjs platform/deploy/simulation.mjs platform/deploy/tls.mjs
platform/deploy/catalog.mjs platform/deploy/catalog.test.mjs
platform/deploy/managed.mjs platform/deploy/managed.test.mjs
platform/external-consent/README.md platform/fleet/README.md
platform/external-consent/evm/index.mjs platform/external-consent/evm/consent.test.mjs
platform/external-consent/evm/contract/Cargo.lock platform/external-consent/evm/contract/Cargo.toml
platform/external-consent/evm/contract/rust-toolchain.toml platform/external-consent/evm/contract/src/lib.rs platform/external-consent/evm/contract/src/test.rs
platform/routes/rpc-audit.mjs platform/routes/rpc-audit.test.mjs platform/routes/rpc-fixture.mjs
platform/fleet/audit/testnet.mjs platform/fleet/audit/testnet.test.mjs
platform/spending/preflight/prepare-testnet.mjs platform/spending/preflight/check-local.mjs platform/spending/preflight/testnet_constructor.rs
platform/spending/preflight/testnet.mjs platform/spending/preflight/testnet.test.mjs
platform/godot/README.md platform/godot/addons/bagle_room/room_client.gd platform/godot/addons/bagle_room/strict_json.gd
platform/godot/authority.mjs platform/godot/authority.test.mjs platform/godot/beacon/authority.gd platform/godot/beacon/native.mjs platform/godot/beacon/native.test.mjs
platform/godot/beacon/paired-evidence.mjs platform/godot/beacon/replay-evidence.mjs
platform/godot/browser-player.mjs platform/godot/beacon/browser-transport.test.mjs platform/godot/beacon/paired-room.mjs
platform/godot/beacon/browser.html platform/godot/beacon/browser.mjs platform/godot/beacon/peer.css platform/godot/beacon/peer.mjs
platform/godot/beacon/participant.mjs
platform/godot/motion/room.mjs platform/godot/motion/rehearsal.mjs platform/godot/motion/participant.gd platform/godot/motion/participant.tscn
platform/godot/motion/index.html platform/godot/motion/boot.js
platform/godot/beacon/export-assets.mjs platform/godot/beacon/paired-controller.mjs platform/godot/beacon/paired-controller.test.mjs
platform/godot/beacon/windows/BeaconPanel.csproj platform/godot/beacon/windows/BeaconPanel.cs
platform/godot/beacon/windows/checks/PanelChecks.csproj platform/godot/beacon/windows/checks/Program.cs
platform/godot/beacon/player.gd platform/godot/beacon/player.tscn platform/godot/beacon/replay-sidecar.mjs platform/godot/beacon/replay-sidecar.test.mjs
platform/godot/beacon/strict_json_test.gd platform/godot/beacon/wss.test.mjs platform/godot/export_presets.cfg platform/godot/json-lines.mjs platform/godot/loopback-wss.mjs
platform/godot/package.json platform/godot/player-gateway.mjs platform/godot/project.godot platform/godot/sidecar.mjs platform/godot/test-carriers.mjs platform/godot/wire.mjs
platform/identity/README.md platform/inventory/README.md platform/lobby/README.md platform/lobby/browser-check.mjs
platform/lap-rule/circuit.go platform/lap-rule/consumer.test.mjs platform/lap-rule/go.mod platform/lap-rule/go.sum platform/lap-rule/lap_rule_test.go platform/lap-rule/main.go platform/lap-rule/verify-lap.mjs
platform/metering/preflight/cpu.json platform/metering/preflight/index.mjs platform/metering/preflight/plan.json platform/metering/preflight/preflight.test.mjs platform/metering/preflight/routes.mjs platform/metering/preflight/service.mjs
platform/local-artifacts.mjs platform/metering/preflight/staging.mjs platform/metering/preflight/compiled.mjs
platform/metering/preflight/model.mjs platform/metering/preflight/model.test.mjs
platform/metering/preflight/trial.mjs platform/metering/preflight/trial.test.mjs
platform/metering/preflight/native-trial.mjs platform/metering/preflight/trial-journal.mjs platform/metering/preflight/native-trial.test.mjs
platform/metering/preflight/funding.mjs platform/metering/preflight/funding.test.mjs
platform/metering/preflight/payer.mjs platform/metering/preflight/payer-fixture.mjs platform/metering/preflight/payer.test.mjs
platform/metering/preflight/route-cut.mjs platform/metering/preflight/replay.mjs platform/metering/preflight/replay.test.mjs
platform/metering/native/CMakeLists.txt platform/metering/native/README.md platform/metering/native/gate.h platform/metering/native/gate_test.cpp
platform/metering/native/wire.cpp platform/metering/native/wire.h platform/metering/native/worker.cpp
platform/metering/preflight/worker-child.mjs platform/metering/preflight/worker-protocol.mjs platform/metering/preflight/worker-protocol.test.mjs platform/metering/preflight/worker-wire.mjs
platform/policy-example/cli.mjs platform/policy-example/package.json platform/policy-example/policy.test.mjs
platform/practice/README.md
platform/profiles/README.md platform/profiles/consumer.test.mjs platform/profiles/index.mjs platform/profiles/package.json platform/profiles/plurality.mjs platform/profiles/scope.mjs platform/profiles/verifier.mjs platform/profiles/verify-resource.mjs
platform/releases/beacon-trial.test.mjs platform/renderers/install.mjs
platform/resource-rule/circuit.go platform/resource-rule/go.mod platform/resource-rule/go.sum platform/resource-rule/main.go platform/resource-rule/resource_rule_test.go
platform/room/beacon/README.md
platform/room/dotnet/Beacon.Conformance.csproj platform/room/dotnet/BeaconGame.cs platform/room/dotnet/NativeBeacon.cs platform/room/dotnet/NuGet.Config platform/room/dotnet/Program.cs platform/room/dotnet/packages.lock.json platform/room/dotnet/replay.mjs
platform/room/input-browser-host.mjs platform/room/input-browser.html platform/room/input-browser.mjs platform/room/input-browser.test.mjs
platform/rooms/README.md platform/rooms/address.mjs platform/rooms/beacon-worker.mjs platform/rooms/build.mjs platform/rooms/client-entry.mjs platform/rooms/client.d.mts platform/rooms/client.mjs
platform/rooms/conformance.mjs platform/rooms/durable-room.mjs platform/rooms/local-control.mjs platform/rooms/package-lock.json platform/rooms/package.json platform/rooms/physical.mjs
platform/rooms/recoverable-game.mjs platform/rooms/recoverable-game.test.mjs
platform/rooms/conditional-object.mjs
platform/rooms/report.mjs platform/rooms/sqlite.mjs platform/rooms/transport.test.mjs platform/rooms/worker.d.mts platform/rooms/worker.mjs platform/rooms/wrangler.jsonc
platform/spending/preflight/bindings.mjs platform/spending/preflight/cli.mjs platform/spending/preflight/index.mjs platform/spending/preflight/package.json platform/spending/preflight/preflight.test.mjs platform/spending/preflight/spec.mjs
platform/sponsor/README.md
platform/tenants/README.md platform/tenants/index.mjs platform/tenants/tenants.test.mjs
platform/treasury/award/preflight.test.mjs platform/treasury/cctp/preflight.test.mjs platform/treasury/its/its.test.mjs platform/treasury/oft/preflight.test.mjs
platform/treasury/its/preflight.mjs platform/treasury/its/preflight.test.mjs
platform/treasury/oft/evidence.mjs platform/treasury/oft/evidence.test.mjs
platform/treasury/transfer-review.mjs platform/treasury/transfer-review.test.mjs
platform/wallet/browser.mjs platform/wallet/capture.mjs platform/wallet/check-artifacts.mjs platform/wallet/client.mjs platform/wallet/index.html platform/wallet/snapshot-events.mjs platform/wallet/wallet.test.mjs
platform/wallet/operator.mjs platform/wallet/operator.test.mjs
platform/wallet/audit.mjs platform/wallet/audit.test.mjs platform/wallet/public-events.mjs
platform/wallet/lab/identity.mjs platform/wallet/lab/profile.mjs platform/wallet/lab/prove.mjs platform/wallet/lab/lifecycle.rs
platform/wallet/lab/shell.mjs platform/wallet/lab/document.mjs platform/wallet/lab/style.css platform/wallet/lab/site.mjs
platform/wallet/lab/exercise.mjs platform/wallet/lab/pipe.mjs platform/wallet/lab/exercise.test.mjs
platform/unity/Protocol.Tests/Program.cs platform/unity/Protocol.Tests/Protocol.Tests.csproj
platform/unity/com.bagle.room/README.md platform/unity/com.bagle.room/README.md.meta platform/unity/com.bagle.room/package.json platform/unity/com.bagle.room/package.json.meta
platform/unity/com.bagle.room/Runtime.meta platform/unity/com.bagle.room/Runtime/Bagle.Room.asmdef platform/unity/com.bagle.room/Runtime/Bagle.Room.asmdef.meta
platform/unity/com.bagle.room/Runtime/HttpsRoomCarrier.cs platform/unity/com.bagle.room/Runtime/HttpsRoomCarrier.cs.meta
platform/unity/com.bagle.room/Runtime/RoomParticipant.cs platform/unity/com.bagle.room/Runtime/RoomParticipant.cs.meta
platform/unity/com.bagle.room/Runtime/Protocol.meta platform/unity/com.bagle.room/Runtime/Protocol/RoomBinding.cs platform/unity/com.bagle.room/Runtime/Protocol/RoomBinding.cs.meta
platform/unity/com.bagle.room/Runtime/Protocol/RoomSession.cs platform/unity/com.bagle.room/Runtime/Protocol/RoomSession.cs.meta
platform/unity/com.bagle.room/Runtime/Protocol/RoomWire.cs platform/unity/com.bagle.room/Runtime/Protocol/RoomWire.cs.meta
platform/unity/com.bagle.room/Samples~/Beacon/Beacon.unity platform/unity/com.bagle.room/Samples~/Beacon/Beacon.unity.meta
platform/unity/com.bagle.room/Samples~/Beacon/BeaconPayload.cs platform/unity/com.bagle.room/Samples~/Beacon/BeaconPayload.cs.meta
platform/unity/com.bagle.room/Samples~/Beacon/BeaconPlayer.cs platform/unity/com.bagle.room/Samples~/Beacon/BeaconPlayer.cs.meta
platform/unreal/README.md platform/unreal/tests/RoomGateTest.cpp platform/unreal/BagleRoom/BagleRoom.uplugin
platform/unreal/BagleRoom/Source/BagleRoom/BagleRoom.Build.cs platform/unreal/BagleRoom/Source/BagleRoom/Public/BagleRoomClient.h
platform/unreal/BagleRoom/Source/BagleRoom/Private/BagleRoomClient.cpp platform/unreal/BagleRoom/Source/BagleRoom/Private/BagleRoomModule.cpp
platform/unreal/BagleRoom/Source/BagleRoom/Private/RoomGate.h platform/unreal/BagleRoom/Source/BagleRoom/Private/RoomJson.h
platform/unreal/BagleRoom/Source/BagleRoom/Private/RoomSocket.cpp platform/unreal/BagleRoom/Source/BagleRoom/Private/RoomSocket.h
platform/unreal/BeaconSample/BeaconSample.uproject platform/unreal/BeaconSample/Config/DefaultEngine.ini
platform/unreal/BeaconSample/Source/BeaconSample.Target.cs platform/unreal/BeaconSample/Source/BeaconSampleEditor.Target.cs
platform/unreal/BeaconSample/Source/BeaconSample/BeaconSample.Build.cs platform/unreal/BeaconSample/Source/BeaconSample/BeaconSampleGameMode.cpp
platform/unreal/BeaconSample/Source/BeaconSample/BeaconSampleGameMode.h platform/unreal/BeaconSample/Source/BeaconSample/BeaconSampleHUD.cpp platform/unreal/BeaconSample/Source/BeaconSample/BeaconSampleHUD.h
platform/web.test.mjs
platform/releases/README.md platform/renderers/README.md platform/tournament/README.md platform/treasury/README.md
`.trim().split(/\s+/u);

// Game-specific private overlays and internal research are never kit distribution inputs.
const excluded = new Set(`
platform/testnet/operator.mjs platform/testnet/operator.test.mjs platform/testnet/authorization.mjs
platform/testnet/identities.ps1 platform/testnet/signer.mjs platform/testnet/signer.test.mjs
platform/testnet/stellar.mjs platform/testnet/stellar.test.mjs platform/testnet/journal.mjs platform/testnet/journal.test.mjs
platform/testnet/audit.mjs platform/testnet/audit.test.mjs platform/testnet/sponsor-routes.mjs platform/testnet/sponsor-routes.test.mjs
platform/testnet/hybrid-approval.mjs platform/testnet/hybrid-approval.test.mjs platform/testnet/shared-fleet.mjs platform/testnet/shared-fleet.test.mjs
platform/testnet/confidential-wallet.mjs platform/testnet/confidential-wallet.test.mjs platform/testnet/metered-play.mjs platform/testnet/metered-play.test.mjs
platform/testnet/sponsor-treasury.mjs platform/testnet/sponsor-treasury.test.mjs
platform/testnet/treasury/cctp.mjs platform/testnet/treasury/oft.mjs platform/testnet/treasury/its.mjs
platform/testnet/treasury/cctp.test.mjs platform/testnet/treasury/oft.test.mjs platform/testnet/treasury/its.test.mjs
platform/testnet/guarded-markets.mjs platform/testnet/guarded-markets.test.mjs platform/testnet/prepare-market.mjs platform/testnet/prepare-market.test.mjs
platform/contributors/README.md platform/fleet/audit/README.md platform/market/README.md platform/metering/README.md
platform/kart/README.md platform/kart/LICENSE.upstream platform/kart/kart-controls.patch platform/kart/native-input.gd
platform/kart/authority.gd platform/kart/engine.mjs platform/kart/engine.test.mjs
platform/kart/handoff.test.mjs platform/kart/room-input.mjs platform/kart/room-input.test.mjs platform/kart/verify-source.py
platform/ports/README.md platform/ports/lease.mjs platform/ports/lease.test.mjs platform/ports/overlay.mjs platform/ports/overlay.test.mjs
platform/rooms/conditional-process.test.mjs platform/rooms/conditional-process-fixture.mjs platform/rooms/conditional-process.md
platform/rooms/conditional-build.mjs platform/rooms/conditional-worker.mjs platform/rooms/conditional.capnp
platform/rooms/conditional-rehearsal.mjs platform/rooms/conditional-worker-trial.mjs
platform/rooms/conditional-object.test.mjs platform/rooms/conditional-store-fixture.mjs
platform/routes/README.md platform/spending/README.md
platform/spending/preflight/README.md platform/wallet/README.md
platform/wallet/check-artifacts.test.mjs
`.trim().split(/\s+/u));

for (const port of ['kart-party', 'ionfall', 'detention', 'presort', 'cargo-crane', 'under-street',
  'fluffdown', 'strada', 'road-zipper', 'grip-school', 'bay-pilot']) {
  for (const file of ['README.md', 'overlay.json', 'adapter.mjs', 'adapter.test.mjs']) {
    excluded.add(`platform/ports/${port}/${file}`);
  }
}

const http = 'http:' + '//', https = 'https:' + '//', wss = 'wss:' + '//';
const registry = https + 'registry.npmjs.org/';
const funding = [
  'github.com/sindresorhus/is?sponsor=1', 'github.com/sponsors/antfu', 'github.com/sponsors/colinhacks',
  'github.com/chalk/supports-color?sponsor=1', 'opencollective.com/express', 'opencollective.com/libvips',
].map(domain => https + domain);
const controlOrigins = suffix => ['console', 'identity', 'signer', 'operator'].map(name => https + name + '.' + suffix);
const approvedUrls = new Map([
  ['platform/cf/package-lock.json', funding],
  ['platform/deploy/bundle.mjs', [...controlOrigins('platform.test'), https + 'live.${suffix', https + 'preview.${suffix']],
  ['platform/deploy/peer.mjs', [wss + '127.0.0.1:${port']],
  ['platform/godot/authority.test.mjs', [wss + 'authority.invalid/game']],
  ['platform/godot/beacon/native.test.mjs', [wss + 'authority.invalid/takeover']],
  ['platform/godot/beacon/replay-sidecar.mjs', [wss + 'authority.invalid/game', wss + 'player.invalid/room']],
  ['platform/godot/beacon/replay-sidecar.test.mjs', [wss + 'player.invalid/room']],
  ['platform/godot/loopback-wss.mjs', [wss + '${host', https + '${host']],
  ['platform/godot/browser-player.mjs', [https + '${host', wss + '${host']],
  ['platform/godot/beacon/windows/BeaconPanel.cs', [wss + '127.0.0.1:{port']],
  ['platform/godot/beacon/browser.mjs', [wss + '${location.host']],
  ['platform/godot/motion/boot.js', [wss + '${location.host']],
  ['platform/godot/beacon/browser-transport.test.mjs', [https + '${host', wss + '${host',
    wss + 'user:synthetic@${host', https + 'test@${host']],
  ['platform/releases/README.md', [...controlOrigins('studio.test'), https + 'developers.cloudflare.com/dynamic-workers/usage/limits/']],
  ['platform/treasury/README.md', [https + 'developers.circle.com/api-reference/cctp/all/get-burn-usdc-fees',
    https + 'developers.stellar.org/docs/data/apis/horizon/api-reference/resources/accounts/object']],
  ['platform/releases/beacon-trial.test.mjs', controlOrigins('bagle.test')],
  ['platform/renderers/install.mjs', [registry]],
  ['tools/release/install-consumer.mjs', [registry]],
  ['platform/room/beacon/README.md', [http + '127.0.0.1:…/']],
  ['platform/room/input-browser-host.mjs', [http + '${address']],
  ['platform/rooms/conformance.mjs', [http + '127.0.0.1:PORT']],
  ['platform/rooms/package-lock.json', [...funding, ...['github.com/sponsors/ai', 'github.com/chalk/chalk?sponsor=1',
    'github.com/motdotla/dotenv?sponsor=1'].map(domain => https + domain)]],
  ['platform/rooms/transport.test.mjs', [https + 'play.example.evil', http + '0.0.0.0:8000/',
    http + '127.0.0.1:8000/parties/room/${roomName(a', https + 'rooms.example/parties/room/${roomName(a']],
  ['platform/sponsor/README.md', [https + 'docs.otari.ai/reference/api-reference/usage', https + 'docs.otari.ai/guides/organize/billing']],
  ['platform/treasury/its/preflight.test.mjs', [https + 'stellar.example/rpc', https + 'sepolia.example/rpc']],
  ['platform/treasury/oft/evidence.mjs', ['stellar-testnet', 'sepolia'].map(chain =>
    https + 'docs.layerzero.network/v2/deployments/chains/' + chain)],
  ['platform/wallet/lab/site.mjs', [http + '127.0.0.1:${server.address(']],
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
    // The same scanner boundary occurs inside server.address() in the lab.
    if (path === 'platform/wallet/lab/site.mjs' &&
        digest !== '5b7a9cbd91cd2ac0f20f897a317a0d0b1cfca3c6b773b8035282535a1eb4ec5d') {
      throw new Error(`${path}: changed reviewed wallet site`);
    }
    if (path.startsWith('examples/crew/')) review(path, bytes, digest, false);
    else if (approvedUrls.has(path)) review(path, bytes, digest, true, approvedUrls.get(path));
    else combined.inspect(path, bytes, digest);
  },
  checkSource(selected) {
    return packageInventory(selected, packRoots);
  },
};

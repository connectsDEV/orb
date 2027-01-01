import { kitPaths, kitRoots, kitToolPaths, liveReceipt } from './kit-policy.mjs';
import { review, sha256 } from './policy.mjs';

// This is a private, local profile. Live receipts and unrelated projects are
// never selected. Keep names explicit: a new file is not reviewed by proximity.
const tools = [...kitToolPaths, 'tools/release/combined-policy.mjs'];
const entry = `
entry/README.md entry/app.mjs entry/author.mjs entry/build.mjs entry/check.mjs entry/index.html entry/link.mjs entry/play.mjs entry/policy.mjs
entry/release.mjs entry/services.mjs entry/start.mjs entry/style.css entry/treasury.mjs entry/wallet.mjs
`.trim().split(/\s+/);
const source = `
.gitattributes
docs/adr/0001-public-harness-interface.md docs/beacon-v2.json docs/room-v2.md
evidence/stellar-synthetic.json evidence/synthetic.json
tools/release/combined.test.mjs tools/release/export-fixture.mjs
contracts/fleet/Cargo.lock contracts/fleet/Cargo.toml contracts/fleet/rust-toolchain.toml contracts/fleet/src/badge.rs contracts/fleet/src/factory.rs contracts/fleet/src/lib.rs
contracts/market/Cargo.lock contracts/market/Cargo.toml contracts/market/rust-toolchain.toml contracts/market/fixtures/offline.rs contracts/market/src/clearing.rs contracts/market/src/delivery.rs contracts/market/src/lib.rs contracts/market/src/project.rs contracts/market/src/types.rs contracts/market/tests/acceptance.rs contracts/market/tests/qualified_bridge.rs
contracts/metering-host/Cargo.lock contracts/metering-host/Cargo.toml contracts/metering-host/README.md contracts/metering-host/rust-toolchain.toml contracts/metering-host/src/main.rs contracts/metering-host/tests/protocol.rs
contracts/policy/Cargo.lock contracts/policy/Cargo.toml contracts/policy/rust-toolchain.toml contracts/policy/src/fips204-sigver.json contracts/policy/src/hybrid.rs contracts/policy/src/lib.rs contracts/policy/src/test.rs contracts/policy/src/test_hybrid.rs
contracts/receiver/Cargo.lock contracts/receiver/Cargo.toml contracts/receiver/rust-toolchain.toml contracts/receiver/src/lib.rs contracts/receiver/src/test.rs
platform/achievement/achievement.test.mjs platform/achievement/index.mjs platform/achievement/package.json platform/achievement/race-worker.mjs
platform/bindings/bindings.mjs platform/bindings/install.mjs platform/bindings/switch.mjs
platform/bindings/phaser/demo.mjs platform/bindings/phaser/index.mjs platform/bindings/phaser/package.json
platform/bindings/react/binding.test.mjs platform/bindings/react/demo.mjs platform/bindings/react/index.d.mts platform/bindings/react/index.mjs platform/bindings/react/package.json
platform/bindings/three/demo.mjs platform/bindings/three/index.mjs platform/bindings/three/package.json platform/bindings/three/three.test.mjs
platform/install-web.mjs platform/web/check.mjs platform/web/game.mjs platform/web/host.mjs platform/web/index.html platform/web/package.json platform/web/play.mjs
platform/practice/game.mjs platform/practice/game.test.mjs platform/practice/last-light.mjs
platform/room/entities-consumer.mts platform/room/entities.d.mts platform/room/entities.mjs platform/room/entities.test.mjs
platform/room/input-consumer.mts platform/room/input.d.mts platform/room/input.mjs platform/room/input.test.mjs
platform/room/motion-consumer.mts platform/room/motion.d.mts platform/room/motion.mjs platform/room/motion.test.mjs
platform/checkout/checkout.test.mjs platform/checkout/fixture.mjs platform/checkout/history.test.mjs platform/checkout/proof.test.mjs
platform/console/accounts.mjs platform/console/console.test.mjs platform/console/desk.css platform/console/desk.mjs platform/console/incident.mjs platform/console/index.html platform/console/match.mjs platform/console/project.mjs platform/console/purchases.mjs platform/console/purchases.test.mjs platform/console/server.mjs
platform/contributors/contributors.test.mjs platform/contributors/index.mjs platform/contributors/package.json platform/contributors/reserve-worker.mjs
platform/external-consent/binding.mjs platform/external-consent/external-consent.test.mjs platform/external-consent/index.mjs platform/external-consent/package.json platform/external-consent/registry.mjs platform/external-consent/reservation-worker.mjs
platform/fleet/audit/capture.rs platform/fleet/audit/control.rs platform/fleet/audit/verify.mjs platform/fleet/audit/verify.test.mjs platform/fleet/controls.rs platform/fleet/dispatch.mjs platform/fleet/dispatch.test.mjs platform/fleet/fleet.rs platform/fleet/room.test.mjs
platform/identity/identity.test.mjs platform/identity/index.mjs platform/identity/restore.mjs platform/identity/restore.test.mjs platform/identity/store.mjs
platform/inventory/fulfill-worker.mjs platform/inventory/index.mjs platform/inventory/purchased.test.mjs
platform/lobby/consumer.mjs platform/lobby/demo.mjs platform/lobby/lobby.test.mjs platform/lobby/local.mjs platform/lobby/package.json platform/lobby/server.mjs platform/lobby/ui/beacon.mjs platform/lobby/ui/client.mjs platform/lobby/ui/index.html platform/lobby/ui/style.css
platform/market/index.mjs platform/market/market.test.mjs platform/market/package.json platform/market/qualified-run.mjs platform/market/qualified.mjs platform/market/qualified.test.mjs platform/market/verify.mjs
platform/metering/core.mjs platform/metering/index.mjs platform/metering/metering-fixture.mjs platform/metering/metering.test.mjs platform/metering/package.json platform/metering/pricing.mjs platform/metering/registry.mjs platform/metering/reserve-worker.mjs platform/metering/sdk/channel.mjs platform/metering/sdk/channel.test.mjs platform/metering/sdk/local-rpc.mjs platform/metering/sdk/package-lock.json platform/metering/sdk/package.json platform/metering/sdk/service.mjs
platform/offline-dispatch.mjs
platform/player-demo/demo.mjs platform/player-demo/player.test.mjs platform/player-demo/policy.mjs
platform/policy-example/index.mjs platform/policy-example/stdio.mjs
platform/practice/consumer.mjs platform/practice/controls.mjs platform/practice/index.mjs platform/practice/local.mjs platform/practice/match.mjs platform/practice/package.json platform/practice/player.mjs platform/practice/policy/index.mjs platform/practice/policy/package.json platform/practice/practice.test.mjs platform/practice/sponsored.mjs platform/practice/synthetic.mjs
platform/releases/beacon-binding.mjs platform/releases/beacon-denied.mjs platform/releases/beacon-dispatch.mjs platform/releases/beacon-entry.mjs platform/releases/beacon-pins.mjs platform/releases/beacon-preview.html platform/releases/beacon-v1.mjs platform/releases/beacon-v2.mjs platform/releases/beacon.capnp.in platform/releases/closure.mjs platform/releases/index.mjs platform/releases/package-lock.json platform/releases/package.json platform/releases/releases.test.mjs platform/releases/trusted-beacon.html platform/releases/trusted-preview.mjs platform/releases/trusted-preview.test.mjs
platform/renderers/board.mjs platform/renderers/host.mjs platform/renderers/index.html platform/renderers/live.mjs platform/renderers/package-lock.json platform/renderers/package.json platform/renderers/phaser.html platform/renderers/phaser.mjs platform/renderers/plain.mjs platform/renderers/react.mjs platform/renderers/receipt.test.mjs platform/renderers/scene.mjs platform/renderers/state.mts platform/renderers/style.css platform/renderers/three.mjs platform/renderers/transcript.html platform/renderers/transcript.mjs
platform/room/beacon/browser-host.mjs platform/room/beacon/browser.html platform/room/beacon/browser.mjs platform/room/beacon/clean-consumer.mts platform/room/beacon/clean.test.mjs platform/room/beacon/compare.mjs platform/room/beacon/definition.mjs platform/room/beacon/game-journal.mjs platform/room/beacon/game-store.mjs platform/room/beacon/game.mjs platform/room/beacon/index.mjs platform/room/beacon/local.mjs platform/room/beacon/recovery.test.mjs platform/room/beacon/replay.mjs platform/room/beacon/replay.test.mjs
platform/room/client.d.mts platform/room/client.mjs platform/room/definition.mjs platform/room/journal.mjs platform/room/node.d.mts platform/room/node.mjs platform/room/package.json platform/room/protocol.mjs platform/room/room.mjs platform/room/room.test.mjs platform/room/snapshot.mjs platform/room/store.mjs
platform/routes/audit.mjs platform/routes/audit.test.mjs platform/routes/dispatch.mjs platform/routes/dispatch.test.mjs platform/routes/index.mjs platform/routes/package.json platform/routes/routes.test.mjs
platform/season/index.mjs platform/season/schema.mjs platform/season/season.test.mjs
platform/service-evidence/exercise.mjs platform/service-evidence/index.mjs platform/service-evidence/projection.mjs platform/service-evidence/reconcile.mjs platform/service-evidence/service.test.mjs
platform/spending/binding.mjs platform/spending/consent-browser.mjs platform/spending/consent-fixture.mjs platform/spending/consent.html platform/spending/contract-fixture.mjs platform/spending/fixture.mjs platform/spending/hybrid-contract-fixture.mjs platform/spending/hybrid.mjs platform/spending/hybrid.test.mjs platform/spending/index.mjs platform/spending/package.json platform/spending/passkey.mjs platform/spending/registry.mjs platform/spending/spending.test.mjs
platform/sponsor/accounting.mjs platform/sponsor/free.test.mjs platform/sponsor/handoff.mjs platform/sponsor/index.mjs platform/sponsor/managed.mjs platform/sponsor/package.json platform/sponsor/reconcile.mjs platform/sponsor/room-fixture.mjs platform/sponsor/sponsor.test.mjs
platform/tournament/consumer.mjs platform/tournament/index.mjs platform/tournament/package.json platform/tournament/play.mjs platform/tournament/rival/index.mjs platform/tournament/rival/package.json platform/tournament/rival/policy.test.mjs platform/tournament/rules.mjs platform/tournament/tournament.test.mjs platform/tournament/verify.mjs
platform/treasury/award/preflight.mjs platform/treasury/cctp/preflight.mjs platform/treasury/index.mjs platform/treasury/oft/preflight.mjs platform/treasury/package.json platform/treasury/policy.mjs platform/treasury/reconcile.mjs platform/treasury/rehearsal-fixtures.mjs platform/treasury/reserve-worker.mjs platform/treasury/settlement.mjs platform/treasury/store.mjs platform/treasury/treasury.test.mjs
platform/wallet/local-wallet.mjs platform/wallet/policy.mjs
tools/sponsor/index.mjs tools/sponsor/otari.mjs
tools/stellar/accounting.mjs tools/stellar/campaign.mjs tools/stellar/capture.mjs tools/stellar/channel-ops.mjs tools/stellar/fixtures/build-synthetic.mjs tools/stellar/fixtures/capture-rpc.mjs tools/stellar/journal.mjs tools/stellar/operator-files.mjs tools/stellar/package-lock.json tools/stellar/package.json tools/stellar/routes-v2-fixture.mjs tools/stellar/routes-v2.mjs tools/stellar/session.mjs tools/stellar/voucher.mjs tools/stellar/xdr.mjs
`.trim().split(/\s+/);

// Extra exceptions bind an exact spelling to an exact source file. A URL from
// a lockfile or synthetic fixture cannot grant admission to another path.
const http = 'http:' + '//';
const https = 'https:' + '//';
const loopbackAddress = http + '127.0.0.1:${server.address(';
const requestHost = http + '${req.headers.host';
const acvp = https + 'raw.githubusercontent.com/usnistgov/ACVP-Server/c719d09ba78c58c8a2083f0967c23fafb2e088bc/gen-val/json-files/ML-DSA-sigVer-FIPS204/';
const vectors = 'contracts/policy/src/fips204-sigver.json';
const urls = new Map([
  [vectors, [acvp + 'prompt.json', acvp + 'expectedResults.json']],
  ['entry/start.mjs', [loopbackAddress]],
  ['docs/room-v2.md', [http + '127.0.0.1:PORT']],
  ['platform/bindings/install.mjs', [https + 'registry.npmjs.org/']],
  ['submission/detention.patch', [loopbackAddress]],
  ['submission/README.md', [
    ...['sorodoom', 'zkp-pong', 'quarterly-ascension'].map(name => https + 'stellar.org/frontier/projects/' + name + '/'),
    https + 'www.spawn.co/',
  ]],
  ['submission/evidence/creator-split.md', [
    '211d989b18f005fd32f447d17c8447378b99001b434af7a17461cfc648346fac',
    '8ffa72da300bc64db96aa44e4848e8d8d0c11281f1d075c7c7385d998ed1c814',
    '6cf8a82c9ea8e52746551470b232ccb22e85cbed89979a5a68ab06d49e575745',
    '438258625c7d28188cf9aafd2297a6fbfd00cb198f919538a681f9e2c7aebf8f',
  ].map(hash => https + 'stellar.expert/explorer/testnet/tx/' + hash)],
  ['platform/console/server.mjs', [requestHost, loopbackAddress]],
  ['platform/lobby/server.mjs', [loopbackAddress]],
  ['platform/metering/sdk/package-lock.json', [
    https + 'github.com/sponsors/wevm', https + 'github.com/sponsors/feross',
    https + 'github.com/sponsors/eemeli', https + 'github.com/sponsors/colinhacks',
    https + 'www.patreon.com/feross', https + 'feross.org/support',
  ]],
  ['platform/releases/beacon-dispatch.mjs', [http + '127.0.0.1/${action']],
  ['platform/releases/closure.mjs', [http + 'www.w3.org/1999/xhtml']],
  ['platform/releases/index.mjs', [https + '${channel']],
  ['platform/releases/package-lock.json', [https + 'github.com/fb55/entities?sponsor=1', https + 'github.com/inikulin/parse5?sponsor=1']],
  ['platform/releases/trusted-preview.mjs', [requestHost, loopbackAddress,
    ...['console', 'identity', 'operator', 'signer'].map(service => https + service + '.studio.test')]],
  ['platform/room/beacon/browser-host.mjs', [loopbackAddress, http + '127.0.0.1:*${workersOrigin']],
  ['platform/room/node.mjs', [loopbackAddress]],
  ['platform/spending/consent-fixture.mjs', [http + 'localhost:${server.address(']],
]);
const vectorDigest = 'b031e2f1a5e87d51c057702065b57d8abfea4b07405e3afe0ae8e1adbfc30d0e';

const required = new Set([...kitPaths, ...tools, ...entry, ...source]);
required.delete(liveReceipt);
export const combined = {
  name: 'combined', tools, required,
  // Unknown files in the entry and Kit roots fail closed. Outside those roots
  // only the named inputs are inspected; adjacent plans and projects stay out.
  pathspecs: ['entry', ...kitRoots, ...tools, ...source],
  select(path) {
    if (path === liveReceipt) throw new Error(`${path}: live receipts are outside the combined local profile`);
    if (!required.has(path)) throw new Error(`Unclassified committed path: ${JSON.stringify(path)}`);
    return true;
  },
  inspect(path, bytes, digest) {
    review(path, bytes, digest, true, urls.get(path), path === vectors ? vectorDigest : undefined);
  },
};

// The submission is a separate, history-free product. Never promote a local
// rehearsal to live evidence or discover evidence by scanning a working directory.
const prefix = 'submission/';
const submissionPins = new Map([
  ['submission/LICENSE', 'f8364926580ea0e3fcf0124ab05d27882887d58040979c6b9ff308c1c98eb002'],
  ['submission/detention.patch', 'd3f9b8669d51b146fee1374bcbd4634956a934dcfacaef44baa9bb3dc3866c35'],
  ['submission/evidence/verdict.json', '9669ab211918c3fce94ff954f9d2bb88624b2c575b892e35bf2c74524b65d508'],
  ['submission/evidence/release.json', '7244e76e264c09c03862e9192e52b4e398c30f2b32f48c416f3b2688fc12269c'],
]);
const extra = new Set([
  'submission/README.md', 'submission/NOTICE', 'submission/.gitattributes',
  'submission/evidence/README.md',
  'submission/evidence/creator-split.md',
  'submission/evidence/sponsor-routes.md',
  'submission/evidence/hybrid-approval.md',
  'submission/evidence/shared-fleet.md',
  'submission/evidence/confidential-wallet.md',
  'submission/evidence/metered-play.md',
  'submission/evidence/sponsor-treasury.md',
  'submission/evidence/guarded-markets.md',
  ...submissionPins.keys(),
]);
export const submission = {
  name: 'submission', tools, required: new Set([...required, ...extra]),
  pathspecs: [...combined.pathspecs, 'submission'],
  receipt: 'submission/evidence/verdict.json',
  release: 'submission/evidence/release.json',
  context: 'badf15f9bb464fe17e1818a453bea5d73b7359c1650189b8c05d87ece5fd0194',
  select(path) {
    return extra.has(path) || combined.select(path);
  },
  inspect(path, bytes, digest) {
    if (submissionPins.has(path) && digest !== submissionPins.get(path)) {
      throw new Error(`${path}: changed reviewed submission input`);
    }
    // Exact pinned receipt contains opaque XDR. Verify it with the separate
    // release pins and context before emitting any files.
    if (path !== this.receipt) combined.inspect(path, bytes, digest);
  },
  checkSource(selected) {
    const game = selected.filter(entry => entry.path.startsWith('examples/detention/'))
      .map(({ path, digest }) => [path, digest]);
    if (sha256(JSON.stringify(game)) !== '4d38bb1c294ce0373e8ec6f59da606bc8407bd5c31f6ba4e28ba66e36775ce64') {
      throw new Error('examples/detention: changed reviewed Detention snapshot');
    }
  },
  destination(path) {
    if (path === '.gitattributes' || (path.startsWith('tools/release/') && path !== 'tools/release/kit-pack.mjs')) return null;
    return path.startsWith(prefix) ? path.slice(prefix.length) : path;
  },
};

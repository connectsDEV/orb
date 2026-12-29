// Every candidate path is named, and all listed source and local evidence are
// required. The directory pathspecs limit discovery; they never grant admission.
export const kitToolPaths = [
  'tools/release/source.mjs', 'tools/release/policy.mjs', 'tools/release/kit-policy.mjs',
  'tools/release/zip.mjs', 'tools/release/kit-pack.mjs',
];
export const kitRoots = ['kit', 'examples/detention', 'contracts/verdict'];
export const kitPathspecs = [...kitRoots, ...kitToolPaths];
export const localReceipt = 'kit/evidence/local.json';
export const liveReceipt = 'kit/evidence/verdict.json';

// Set only after independent ledger corroboration and review of the exact public
// bytes. A future export also runs the kit's offline verifier with release pins.
export const reviewedLiveReceiptDigest = undefined;

export const kitPins = new Map([
  [localReceipt, '73ebf8fbdfc184b81adb805b80e8d124ed9220d4eafbfb6c6e680340766a04c0'],
  ['kit/parameters/plurality-7-v1/manifest.json', '397169756c169ee9216f910cd051ae89843f488b754a943515b9c407ca3ac389'],
  ['kit/parameters/plurality-7-v1/pk.bin', 'ad2eeea960186b9cd9b2d97e2b3af94a6e414dd7e32a353dfdcf772314f40271'],
  ['kit/parameters/plurality-7-v1/verification_key.json', '8a16ff213bffa250d57dc37b9a3b05a5d74adac63c81846f1a95a7f47be212e0'],
  ['kit/parameters/plurality-7-v1/vk-contract.json', 'b5a63714ad17f1dd6371fcf975b6c141d10d1caada813e16c9851fe6146bea40'],
  ['examples/detention/school/fonts/atkinson-400.woff2', 'd64ba838ef5472bba248620ec4fd8b5aa7cf0db2908e0bb230600caf279ba7bc'],
  ['examples/detention/school/fonts/atkinson-700.woff2', '140e2bd25a7315c8a062508391426b0d8c3297400c947b8d847be28f73a199f0'],
  ['examples/detention/school/fonts/bricolage-800.woff2', '3e1b5f0a56ee995b7c1445bc54e6ec98c5dffb585ef5c4baf86731cf68e27c61'],
]);
if (reviewedLiveReceiptDigest !== undefined) kitPins.set(liveReceipt, reviewedLiveReceiptDigest);

export const kitPaths = new Set([
  ...kitToolPaths, ...kitPins.keys(),
  ...`
kit/LICENSE kit/README.md kit/package.json kit/package-lock.json
kit/author.mjs kit/cli.mjs kit/cli-check.mjs kit/cli.test.mjs kit/mcp.mjs kit/mcp.test.mjs
kit/project.mjs kit/preview.mjs kit/release-policy.mjs
kit/client.d.ts kit/client.mjs kit/server.d.ts kit/server.mjs kit/room.test.mjs
kit/checkout.d.ts kit/checkout.mjs kit/checkout.test.mjs kit/ledger.mjs kit/ledger.test.mjs kit/ledger-fixture.mjs
kit/operator.d.ts kit/operator.mjs kit/orders.mjs kit/products.mjs
kit/player/index.mjs kit/player/mcp.mjs kit/player/wire.mjs kit/player/ui.html kit/player/ui.mjs kit/player/ui.css
kit/receipt.mjs kit/receipt.test.mjs
kit/sign.html kit/sign.css kit/sign.mjs kit/wallet.mjs
kit/index.html kit/index.css kit/browser-fixture.mjs kit/demo.mjs kit/demo.test.mjs kit/council.test.mjs kit/meeting.test.mjs
kit/examples/council/client.mjs kit/examples/council/council.css kit/examples/council/game.mjs kit/examples/council/index.html
kit/skills/bagle-game-kit/SKILL.md
kit/proof.mjs kit/proof.test.mjs kit/verify.mjs
kit/prover/circuit.go kit/prover/go.mod kit/prover/go.sum kit/prover/main.go kit/prover/parameters.go kit/prover/prover_test.go
examples/detention/LICENSE examples/detention/NOTICE examples/detention/pack-school.ts
examples/detention/checks/round.cjs examples/detention/checks/ballots.test.cjs examples/detention/checks/results.test.cjs
examples/detention/checks/meetings.test.cjs examples/detention/checks/guest.test.cjs
examples/detention/school/arrival.css examples/detention/school/arrival.js examples/detention/school/art.js
examples/detention/school/bell.js examples/detention/school/cast.js examples/detention/school/chores.css
examples/detention/school/chores.js examples/detention/school/foley.js examples/detention/school/greenhouse.js examples/detention/school/guest.js
examples/detention/school/index.html examples/detention/school/lab.js examples/detention/school/library.js
examples/detention/school/licenses/atkinson-OFL.txt examples/detention/school/licenses/bricolage-OFL.txt
examples/detention/school/moves.js examples/detention/school/music.js examples/detention/school/notebook.js
examples/detention/school/plan.js examples/detention/school/play.js examples/detention/school/props.js
examples/detention/school/scenery.js examples/detention/school/stations.js examples/detention/school/style.css
examples/detention/school/view.js examples/detention/school/walk.js examples/detention/school/workshop.js
contracts/verdict/Cargo.lock contracts/verdict/Cargo.toml contracts/verdict/LICENSE contracts/verdict/LICENSE-MIT
contracts/verdict/NOTICE contracts/verdict/rust-toolchain.toml contracts/verdict/src/lib.rs contracts/verdict/src/test.rs
`.trim().split(/\s+/),
]);

export const kitPublicUrls = new Set([
  'http://scripts.sil.org/OFL', 'http://www.apache.org/licenses/',
  'https://github.com/ateliertriay/bricolage',
  'https://github.com/stellar/soroban-examples/tree/2c482d3eafba836731fcde04569bf07aeac0aeaa/groth16_verifier/contracts/bn254_verifier',
  'https://soroban-testnet.stellar.org', 'https://lab.stellar.org/',
]);

// The scanner stops at the first closing parenthesis/brace. Admit the exact
// source spellings only in files that construct these loopback addresses.
export const kitLoopbackTemplates = new Map([
  ['kit/demo.mjs', 'http://${host'], ['kit/server.mjs', 'http://${host'],
  ['kit/preview.mjs', 'http://${host'],
  ['kit/cli-check.mjs', 'http://127.0.0.1:${server.address('],
  ['kit/player/index.mjs', 'http://${authorityHost'],
  ['kit/demo.test.mjs', 'http://127.0.0.1:${server.address('],
  ['kit/meeting.test.mjs', 'http://127.0.0.1:${server.address('],
  ['kit/room.test.mjs', 'http://127.0.0.1:${server.address('],
  ['examples/detention/checks/guest.test.cjs', 'http://127.0.0.1:${server.address('],
]);

// Exact synthetic URL literals used only to test rejection of query credentials.
export const kitTestUrls = new Map([
  ['kit/cli.test.mjs', 'https://rpc.example/?token=secret-marker'],
  ['kit/ledger.test.mjs', 'https://rpc.invalid/?token=nonsecret'],
]);

export const kitFundingUrls = new Set([
  'https://feross.org/support',
  'https://github.com/chalk/ansi-styles?sponsor=1', 'https://github.com/chalk/chalk?sponsor=1',
  'https://github.com/softonic/axios-retry',
  'https://github.com/sponsors/brc-dd', 'https://github.com/sponsors/colinhacks',
  'https://github.com/sponsors/fastify', 'https://github.com/sponsors/feross',
  'https://github.com/sponsors/jonschlinkert', 'https://github.com/sponsors/panva',
  'https://github.com/sponsors/tw-in-js', 'https://github.com/sponsors/wevm',
  'https://ko-fi.com/twind',
  'https://opencollective.com/bigjs', 'https://opencollective.com/fastify',
  'https://opencollective.com/preact', 'https://opencollective.com/twind',
  'https://paypal.me/kozjak', 'https://www.npmjs.com/support', 'https://www.patreon.com/feross',
]);

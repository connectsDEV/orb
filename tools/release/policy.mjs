import { createHash } from 'node:crypto';
import { kitFundingUrls, kitLoopbackTemplates, kitPaths, kitPins, kitPublicUrls, kitRoots, kitTestUrls, liveReceipt } from './kit-policy.mjs';

export const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

// Add reviewed paths explicitly. A glob over a source directory would also admit
// new operator files or material accidentally copied into that directory.
const paths = new Set(`
.gitattributes .gitignore Bagle.slnx Directory.Build.props NuGet.Config README.md GLOSSARY.md global.json publish.cmd
src/Bagle.Cli/Bagle.Cli.csproj src/Bagle.Cli/Inspection.cs src/Bagle.Cli/Program.cs src/Bagle.Cli/RoomBridge.cs src/Bagle.Cli/packages.lock.json
src/Bagle.Core/Bagle.Core.csproj src/Bagle.Core/Installation.cs src/Bagle.Core/packages.lock.json
src/Bagle.Crews/Bagle.Crews.csproj src/Bagle.Crews/CrewCommand.cs src/Bagle.Crews/CrewFiles.cs src/Bagle.Crews/CrewReception.cs src/Bagle.Crews/packages.lock.json
src/Bagle.Evidence/Bagle.Evidence.csproj src/Bagle.Evidence/EvidenceCodec.cs src/Bagle.Evidence/EvidenceValidation.cs src/Bagle.Evidence/RunEvidence.cs src/Bagle.Evidence/packages.lock.json
src/Bagle.Runtime/Bagle.Runtime.csproj src/Bagle.Runtime/DockerAgentProfile.cs src/Bagle.Runtime/DockerAgentRuntime.cs src/Bagle.Runtime/McpStdio.cs src/Bagle.Runtime/RulesRuntime.cs src/Bagle.Runtime/RuntimeCommand.cs src/Bagle.Runtime/packages.lock.json
src/Bagle.Sdk/Bagle.Sdk.csproj src/Bagle.Sdk/GameHarnessContract.cs src/Bagle.Sdk/SeatAuthority.cs src/Bagle.Sdk/packages.lock.json
tests/Directory.Build.props
tests/Bagle.Cli.Tests/Bagle.Cli.Tests.csproj tests/Bagle.Cli.Tests/CheckTests.cs tests/Bagle.Cli.Tests/InspectTests.cs tests/Bagle.Cli.Tests/RoomBridgeTests.cs tests/Bagle.Cli.Tests/packages.lock.json
tests/Bagle.Crews.Tests/Bagle.Crews.Tests.csproj tests/Bagle.Crews.Tests/CrewCommandTests.cs tests/Bagle.Crews.Tests/packages.lock.json
tests/Bagle.Evidence.Tests/Bagle.Evidence.Tests.csproj tests/Bagle.Evidence.Tests/EvidenceCodecTests.cs tests/Bagle.Evidence.Tests/packages.lock.json
tests/Bagle.Runtime.Tests/Bagle.Runtime.Tests.csproj tests/Bagle.Runtime.Tests/ProtocolPeer.cs tests/Bagle.Runtime.Tests/RuntimeTests.cs tests/Bagle.Runtime.Tests/packages.lock.json
tests/Bagle.Sdk.Tests/Bagle.Sdk.Tests.csproj tests/Bagle.Sdk.Tests/ExternalHarnessTests.cs tests/Bagle.Sdk.Tests/packages.lock.json
contracts/receiver/Cargo.lock contracts/receiver/Cargo.toml contracts/receiver/rust-toolchain.toml contracts/receiver/src/lib.rs contracts/receiver/src/test.rs
tools/sponsor/fixture.mjs tools/sponsor/index.mjs tools/sponsor/otari.mjs tools/sponsor/sponsor.test.mjs
tools/stellar/accounting.mjs tools/stellar/campaign.mjs tools/stellar/campaign.test.mjs tools/stellar/channel-ops.mjs tools/stellar/channel-ops.test.mjs tools/stellar/fixtures/build-synthetic.mjs tools/stellar/journal.mjs tools/stellar/package-lock.json tools/stellar/package.json tools/stellar/replay.mjs tools/stellar/rpc.mjs tools/stellar/session.mjs tools/stellar/session.test.mjs tools/stellar/verify.mjs tools/stellar/verify.test.mjs tools/stellar/voucher.mjs tools/stellar/voucher.test.mjs tools/stellar/xdr.mjs tools/stellar/xdr.test.mjs
tools/rooms/room.mjs tools/rooms/native.mjs tools/rooms/room.test.mjs tools/rooms/sponsored.mjs tools/rooms/sponsored.test.mjs
tools/release/source.mjs tools/release/policy.mjs tools/release/kit-policy.mjs tools/release/kit-pack.mjs tools/release/zip.mjs tools/release/source.test.mjs
examples/offline.json examples/runtime/compatible.agent.yaml examples/runtime/dmr.agent.yaml
examples/crew/crew.json examples/crew/crew.link examples/crew/crew.lock.json examples/crew/marin.json examples/crew/override.json examples/crew/trust.json
examples/crew/companions/11098c88d6ecaed66798e310fa88ea5a94ae8357814b4b50b919cabab7b781ee.json
examples/crew/companions/50be4ff57c708ffc3b031e2fdeb7b357130ffa5b88a3a3cd1926c90eafca80ad.json
examples/crew/companions/bd2979da4c6f5a6eeee3d3996b4d9b15be428c4aeaf267bd4839303748528e77.json
examples/crew/artifacts/0ff6d7deab3dc399f981c365663155f82467620c115a00b4fb30b3cc09912c63.bin
examples/crew/artifacts/5be5c1568b2e37c8e95a5ef9068997a8ede4568a403362d67aed7dd7b8068388.bin
examples/crew/artifacts/68e08b00f48ed21cd6dbb626ad716391790c2b5e37a66eea70ce463430094811.bin
examples/crew/artifacts/6a961233f6c77b01a406aea7c6d51c8f147cc4f627a6f536fc1ad9272e308c29.bin
examples/crew/artifacts/81d2206ee2c458f2d3c500f908b9315e95ad0ff239b24611fb60b2352d351547.bin
examples/crew/artifacts/972789fb3c60d5f3f8739171a8f9207c80383399621d10470198c59bb2b00363.bin
games/ship/server.mjs games/ship/server.test.mjs games/ship/preset.mjs games/ship/preset.test.mjs games/ship/game.mjs games/ship/game.test.mjs
games/ship/public/app.mjs games/ship/public/index.html games/ship/public/style.css games/ship/public/deck.mjs games/ship/public/draw.mjs
games/ship/public/cast.mjs games/ship/public/scenery.mjs games/ship/public/feedback.mjs
games/ship/upstream/LICENSE games/ship/upstream/rules.mjs
games/ship/crew/.gitattributes games/ship/crew/crew.json games/ship/crew/crew.link games/ship/crew/crew.lock.json games/ship/crew/trust.json
games/ship/crew/companions/3dbc441c51b8040818a9b512c81a63f253f7112ee46d0be89dd204790b11c29b.json
games/ship/crew/companions/2ddd53dd90c5e5fdcbe5bec55198915e4a4b973a5fed55d7585988e85e95b06a.json
games/ship/crew/companions/be9cecb27f53c01af306146f41d4c44ba6cf4c06e56d3f3ff14da3a74c1a19d4.json
games/ship/crew/artifacts/efd7d004f12c282e27cebbdd2c6d6f124a06bdec1584b8588ba55df35be5734e.bin
tools/stellar/capture.mjs tools/stellar/capture.test.mjs tools/stellar/fixtures/capture-rpc.mjs
tools/stellar/operator.mjs tools/stellar/operator.test.mjs tools/stellar/operator-files.mjs tools/stellar/operator-files.test.mjs
tools/stellar/operator-controls.mjs tools/stellar/operator-controls.test.mjs
games/ship/crew/artifacts/bd7fd15d624313e0347babad8cb7e6ccd7d9c6038029ce8fdd3775429e514956.bin
`.trim().split(/\s+/));

// Share the exact native toolchain and operator source inventory with the
// private platform profile without adopting the Ship example or its receipts.
const shipOnly = new Set([
  'tools/rooms/room.test.mjs', 'tools/rooms/sponsored.test.mjs',
  'tools/stellar/operator.mjs', 'tools/stellar/operator.test.mjs',
  'tools/stellar/operator-controls.mjs', 'tools/stellar/operator-controls.test.mjs',
]);
export const platformNativePaths = [...paths].filter(path => !shipOnly.has(path) && (
  /^(?:src|tests|tools\/(?:rooms|sponsor|stellar)|examples\/(?:crew|runtime))\//u.test(path) ||
  ['.gitattributes', 'Bagle.slnx', 'Directory.Build.props', 'NuGet.Config', 'global.json'].includes(path)));

// Opaque XDR and evidence are admitted only as specifically reviewed samples.
const synthetic = new Map([
  ['evidence/synthetic.json', '35526b74ed733cf177038b678cef709eb9b0caa3e4a0bb4c2129f51b7839ede5'],
  ['evidence/stellar-synthetic.json', '8c250c86b1e6e1dfe089fe76a7cc211754de3f834dc91c8c51a7c21628aadd74'],
]);
export const upstream = {
  source: 'https://github.com/multiplayeragent/impostor-ship/blob/1af597e24a2bd05ecb734dd2b05a40d2eeec31cf/index.html',
  files: ['games/ship/upstream/rules.mjs'],
  notice: 'games/ship/upstream/LICENSE',
};
const reviewedRules = new Map([
  [upstream.notice, 'ad2f29b37a3f2661bb85214e5beeca6854eab7e483876331e0ceca6f40d2bcb6'],
  [upstream.files[0], '9bc7380934ddb512c0bf86dc0cc011ba4acd4a3547f0bd1e8f0cd697a9fb5d6d'],
]);

export function select(path, kit) {
  if (kit) {
    if (kitPaths.has(path)) return true;
    if (path === liveReceipt) throw new Error(`${path}: no independently reviewed live receipt is pinned`);
  } else {
    if (paths.has(path) || synthetic.has(path)) return true;
    if (path === 'AGENTS.md' || path.startsWith('.agents/') || path.startsWith('artifacts/') ||
        path.startsWith('entry/') || path.startsWith('submission/') ||
        path === 'docs/buidl-draft.md' || path === 'docs/submission-checklist.md' ||
        path === 'tools/release/combined-policy.mjs' || path === 'tools/release/combined.test.mjs' ||
        path === 'tools/release/export-fixture.mjs' || path === 'tools/release/submission.test.mjs' ||
        path === 'tools/release/platform-policy.mjs' || path === 'tools/release/platform-pack.mjs' ||
        path === 'tools/release/platform.test.mjs' || path === 'tools/release/PLATFORM.md' ||
        path === 'docs/adr/0001-public-harness-interface.md' ||
        path === 'docs/room-v2.md' || path === 'docs/beacon-v2.json' ||
        path.startsWith('platform/') ||
        path.startsWith('contracts/policy/') || path.startsWith('contracts/fleet/') ||
        path.startsWith('contracts/market/') || path.startsWith('contracts/metering-host/') ||
        path === 'tools/stellar/routes-v2.mjs' || path === 'tools/stellar/routes-v2-fixture.mjs' ||
        kitRoots.some(root => path.startsWith(`${root}/`))) return false;
  }
  throw new Error(`Unclassified committed path: ${JSON.stringify(path)}`);
}

const decoder = new TextDecoder('utf-8', { fatal: true });
const control = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
const secret = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:gh[pousr]_[\w]{20,}|github_pat_[\w]{20,}|sk-(?:proj-)?[\w-]{20,}|sk_(?:live|test)_[\w]{16,}|xox[baprs]-[\w-]{16,}|(?:AKIA|ASIA)[A-Z0-9]{16}|S[A-Z2-7]{55})\b/u;
const secretValue = /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|endpoint[_-]?token|password|secret(?:[_-]?key)?|private[_-]?key|stellar[_-]?seed)\b["']?\s*[:=]\s*["']([^"'\r\n]+)["']/giu;
const envSecret = /^\s*(?:export\s+)?[A-Z0-9_]*(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|PASSWORD|SECRET|PRIVATE_KEY|STELLAR_SEED)\s*=\s*[^\s#"'$`]+/mu;
const bearer = /\bBearer\s+[A-Za-z0-9_.-]{20,}/iu;
const privateRepo = new RegExp(`\\b${['brianzilla', 'orbit'].join('/')}\\b`, 'iu');
const urlPattern = /\b(?:https?|wss?|ssh|git|ftp|file):\/\/[^\s"'`<>\])}]+/giu;
const publicUrls = new Set([
  'https://api.nuget.org/v3/index.json',
  'https://github.com/rust-lang/crates.io-index',
  'https://github.com/sponsors/RubenVerborgh', 'https://github.com/sponsors/cyyynthia',
  'https://github.com/sponsors/ljharb', 'https://github.com/sponsors/sindresorhus',
  'https://paulmillr.com/funding/', 'http://www.w3.org/2000/svg', upstream.source,
  'https://git-lfs.github.com/spec/',
]);
const marker = /^(?:504b0[357]0[468]|1f8b08|7f454c46|89504e470d0a1a0a|474946383[79]61|255044462d|0061736d|526172211a07|377abcaf271c)/u;

function scan(text, path, kit, approvedUrls) {
  if (secret.test(text) || bearer.test(text) || envSecret.test(text)) throw new Error(`${path}: possible credential`);
  if (/^\s*(?:-\s*)?["']?(?:api[_-]?key|access[_-]?token|auth[_-]?token|token|password|secret|private[_-]?key|stellar[_-]?seed)["']?\s*:[ \t]*[^\s#]/imu.test(text)
      && /\.ya?ml$/iu.test(path)) throw new Error(`${path}: possible credential`);
  for (const match of text.matchAll(secretValue)) {
    if (path === 'tools/sponsor/fixture.mjs' && match[1] === 'local-example-token') continue;
    throw new Error(`${path}: possible credential`);
  }
  if (privateRepo.test(text) || /\bgit@[a-z0-9.-]+:/iu.test(text)) throw new Error(`${path}: private repository reference`);
  for (const [raw] of text.matchAll(urlPattern)) {
    const value = raw.replace(/[.,;]+$/u, '');
    if (raw === 'https://...') continue;
    if (publicUrls.has(value) || approvedUrls?.includes(value) || /^https:\/\/registry\.npmjs\.org\/[\w@./-]+$/u.test(value)) continue;
    if ((kit || path === 'tools/release/kit-policy.mjs') && kitPublicUrls.has(value)) continue;
    if (kit && (kitLoopbackTemplates.get(path) === value || kitTestUrls.get(path) === value)) continue;
    if (path === 'kit/package-lock.json' && kitFundingUrls.has(value)) continue;
    if (path === 'tools/release/kit-policy.mjs' &&
        (kitFundingUrls.has(value) || [...kitLoopbackTemplates.values(), ...kitTestUrls.values()].includes(value))) continue;
    const local = 'http:' + '//';
    if (path === 'tools/sponsor/otari.mjs' && value === local + '127.0.0.1:${port') continue;
    if (path === 'games/ship/server.mjs' && [local + '${host', local + '127.0.0.1:${host.address('].includes(value)) continue;
    if (path === 'games/ship/server.test.mjs' && value === local + '127.0.0.1:${server.address(') continue;
    if (path === 'tests/Bagle.Runtime.Tests/RuntimeTests.cs' && value === ['https:', '', 'u:p@example.invalid/v1/'].join('/')) continue;
    if (/^https?:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?(?:\/[\w./-]*)?$/u.test(value)) continue;
    if (/^https?:\/\/(?:[\w-]+\.)*(?:example\.(?:invalid|com|net|org)|[\w-]+\.example|[\w-]+\.invalid)(?::\d{1,5})?(?:\/[\w./-]*)?$/u.test(value)) continue;
    throw new Error(`${path}: unapproved URL`);
  }
}

export function review(path, bytes, digest, kit, approvedUrls, vectorDigest) {
  if (vectorDigest !== undefined && digest !== vectorDigest) throw new Error(`${path}: changed reviewed verification vectors`);
  if (kitPins.has(path)) {
    if (!kit || kitPins.get(path) !== digest) throw new Error(`${path}: changed reviewed kit artifact`);
    if (path.endsWith('.woff2') || path.endsWith('/pk.bin') || path === liveReceipt) return;
  }
  if (reviewedRules.has(path) && reviewedRules.get(path) !== digest)
    throw new Error(`${path}: changed reviewed rules or notice`);
  if (synthetic.has(path)) {
    if (synthetic.get(path) !== digest) throw new Error(`${path}: changed reviewed synthetic fixture`);
    return;
  }
  if (!kit && path.endsWith('.bin') && !path.endsWith(`/${digest}.bin`)) throw new Error(`${path}: changed crew metadata fixture`);
  let text;
  try { text = decoder.decode(bytes); }
  catch { throw new Error(`${path}: not UTF-8 source text`); }
  if (control.test(text) || text.startsWith('version https://git-lfs.github.com/spec/') || text.startsWith('SQLite format 3')) {
    throw new Error(`${path}: not plain source text`);
  }
  if (path.startsWith('examples/crew/artifacts/') && !/^Bagle crew example metadata only: [^\r\n]+\. Not an installed artifact\.\r?\n$/u.test(text)) {
    throw new Error(`${path}: not data-only crew metadata`);
  }
  const unescaped = text.replace(/\\\/\\\/(?=[\da-z.-]+(?:[/:]|["'\s]))/giu, '//')
    .replace(/%([\da-f]{2})/giu, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
  scan(text, path, kit, approvedUrls);
  if (unescaped !== text) scan(unescaped, path, kit, approvedUrls);
  for (const [encoded] of text.matchAll(/[\da-f]{48,}|[a-z\d+/_-]{24,}={0,2}/giu)) {
    if (path === 'tools/stellar/session.test.mjs' && encoded === ['0061736d', '0100000000020152'].join('')) continue;
    const bytes = Buffer.from(encoded, /^(?:[\da-f]{2})+$/iu.test(encoded) ? 'hex' : 'base64');
    const inner = bytes.toString('latin1');
    if (marker.test(bytes.subarray(0, 16).toString('hex')) || inner.startsWith('SQLite format 3\0')) {
      throw new Error(`${path}: embedded binary artifact`);
    }
    // The exact NIST vector fixture includes fixed hex keys and signatures.
    if (vectorDigest === undefined && bytes.length > 512 && control.test(inner)) throw new Error(`${path}: opaque embedded artifact`);
    scan(inner, path, kit, approvedUrls);
  }
}

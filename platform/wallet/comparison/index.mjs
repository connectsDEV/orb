import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const pins = {
  gitSdk: {
    repo: 'brozorec/stellar-confidential-token-sdk',
    commit: 'aad17069714713bcb36fa376d0f2a87743e8e2a7',
    prefix: '',
    snapshot: 'brozorec',
    packageBlob: '9968555403a61dd75808d81a1d69a417da313533',
    circuitBlob: 'd06236455b23a5733cc07dd023f57cf1a4470342',
  },
  opal: {
    repo: 'eugenennamdi/Opal',
    commit: 'dbaf7ab0e529e4e2eff14b8931050f36832419d0',
    prefix: 'packages/opal-sdk/',
    snapshot: 'opal',
    packageBlob: 'e4e442e07d6e18296598acbf5e5c694498e042b4',
    circuitBlob: 'd06236455b23a5733cc07dd023f57cf1a4470342',
  },
};

export function loadManifestTexts() {
  return Object.fromEntries(Object.entries(pins).map(([candidate, pin]) => {
    const snapshot = `./snapshots/${pin.snapshot}-${pin.commit}`;
    const read = (suffix) => readFileSync(new URL(`${snapshot}.${suffix}.txt`, import.meta.url), 'utf8');
    return [candidate, { packageText: read('package.json'), circuitText: read('circuits.manifest.json') }];
  }));
}

function reviewedBlob(text, expected, label) {
  // Allow Windows checkout line endings. Match Git's public blob IDs for the
  // reviewed text only; the IDs do not authenticate a source or any listed file.
  const lf = text.replaceAll('\r\n', '\n');
  const blob = createHash('sha1').update(`blob ${Buffer.byteLength(lf)}\0`).update(lf).digest('hex');
  if (blob !== expected) throw new Error(`${label}: text does not match the reviewed Git blob`);
  return lf;
}

function review(candidate, { packageText, circuitText }) {
  const { repo, commit, prefix, packageBlob, circuitBlob } = pins[candidate];
  const root = `https://github.com/${repo}/blob/${commit}/${prefix}`;
  const pkg = JSON.parse(reviewedBlob(packageText, packageBlob, `${candidate} package.json`));
  const circuit = reviewedBlob(circuitText, circuitBlob, `${candidate} circuits/manifest.json`);
  return {
    circuit,
    distribution: {
      commit,
      packageManifest: `${root}package.json`,
      circuitManifest: `${root}circuits/manifest.json`,
      name: pkg.name,
      version: pkg.version,
      node: pkg.engines?.node ?? null,
      packageManager: pkg.packageManager ?? null,
      prepare: pkg.scripts?.prepare ?? null,
      stellarJs: pkg.dependencies['@stellar/stellar-sdk'],
      barretenbergJs: pkg.dependencies['@aztec/bb.js'],
      noirJs: pkg.dependencies['@noir-lang/noir_js'],
      relayerPluginChannels: pkg.dependencies['@openzeppelin/relayer-plugin-channels'] ?? null,
    },
  };
}

export function compareManifestTexts({ gitSdk, opal }) {
  const git = review('gitSdk', gitSdk);
  const ref = review('opal', opal);
  const { source, toolchain, sha256, disclosure } = JSON.parse(git.circuit);
  return {
    scope: 'reviewed manifest text only',
    gitSdk: git.distribution,
    opal: ref.distribution,
    stellarJsDeclarationsMatch: git.distribution.stellarJs === ref.distribution.stellarJs,
    circuitManifestTextsMatch: git.circuit === ref.circuit,
    circuitDeclarations: {
      source,
      toolchain,
      upstreamArtifactSha256: sha256,
      offChainDisclosure: disclosure,
    },
    notEstablished: [
      'resolved dependency or runtime compatibility',
      'circuit, verification key, Wasm, worker or CRS byte identity',
      'cold browser start with no egress or local proof acceptance',
      'holder recovery or independent read-only auditor scope and refusals',
    ],
  };
}

if (import.meta.main) {
  console.log(JSON.stringify(compareManifestTexts(loadManifestTexts()), null, 2));
}

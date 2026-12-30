# Proof profiles outside Bagle

A **proof profile** defines a claim, its public inputs and its verification conditions. This private package exposes a trusted Node operator and an offline verifier, not a player or game API. No game harness, wallet, live service or ledger is needed. A valid proof proves only the reviewed predicate over its inputs. It does not establish input provenance, fair play, ledger inclusion, sponsorship, purchase, payment or authority to settle anything.

## Bind a reviewed template

The worked template is `plurality-7-v1`: the original legal seven-seat plurality rule and unchanged key, not a generic ballot or a room version. A different compatible event (the worked example's equipment council) defines an independent public scope:

```js
import { bindPluralityEvent, verifyPluralityEvent } from '@bagle/proof-profiles/plurality';

const scope = {
  projectId: 'warehouse', buildId: 'release-1', eventId: 'equipment-council',
  sessionId: 'shift-3', networkId: 'local',
};
const { identity, context } = bindPluralityEvent(scope);
// Give identity/context to the local operator running the unchanged plurality template.
// Once the operator produces a public bagle/verdict/v1 record:
const result = await verifyPluralityEvent(publicRecord, scope);
```

Assign a fresh session ID for each event occurrence. The adapter derives a synthetic local meeting from the entire scope and the reviewed parameter manifest, requires the original statement shape, and verifies with `@bagle/game-kit/operator` against the expected scope. Do not set the scope from the proof record. Only the local template is supported by this adapter; the original receipt and checkout interfaces, parameters, and old evidence stay unchanged. Never regenerate the old key, reinterpret its seat limits, or use the template as a new claim. `lap-target-3-v1` is a different profile, not a fallback for either example.

## Verify the reserved three-lap rule locally

`lap-target-3-v1` verifies that a specific kart's three completed integer-millisecond laps were positive and totalled no more than the challenge threshold. It is not proof of physics, sensor input, race completion, game provenance, skill, ledger inclusion or settlement. The trusted operator must obtain three authoritative completed crossings in order; declaring synthetic crossings complete does not authenticate them. Do not enter real game, driver or network data in this offline, unaudited experiment.

```js
import { createLapRuleRegistry, parsePublicProfileJson } from '@bagle/proof-profiles';

const definition = parsePublicProfileJson(definitionBytes);
const laps = createLapRuleRegistry({ review, definition, keyBytes });
const challenge = {
  scope: { projectId: 'synthetic-kart', buildId: '1'.repeat(64), eventId: 'target-laps',
    sessionId: 'heat-1', networkId: 'local' },
  trackId: 'test-track', driverSlot: 'seat-1', kartId: 'kart-1', thresholdMs: '90000',
};
const binding = laps.bind(challenge);
// Send binding.contextSha256 and the threshold with the three completed laps
// over the trusted local prover pipe. Use only its public response below.
const bytes = laps.encodeEvidence(challenge, publicInputs, proof);
// A separate verifier loads the public setup and trusted { review, challenge } independently.
const result = await laps.verify(bytes, challenge);
```

The normal `createProfileRegistry` cannot enroll this rule, even if given a review object with the reserved ID. The dedicated adapter fixes the rule/version, normalized circuit-source SHA-256, ordered public schema and local setup-ID format. It accepts only the exact verification-key bytes pinned by the active review policy. A trusted reviewer of a locally launched setup can use `lapRuleReviewDigest({ definition, keyBytes })` to fingerprint the candidate before distributing `{ ruleId: 'lap-target-3-v1', version: 1, reviewSha256, state: 'active' }` separately from the evidence. Computing the fingerprint is not approval. Never derive that policy or the expected challenge from a proof claimant's evidence. Use `laps.retire()` for local-instance retirement and distribute state `retired` through the trusted policy channel for restarts.

The verified public statement contains the two standard context signals, `thresholdMs`, and `lap1Commitment`, `lap2Commitment`, `lap3Commitment` in that order. Use a lowercase SHA-256 for the immutable build ID, a fresh session ID per occurrence, and the exact project, event, track, driver slot and kart identifiers. The standard binding uses a derived event ID to lock the full challenge, so provide the separately agreed original challenge alongside the public setup for verification. The threshold is a canonical decimal string in `[3, 4294967295]`; each private lap is an integer in `[1, 4294967295]`. The helper computes an ordered commitment for each split with its own fresh opening in memory. Never log private requests, openings or full witnesses. The generated keys are for a fresh local in-memory setup only; this is not a release ceremony or a trusted ingestion path.

### Reproduce the synthetic exchange

From the repository root in PowerShell, using the existing cached Go modules, Node 26.13.1 or newer, existing `kit/node_modules`, and `artifacts/go/bin/go.exe` (Go 1.25.7). No dependencies are downloaded or installed.

```powershell
$root = (Get-Location).Path
$work = Join-Path ([IO.Path]::GetTempPath()) ('lap-rule-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $work | Out-Null
$env:GOPROXY = 'off'; $env:GOTOOLCHAIN = 'local'; $env:GOSUMDB = 'off'; $env:GOMAXPROCS = '4'
$env:BAGLE_LAP_RULE = Join-Path $work 'lap-rule.exe'
Push-Location platform/lap-rule
try {
  & "$root/artifacts/go/bin/go.exe" test -mod=readonly -count=1 .
  if ($LASTEXITCODE -ne 0) { throw 'Lap-rule tests failed' }
  & "$root/artifacts/go/bin/go.exe" build -mod=readonly -o $env:BAGLE_LAP_RULE .
  if ($LASTEXITCODE -ne 0) { throw 'Lap-rule build failed' }
} finally { Pop-Location }

$package = Join-Path $work 'node_modules/@bagle/proof-profiles'
New-Item -ItemType Directory -Force -Path $package | Out-Null
$packed = npm pack ./platform/profiles --offline --ignore-scripts --pack-destination $work --json | ConvertFrom-Json
if ($LASTEXITCODE -ne 0) { throw 'Offline pack failed' }
$archive = $packed.PSObject.Properties['@bagle/proof-profiles'].Value.filename
& "$env:SystemRoot/System32/tar.exe" -xf (Join-Path $work $archive) -C $package --strip-components 1
if ($LASTEXITCODE -ne 0) { throw 'Extraction failed' }
New-Item -ItemType Junction -Path "$package/node_modules" -Target (Resolve-Path 'kit/node_modules').Path | Out-Null
Copy-Item 'platform/lap-rule/consumer.test.mjs','platform/lap-rule/verify-lap.mjs' $work
node --test "$work/consumer.test.mjs"
if ($LASTEXITCODE -ne 0) { throw 'Lap-rule consumer checks failed' }
```

The prover command is `lap-rule.exe prove --out <new-public-setup-dir>`. It writes only `definition.json` and `verification-key.json` there. After one public `ready` line, send one private JSON object per stdin line: `{binding, thresholdMs, laps}` where `binding` is the binding digest, `thresholdMs` is an integer, and `laps` is an array of exactly three `{ms, completed}` objects (integer milliseconds, boolean completion). Use field names exactly as shown, once each and without escapes. Close stdin when done. Responses are `proved` with public inputs, proof and timings, or `rejected` without evidence. Malformed requests end the process without evidence. Export the registry-encoded evidence, not the prover transcript. An independent consumer runs `node verify-lap.mjs <trusted-policy.json> <public-setup-dir> <evidence.json>` with only those inputs and pinned local dependencies.

The consumer runs the actual native and independent snarkjs verifiers, checks equality and +1 ms, DNF, invalid ranges, wraparound, witness disclosure, and context/slot/track/key/version substitutions. Diagnostics report constraint count, local setup/proving time, native and cold independent verification time, public sizes, sampled Go runtime system memory after proving (not peak RSS), and the independent verifier's peak RSS. Record the revision, environment, commands, measured results and limitations alongside any local evidence. The local engineering targets are proof ≤60 s, independent verification ≤2 s and peak verifier RSS ≤2 GiB; these are not production guarantees. No changes to the legacy kit, proof keys or contracts are required.

## Author a new rule without a kit fork

1. Specify a distinct `ruleId`, integer `version`, public statement and private witness. The built-in IDs `plurality-7-v1` and `lap-target-3-v1` are reserved; an extension cannot enroll either ID. Prove the exact predicate with an already trusted implementation; package the prover independently. This registry supports Groth16/BN254 keys and proofs in the snarkjs JSON format. The first two public field elements are the high and low 128-bit big-endian halves of the **context SHA-256**, in that order as canonical decimal strings (`contextSignals(binding)` gives both). A circuit must constrain them as part of the claim, not merely declare unused public inputs. The remaining signals are in `publicInputs` declaration order. A schema range check is not a substitute for a constraint that the intended claim needs.
2. Run a separately reviewed setup for that circuit. Record the source SHA-256, setup identifier, tool versions and setup provenance; protect or destroy setup secrets according to the reviewed process. Export only the verification key, never the proving witness or setup secrets. A fresh in-memory development setup like the example below is **not** a release setup or independent security audit.
3. Supply `{ruleId,version,sourceSha256,setupId,publicInputs}`; each field declaration is exactly `{name,min,max}` with inclusive, canonical unsigned decimal-string bounds in the BN254 scalar range. Names are unique and ordered. IDs use 1–128 characters, starting with an ASCII letter or digit and continuing with letters, digits, `.`, `_`, `:`, or `-`; SHA-256 values are 64 lowercase hex digits. No executable author code or dependencies enter the verifier. The evidence has exactly `format`, `binding`, `publicInputs`, and `proof`. The statement values, proof points and any commitments must themselves be approved for disclosure; a public field name is not a privacy guarantee. Use no witness-derived debug output, game checkpoint, witness, opening, raw private choice or secret in exports.
4. An independent verifier reviewer checks the pinned source and build, predicate vs. declared bounds and signal order, public context binding and disclosure, setup trust and exact verification-key bytes, and positive/negative vectors. Required negatives include a transplant with rewritten metadata, altered key/version and a boundary violation. Review both the implementation and the actual public files. `profileReviewDigest(candidate)` fingerprints this combination of definition, key, and verifier format. Computing the digest is **not** approval. Distribute the reviewed digest and active/retired state to operators and verifiers over a trusted configuration path separate from the evidence; never trust a key, review policy or expected context supplied by a claimant.

```js
import { createProfileRegistry, parsePublicProfileJson } from '@bagle/proof-profiles';

const registry = createProfileRegistry({ reviews: [reviewedProfile] });
// reviewedProfile = { ruleId, version, reviewSha256, state: 'active' }
const definition = parsePublicProfileJson(definitionBytes);
registry.register({ definition, keyBytes }); // keyBytes: raw verification-key.json bytes
const binding = registry.bind({ ruleId: reviewedProfile.ruleId, version: reviewedProfile.version, scope });
// Give binding.contextSha256 to the private prover. It returns only the public inputs and proof.
const evidenceBytes = registry.encodeEvidence(binding, publicInputs, proof);
// The independent verifier separately loads the same review policy and public setup and
// derives its expected binding from the event it was asked to verify.
const { status, contextSha256 } = await registry.verify(evidenceBytes, binding);
```

Public setup and evidence files use UTF-8 with unique, unescaped JSON member names at every depth. Use `parsePublicProfileJson` for byte input such as `definition.json` so duplicate or escaped names are refused before decoding; the registry applies the same rule to raw verification keys and evidence files.

The binding locks the definition, verifier format, key bytes, rule version and `{projectId,buildId,eventId,sessionId,networkId}`. A compatible event can use a new binding without a new setup; never reuse a proof across bindings. The registry never selects a profile by guessing from an event or interpreting signals from a different profile. `verify()` also accepts an already-decoded data object; for file interchange use the canonical UTF-8 bytes produced by `encodeEvidence()`, which reject ambiguous JSON or extra fields. The byte limit is 16,384 per key or evidence artifact, and a profile has 1–32 named inputs in addition to two context signals. No extended input types or curves are implied. Verification errors are denials, never retries or permission to dispatch.

**Versioning and retirement.** Change the version and obtain a separate review before changing the statement, constraint source, setup or key. Registration never overwrites an existing version. Use canonical safe integers in metadata; decimal fractions and exponent forms are not accepted. `registry.retire(ruleId, version)` disables that version and any in-flight result on that registry instance only. It does not write policy or revoke another instance, even in the same process. On Stop or withdrawal publish the retired state through the private policy channel and update every active and restarted verifier. Unknown, unregistered and retired versions fail closed without fallback. Retain historical public artifacts for audit without restoring an obsolete active policy. Verification is not authorization.

## Worked offline exchange from packed packages

The independent author's `private-resource-budget` v1 fixture proves that private quantities total at most the public `budgetUnits`, bound to a public commitment and the event context. Equality passes and a sum above the budget is refused. This is not `plurality-7-v1`, `lap-target-3-v1`, evidence of an actual inventory event, or an external author trial. The author's executable emits only `definition.json` and `verification-key.json` during setup, then accepts just the context SHA-256 on its private pipe and exports `public-inputs.json` and `proof.json`. Its proving key remains in memory. The clean consumer uses the already trusted local fixture setup, separately pins its reviewed source and exact public input schema and gives the verifier only public files and its own review/scope. An offline reviewer can run `node verify-resource.mjs <trusted-policy.json> <public-setup-dir> <evidence.json>` from that clean consumer without the author executable or any game code.

PowerShell from the repository root, with the pinned Go tool, existing legacy prover/parameters and trusted local kit dependencies already available. This packs/extracts locally; it installs and fetches nothing. The local trusted dependencies are junctioned for module resolution only, not bundled. For production distribution, dependencies and package distribution policy remain separate decisions.

```powershell
$root = (Get-Location).Path
$work = Join-Path ([IO.Path]::GetTempPath()) ('profiles-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $work | Out-Null
$env:GOPROXY = 'off'; $env:GOTOOLCHAIN = 'local'; $env:GOSUMDB = 'off'
$env:BAGLE_RESOURCE_RULE = Join-Path $work 'resource-rule.exe'
Push-Location platform/resource-rule
try {
  & "$root/artifacts/go/bin/go.exe" build -mod=readonly -o $env:BAGLE_RESOURCE_RULE .
  if ($LASTEXITCODE -ne 0) { throw 'Resource-rule build failed' }
} finally { Pop-Location }
$env:BAGLE_PLURALITY_PROVER = (Resolve-Path 'artifacts/verdict-prover.exe').Path
$env:BAGLE_PLURALITY_PARAMETERS = (Resolve-Path 'kit/parameters/plurality-7-v1').Path
$env:BAGLE_V1_SAMPLE = (Resolve-Path 'kit/evidence/local.json').Path
$deps = (Resolve-Path 'kit/node_modules').Path
foreach ($pair in @(@{src='./kit'; name='game-kit'}, @{src='./platform/profiles'; name='proof-profiles'})) {
  $pkg = Join-Path $work ("node_modules/@bagle/" + $pair.name)
  New-Item -ItemType Directory -Force -Path $pkg | Out-Null
  $packed = npm pack $pair.src --offline --ignore-scripts --pack-destination $work --json | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0) { throw 'Offline pack failed' }
  $archive = $packed.PSObject.Properties["@bagle/$($pair.name)"].Value.filename
  & "$env:SystemRoot/System32/tar.exe" -xf (Join-Path $work $archive) -C $pkg --strip-components 1
  if ($LASTEXITCODE -ne 0) { throw 'Extraction failed' }
  New-Item -ItemType Junction -Path "$pkg/node_modules" -Target $deps | Out-Null
}
Copy-Item 'platform/profiles/consumer.test.mjs','platform/profiles/verify-resource.mjs' $work
node --test "$work/consumer.test.mjs"
```

The consumer exercises the original v1 sample, a proof for a second plurality event, the independent new rule at equality, and refusals for event/build transplant, altered signal/key/setup/version, noncanonical or out-of-range inputs, hidden fields and retirement. Its diagnostics record setup and proving duration per proof, clean verification wall time and process peak resident memory, and public artifact size. Treat them as this host's local measurements, not a comparative trial or production guarantee. The private benchmark targets are proving ≤60 s, verification ≤2 s and peak verifier RSS ≤2 GiB; report results with the tool versions and setup type. Zero external spend, calls, publication or ledger corroboration.

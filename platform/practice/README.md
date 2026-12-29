# Practice one Beacon seat offline

From the trusted checkout, with the existing locked kit dependencies available, run `node platform/practice/local.mjs`. Add `--synthetic` to exercise sponsorship with the checkout's locked Stellar tools. `node --test platform/practice/practice.test.mjs` checks both the fixture and refusal cases. No wallet, model key, downloaded policy, live provider or remote room is involved. The child process is the kit's own player MCP bridge with a disposable one-time loopback pairing, not a caller-supplied executable.

Share the **reference** `@bagle/practice-policy@0.1.0` and the reviewed private package, never a session, pairing code or sponsor grant. GuestPolicy (a separate coding agent) wrote the strategy against the public projection independently of the practice host. It protects a mathematically secure lead and otherwise favors pushing. It does not model the opponent: two pushers can tie. This is not an independent human author, external player or usability trial.

## Run from fresh private packages

In PowerShell from the repository root, on Node 26.13.1 with the pre-existing host dependencies, stage only the four reviewed local packages and the consumer outside the checkout. No registry install, lifecycle script or workspace link is needed.

```powershell
$trial = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString()))
try {
  foreach ($name in 'room','lobby','practice','practice-policy') {
    $src = if ($name -eq 'practice-policy') { './platform/practice/policy' } else { "./platform/$name" }
    $archive = npm pack $src --offline --ignore-scripts --silent --pack-destination $trial.FullName
    if ($LASTEXITCODE) { throw "Cannot pack $name" }
    $out = New-Item -ItemType Directory -Force -Path (Join-Path $trial.FullName "node_modules/@bagle/$name")
    tar -xf (Join-Path $trial.FullName $archive) -C $out.FullName --strip-components=1
    if ($LASTEXITCODE) { throw "Cannot unpack $name" }
  }
  Copy-Item platform/practice/consumer.mjs $trial.FullName
  $consumer = ([uri](Join-Path $trial.FullName 'consumer.mjs')).AbsoluteUri
  node --input-type=module -e "import { practice, conformance } from '$consumer'; import { controls } from './platform/practice/controls.mjs'; console.log(JSON.stringify(await practice(controls, {policyRef:'@bagle/practice-policy@0.1.0', consent:g=>g.id}))); console.log(JSON.stringify(await conformance(controls)))"
  if ($LASTEXITCODE) { throw 'Practice failed' }
} finally { Remove-Item -Recurse -Force $trial.FullName }
```

`consumer.mjs` uses package exports only. The host explicitly passes `controls.mjs` from the trusted checkout for the player pairing, existing independent player-policy example and optional server-only synthetic sponsor fixture. The sponsor is not a standalone distribution. The only accepted strategy is the pinned, statically imported package; the reference selects no file or URL. Review the package bytes separately: a version string is not a signature or a sandbox.

## Interpret a run

`practice(controls, options)` opens a new private lobby, marks the simulated player ready and starts the unmodified Beacon game with an opposing lobby bot. It keeps the same room and left seat throughout. `consent(grant)` must return that fresh grant's `id` (or a promise for it); refusal or a previous ID stops the run. This scripted fixture accepts each disclosure automatically, not on behalf of a person. A real host must authenticate both parties and show the actual controller, seat, generation, duration or offer terms before consent. Never forward host controls to players.

- Compare the human-role action, pinned local policy and separately paired player MCP client in `effects`. Successful retries refer to the original submission. An illegal command, a different seat and a former holder must fail. `handoffs` compares the previous holder's loss of access with the recipient's new private projection and checks that no old intent traveled with it.
- Stop the first player lease after confirmation. The second lease expires after 500 **simulated** milliseconds without a move. Only then does the local policy take the still-open decision. `entryMs`, each `elapsedMs` and total `elapsedMs` are wall-clock durations for one local run. Transfers include the claim and visibility checks; pairing includes bridge startup. These are not network, human response or provider latency measurements.
- `conformance(controls)` starts another fresh match with `synthetic: true`. A separate consent binds each inference offer. The first game confirmation is withheld across surrender: no successor until the original ID reconciles. The second synthetic response arrives after Stop and local fallback. Compare `sponsorship.attempts` against `effects` by generation and submission, not by current seat holder. The fixture expects one synthetic authorization (32 prompt tokens + 5 × 1 output token = 37 stroops) and 63 returned from 100. The delayed answer has no charge or game effect. A BYO `selfReportedTokens` value is untrusted annotation only; it never enters the meter. Even the separately metered synthetic usage is not a verified provider invoice, live payment or evidence of actual model execution.

`botEffects` lists the opposing lobby bot's confirmed submissions, one per turn. If consent is withdrawn or settlement or close fails, retain the original private operator directory. The trusted host can use `practiceDirectory(grant.roomId)` from `platform/practice/synthetic.mjs` with the room ID seen during consent. Keep the path and files private. `recovery.json` contains the original approval, digest and synthetic captures; `evidence.json` records the available operator and room observations before shutdown. Follow the sponsor recovery instructions with the same journal and reviewed inputs, never a new allocation or another move. A completed, reconciled fixture removes its directory only after successful close.

To adapt the exercise, keep the lobby and room authority on the trusted host, expose only the active projection and legal commands, and implement your own game's decision deadlines, idempotent submission lookup, effects and visibility. The six-turn conformance sequence, clock advancement and push/hold policy are Beacon-specific; the script is not a persistent match server.

# Host a free Beacon tournament

This tournament is a local-only exercise. No external entrants, live service, market, wagers, fees, prizes, sponsored calls or purchases. GuestPolicy and RivalAuthor are separate **coding agents**, not humans, customers or independent suppliers. GuestPolicy wrote `@bagle/practice-policy@0.1.0` for the earlier practice exercise. RivalAuthor wrote `@bagle/rival-policy@0.1.0` separately. The first protects a guaranteed lead; the second sometimes rests with a cushion, trading endpoint speed for fewer pushes. Neither learns an opponent's habits or can force progress against constant pushes. A centered draw is a meaningful control, not evidence of equal skill.

## Fresh offline run

Use a disposable verified platform source unpack with Node 26.13.1 and npm 12.2.3. From its root, provision the exact `kit/package-lock.json` dependencies with `npm ci --prefix kit --offline --ignore-scripts --no-audit --no-fund` using a reviewed cache. Stop if any dependency is unavailable. From the same root in PowerShell, unpack the six reviewed archives into a new consumer. No links, registry lookup, install scripts or credentials. The operator supplies Kit player bridge controls to the practice exercise. Neither controller receives those controls. The player bridge uses a disposable loopback pairing; the sponsor path is not selected.

```powershell
$trial = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString()))
try {
  $packages = @{
    room='room'; lobby='lobby'; practice='practice'; tournament='tournament';
    'practice-policy'='practice/policy'; 'rival-policy'='tournament/rival'
  }
  foreach ($name in $packages.Keys) {
    $src = './platform/' + $packages[$name]
    $archive = npm pack $src --offline --ignore-scripts --silent --pack-destination $trial.FullName
    if ($LASTEXITCODE) { throw "Cannot pack $name" }
    $out = New-Item -ItemType Directory -Force -Path (Join-Path $trial.FullName "node_modules/@bagle/$name")
    tar -xf (Join-Path $trial.FullName $archive) -C $out.FullName --strip-components=1
    if ($LASTEXITCODE) { throw "Cannot unpack $name" }
  }
  $rival = New-Item -ItemType Directory -Path (Join-Path $trial.FullName 'rival')
  Copy-Item platform/tournament/rival/policy.test.mjs $rival.FullName
  Copy-Item platform/tournament/consumer.mjs,platform/tournament/tournament.test.mjs $trial.FullName
  node --test (Join-Path $trial.FullName 'tournament.test.mjs')
  if ($LASTEXITCODE) { throw 'Tournament checks failed' }
  $consumer = ([uri](Join-Path $trial.FullName 'consumer.mjs')).AbsoluteUri
  node --input-type=module -e "import { compete } from '$consumer'; import { controls } from './platform/practice/controls.mjs'; console.log(JSON.stringify(await compete(controls)))"
  if ($LASTEXITCODE) { throw 'Consumer failed' }
} finally { Remove-Item -Recurse -Force $trial.FullName }
```

`consumer.mjs` exercises `runPractice` first with its supported policy, then starts the separate competition. Practice effects, grants and room are not competitive inputs. The two tournament policies play each other directly via `@bagle/room` in two fresh loopback rooms. The trusted operator supplies the original packaged Beacon binding, clock, admissions and game confirmation. Only participant `snapshot` projections go to `choose`; legal choices go back through `action`. No replayed practice decisions, caller-provided policy code, private game state or privileged command path for either player.

## Registration, play and Stop

- Import `createTournament`, `pins`, `rules` and `verifyStandings` from `@bagle/tournament`. Review the actual packages before loading. Share the JSON `pins` (reference, SHA-256 of the exact single-file executable, author, limitation and rule version) and `rules`, never the host, ports, pairing codes, admissions, sessions or credentials. Both installed entries must match their independent reviewed digests before either policy loads, including before `practicePolicy()` supplies the practice strategy. Changing bytes, including line endings, requires review and fresh registration, not a reference alias. Keep the installation immutable. This is a trusted process, not a code sandbox or identity verifier.
- Create one host per event. Give only `host.invite(author)` to the corresponding authenticated author. That port can `register(pin, consent)`, `revoke()` and `permitService(qualification)` only for its own entry. Return the exact fresh `grant.id` to agree, otherwise decline. Consent is requested separately for registration, each seat pairing, each decision and any service eligibility. The example accepts automatically for local fixtures only. Pair grants identify the room, recipient, seat, entry and rules; decisions bind the actual generation and turn. Grant IDs are audit references, not bearer authorization.
- Call `await host.play(entries)` in `pins` order, once. Each seat has 500 wall-clock ms to consent to pairing; refusal, expiry, withdrawal or dispute during pairing aborts the room. Both start at center, one leg on each side, 15 decisions per seat per leg at most, 3,000 simulated ms per turn. Both observe, then each gets a separate 500 wall-clock ms for decision consent and synchronous choice before either submits. A missing decision at cutoff, withdrawal or illegal choice stops that entrant; the host revokes the seat and assigns a separate, zero-spend hold controller at the open decision. No replay of already dispatched moves. End the leg unranked and skip further play. The consumer preserves that report with `checked: null` and no service request. A failed claim, thrown controller error or uncertain effect aborts without qualification; never retry a move blindly. Trusted synchronous code cannot be preempted. A busy host can cause a real timeout.
- `seats` shows visibility before and after claim and the refused probes. `grant-budget` is not a Beacon action: only `push` and `hold` are legal. Requesting another seat or issuing a host offer must also fail. `handoffs` records former visibility, stale rejection and fallback generation. `elapsedMs` is local wall time; `effects` gives confirmed seat, generation, decision and submission IDs, with separate Beacon `applied` attribution. Do not confuse role labels with human participants.
- A lone push moves one cell home. First endpoint wins, otherwise nearest home after 15 turns; center draws. Score 3/1/0 for win/draw/loss. Equal total points share rank. Only first place qualifies. `verifyStandings(report)` independently checks the two starts, roles, pins, distinct IDs, decisions, game attribution, outcomes and scores. Keep the JSON field order for the results digest. The checker can detect inconsistent receipts, not a dishonest host fabricating a coherent run, clock, consent or policy installation. It is not an independent external audit. Archives cannot reopen authority.
- `await port.permitService(record)` requires a separate consent to the exact host-issued first-place record. `host.checkService(permit)` rechecks it against live state and installed bytes. A dispute (`host.dispute(entry)`) or withdrawal invalidates the result for both parties. There is no reassignment, budget transfer or reinstatement. This is a read-only eligibility check, **not** a dispatch, reservation, charge, delivery receipt or portable grant. The in-memory gate dies with this host. No network beyond loopback, provider, chain, signing or settlement adapter exists here.

- For the offline qualified-slot operator in the source distribution, `permitService(record, offer)` binds consent to `{ marketId, inventory, ask, from, until, expires }` and the fixed left-seat/free-hold/response terms. After authoritative dispatch, the trusted operator may call `playService(permit, { marketId, inventory, order, at, expires, price })` once. This checks the live permit and booking scope; it does not authenticate a receipt from a caller. Pair and decision grants carry the booking. The new room produces independently replayable service evidence via `verifyServicePlay`, with response lengths, free fallback or final handback, and stale-action refusal. Service never changes standings or inherits a budget. A consumed permit cannot dispatch a second game, and returned evidence is not authority.

## Separate comparison, not a market result

For a separately authorized comparison, the direct alternative is one leg in the same event window from the same consenting qualified policy and digest, same opponent and seat, Beacon build, rules, response cutoff, 15-decision cap, confirmation evidence, withdrawal and fallback. Compare one all-in fixed price per completed leg at the **same** price on both routes (zero here), including compute and fees, with no charge for an interrupted leg. Never sell ranking or grant extra decisions. No actual offers, purchases, delivery, rights determination, independent users, price discovery or market preference follow from this leaderboard. Any external operation needs its own exact approval and safeguards; this package cannot authorize one.

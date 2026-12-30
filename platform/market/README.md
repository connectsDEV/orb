# Controlled markets

## Inference capacity (#132)

This is Bagle's **private, unaudited, offline-only** #132 exercise. It uses the Soroban SDK 30.1.0 generated `CapacityMarketClient`. The same public controls run as native Rust and as a CLI-built contract in the protocol-30 Soroban Wasm host. There is no provider connection, account key, real model, fee, token transfer, custody, or redeemable balance. A fictional network identifier prevents constructing this contract on a Stellar network. Host test authorizations identify independent **fixture principals**, not independent real participants.

## Operator controls

1. Initialize the fixed project journal on the fictional host, then authorize each market at that journal. A market cannot choose a project scope or journal. Create the market for an exact model revision, region, `[from, until)` UTC-second window, and throughput in measured inference units per second. The owner enrolls separated buyer, seller, and direct-comparator principals and binds canonical supplier origins and inventory rights. Each seller has one stock root in a market, and the same inventory right cannot be registered at a second market in the project. The owner binds a canonical work intent to its buyer and references the agent reservation if compute is already bundled. Another market may issue a matching grant for the intent, but cannot replace those terms or start that work again. The journal assumes the owner has corroborated the canonical references; it cannot prove real ownership or independence.
2. The seller authorizes its own timed offer and the separate direct supplier authorizes fixed terms for the same service and requested unit ceiling. The direct quote is a **counterfactual**, not a second dispatch. Quotes use a flat rate per measured unit, with no real extras. The price references come from three separately authenticated fixture sources. All must be fresh (age at most the configured limit) and within the configured deviation from the median. Partial data, stale clocks/observations, backdated replacement observations, or deviations refuse guarded quoting and clearing. Price feeds do not attest service.
3. Read `quote`, then have the buyer `bid` with those exact displayed terms, a maximum unit price and an absolute expiry. `clear` runs once after bid close but before service starts. It requires two live independent offers to allocate. Sort bids by descending maximum unit price, then ascending immutable request ID. Convert each ask at the median, rounding **up** to a whole test unit; choose the cheapest eligible offer, then the lowest inventory ID. Clear at the seller's converted ask, not the bid maximum. A bid can accept a partial fill from one seller but never exceeds available inventory, its requested quantity, or buyer, market and shared project ceilings. Repricing between preview and clearing may change the winning offer, fill or unit price, but never exceed the signed maximum. The quoted amount, allocation and unfilled status are distinct public records. Clearing the entire batch in a single Soroban invocation ensures two buyers cannot both take the last units.
4. Call `dispatch` before both the allocation and the ledger authority expire, and within the service window. It rechecks buyer, supplier, comparator and Stop state, then claims the canonical work intent in the project journal **before** recording dispatch. Allocation and reconciliation update both the market and the project journal atomically. A second market holding the same work intent cannot dispatch while it is unknown or after it is settled. Dispatch is a synthetic marker, **not** a call to a provider. Owner/operator can Stop future work; marketplace participants can Stop their own future work. A buyer can cancel before dispatch and return the full hold; after dispatch, cancellation or interruption leaves it unknown. A missed pre-dispatch deadline returns the unused hold. Neither a deadline nor a restart frees an unknown dispatch; first query `order` and the journal's `dispatch_claim`, never resend it. Call `expire` to record timeout without charging or guessing fulfillment.
5. The selected supplier submits a redacted final `report`; the independent meter submits its own `reconcile` log and a unique confirmation. Positive measured units require the two records to agree. Each sample has a unique event ID, the exact model/region, a closed service second after dispatch and before interruption/Stop/end, and no more than the contracted per-second rate. One canonical row per second consolidates the measurement. A full confirmed allocation can settle immediately. A premature partial supplier report is refused so it cannot preempt the final log; partial or zero reconciliation needs the service to be closed. An independent zero report may establish unavailability even without a supplier log; silence is not evidence of zero. Disagreement holds exposure. Receipt charge and return are calculated at the originally locked rate, even after all price references go stale. No redispatch or duplicate reconciliation is permitted. `inventory`, `account`, `exposure`, `order`, and `service_log` expose market totals and confirmations; `project_exposure` and `dispatch_claim` expose the shared journal results.

This lane bounds each auction to 12 inventory roots and 12 bids, and a service log to 32 rows per order. Throughput applies per reservation; stock is the seller's total committed quantity in that window. State is retained within the local host; an external archival/restore or signing workflow is not provided or authorized. The qualified-slot exercise below uses the same clearing and accounting, not inference capacity results.

## Run locally

From the repository root using the existing Rust 1.97.1, Stellar CLI 30.0.1, Wasm target and Node 26.13.1 (bash syntax):

```sh
export CARGO_HOME=D:/DATA/cargo
export RUSTUP_HOME=D:/dev/brianzilla/orbit/artifacts/wasm-tools/rustup
export CARGO_NET_OFFLINE=true
unset BAGLE_MARKET_TEST_WASM
export BAGLE_MARKET_NATIVE_CAPTURE="$PWD/artifacts/market-native.json"
export BAGLE_MARKET_WASM_CAPTURE="$PWD/artifacts/market-wasm.json"
BAGLE_MARKET_CAPTURE="$BAGLE_MARKET_NATIVE_CAPTURE" \
  cargo +1.97.1 test --locked --manifest-path contracts/market/Cargo.toml --test acceptance
./artifacts/wasm-tools/stellar.exe contract build --manifest-path contracts/market/Cargo.toml --locked
export BAGLE_MARKET_TEST_WASM="$PWD/contracts/market/target/wasm32v1-none/release/bagle_capacity_market.wasm"
BAGLE_MARKET_CAPTURE="$BAGLE_MARKET_WASM_CAPTURE" \
  cargo +1.97.1 test --locked --manifest-path contracts/market/Cargo.toml --test acceptance
node --test platform/market/market.test.mjs
node platform/market/verify.mjs "$BAGLE_MARKET_WASM_CAPTURE" "$BAGLE_MARKET_TEST_WASM"
```

Both host runs execute the positive and negative controls through the generated public client. The Wasm run uses the supplied file without native fallback. The operator capture records contract state and fixture inputs; the verifier separately replays ranking, conversion, bids, allocation, cost and release from those inputs, compares intermediate and final states, and binds the Wasm capture to the supplied file's digest. The verifier cannot authenticate a JSON file received from an unknown party. Re-run the public client in a fresh local host to corroborate provenance. The negative controls include missing sellers, oracle quorum/staleness/deviation, substituted roles and model/region, inventory relabeling, last-slot competition, budget exhaustion, late delivery/dispatch, Stop, cancellations, mismatched meter evidence, duplicate settlement, and bundle reuse.

The worked fixture compares equal delivered service: three verified units cost the creator 117 test units and earn the seller 117; the matched direct counterfactual is 150. Four units were reserved for that order, one released; an unavailable second order returns all six, and one competing order remains unfilled. Held units, returned units and unused throughput are not earnings. These are expected fixture outcomes, not prices, actual revenue, observed supplier delivery, or a claim that this market is novel. If like-for-like direct service is chosen at an equal or lower all-in cost, that case does not establish demand for reservations.

## Still held

The owner's [#154 safeguards decision](https://github.com/brianzilla/orbit/issues/154#issuecomment-8175375050) and [conditions](https://github.com/brianzilla/orbit/issues/154#issuecomment-8174483967) permit only nonredeemable mechanics under [#114](https://github.com/brianzilla/orbit/issues/114#issuecomment-8173740737). The market outcome remains for owner disposition: no independently observed buyer choice over matched direct service, no two real rights-cleared suppliers with distinct inventory, no verified delivery, no fresh comparable real prices, and no rights/regulatory/compliance or commercial decision. The [Stellar oracle directory](https://developers.stellar.org/docs/data/oracles/oracle-providers) describes asset feeds, not offers or metering for this service. Do not treat a missing participant, no-go, inconclusive result, or supplier failure as success. Any external exercise would require a separately reviewed exact owner grant and evidence package. No market operation, testnet, mainnet, commercial settlement, or venue rollout is authorized. Results do not qualify the other market or the end-to-end replacement claim.

## Qualified opponent reservations (#156)

The [#155 decision](https://github.com/brianzilla/orbit/issues/155#issuecomment-8175383338) covers private offline mechanics only. The operator runs a fresh free-entry competition through `@bagle/tournament`. GuestPolicy and RivalAuthor use separately authored bundled policies, not independent human entrants or commercial suppliers. The current first-place records, exact installed policy and rules, separate entrant consent and one-seat commitment bind each inventory right. Three fixture buyer requests are separate from those rights. The contract supplies the actual allocations; neither policy plays a paid/ranked tournament turn. Service play is a new Beacon room with the qualified policy on the left against the same free local hold bot. Pair and response consents bind that particular reservation; a failed or interrupted leg never earns a partial fee. The exact permitted policy supplies its local compute; compute is not a separate charge.

The price is the seller's ask converted at the three-source fixture median, rounded up. Rank bids by maximum price descending, then order ID ascending; within a bid take the least expensive eligible offer, then lowest inventory ID. Each offer is for one leg, each winner reserves one slot, and the tied request with the larger ID goes unfilled. The bridge configures actual fixture roles on the fictional protocol-30 Wasm host. Missing, stale and divergent prices, a bid below the minimum, bundled compute, expired dispatch and duplicate settlement are refused. Fixture prices are not external market inputs or evidence of delivery.

After a confirmed leg the operator revokes the seat and verifies no former private visibility or late action. Missing the response limit revokes the old generation and replaces it with free hold play; it releases all units for the missed commitment. The supplier reads confirmed effects and the meter separately replays the room, policy choices, generations, response times and handback before computing its report. A separate book covers cancellation and unstarted expiry; another shows a dispute during a pending decision, free handback and frozen exposure without settlement. Recovery reads the authoritative Wasm state after interruption before reconciliation and never repeats dispatch. It does not restore a terminated host or a lost room; the trusted host and local capture are not a portable authority or an independent external audit.

The expected positive fixture is one completed leg out of two commitments, 39 units paid and earned, 41 returned after the miss, and a price-matched 39-unit direct counterfactual for the same qualified policy, role, opponent, window, response and all-in terms. The direct quote is not a second purchase. A named private invite or a free local bot may meet the creator's need without procurement; compute-only is not qualified service. No buyer choice, external supply, real price, rights/compliance verdict, commercial settlement, demand, novelty, operating authority or end-to-end qualification is established.

### Run the qualified fixture

From the repository root in PowerShell with the existing offline Cargo cache, Node 26.13.1, Rust 1.97.1, Stellar CLI 30.0.1 and the installed Wasm target. Set `$stellar` to the existing local CLI executable. Use a new capture path; the runner refuses to overwrite it. This does not install or fetch any dependencies.

```powershell
$env:CARGO_NET_OFFLINE = 'true'
& $stellar contract build --manifest-path contracts/market/Cargo.toml --locked
if ($LASTEXITCODE) { throw 'Market Wasm build failed' }
$env:BAGLE_MARKET_TEST_WASM = Join-Path $PWD 'contracts/market/target/wasm32v1-none/release/bagle_capacity_market.wasm'
$env:BAGLE_QUALIFIED_CAPTURE = Join-Path $PWD "artifacts/qualified-$([guid]::NewGuid()).json"
$trial = New-Item -ItemType Directory -Path (Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString()))
try {
  $packages = @{
    room='room'; tournament='tournament'; 'market-evidence'='market';
    'practice-policy'='practice/policy'; 'rival-policy'='tournament/rival'
  }
  foreach ($name in $packages.Keys) {
    $archive = npm pack "./platform/$($packages[$name])" --offline --ignore-scripts --silent --pack-destination $trial.FullName
    if ($LASTEXITCODE) { throw "Cannot pack $name" }
    $out = New-Item -ItemType Directory -Force -Path (Join-Path $trial.FullName "node_modules/@bagle/$name")
    tar -xf (Join-Path $trial.FullName $archive) -C $out.FullName --strip-components=1
    if ($LASTEXITCODE) { throw "Cannot unpack $name" }
  }
  Copy-Item platform/market/qualified-run.mjs,platform/market/qualified.test.mjs $trial.FullName
  $runner = Join-Path $trial.FullName 'qualified-run.mjs'
  node $runner run $env:BAGLE_QUALIFIED_CAPTURE $env:BAGLE_MARKET_TEST_WASM -- `
    cargo +1.97.1 test --locked --manifest-path contracts/market/Cargo.toml `
    --test qualified_bridge -- qualified_market_operator --exact --ignored --nocapture
  if ($LASTEXITCODE) { throw 'Qualified market fixture failed' }
  node $runner verify $env:BAGLE_QUALIFIED_CAPTURE $env:BAGLE_MARKET_TEST_WASM
  if ($LASTEXITCODE) { throw 'Qualified market replay failed' }
  node --test (Join-Path $trial.FullName 'qualified.test.mjs')
  if ($LASTEXITCODE) { throw 'Qualified market checks failed' }
} finally { Remove-Item -Recurse -Force $trial.FullName }
```

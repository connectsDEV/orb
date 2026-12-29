# Private treasury operator

`@bagle/treasury` is a Node-only interface for the **offline `reserve-test` sponsor treasury**. It has three separate synthetic lanes: CCTP V2 (Arc → Stellar test USDC), LayerZero OFT V2 (Stellar → Sepolia dedicated test pair), and Axelar ITS (Stellar → Sepolia dedicated same-ID test token). No fallback rail, asset conversion, network access, signing, keys, or real spend. Synthetic dispatch is a durable journal entry, not a transaction. It does not qualify any live route or any other treasury job.

For a controlled burn or OFT quote, publish through `observeCctpReserve` from `@bagle/treasury/cctp` or `observeOftPreflight` from `@bagle/treasury/oft`. A published refusal fences reservations for that lane until a strictly newer valid observation. A delayed, older review cannot supersede newer evidence. An OFT call rejected for an unrecognized lane or direction publishes nothing. Deployment identities, channel settings and delivery still require independent verification.

## Set up a controlled run

Use one protected SQLite file for the project and all of its lanes, including across restarts and operator processes. The journal and role mapping belong to a trusted offline host, not the agent. Use Node 26.13.1 or newer.

```js
import { ARTIFACT, EXERCISE, PROJECT, openTreasury, routes, treasuryRoles } from '@bagle/treasury';

// In an offline host only: map each authenticated fixture participant to a distinct object.
const principals = Object.fromEntries(treasuryRoles.map(role => [role, Object.freeze({})]));
const treasury = openTreasury({ path: './reserve-test.db', principals, clock: Date.now });
```

Expose `propose` alone to the proposing agent, injecting the proposer principal at the host boundary. Expose different controls to the owner, sponsor, recipient, operator, observer, per-network asset and fee signers, and auditor. Labels, text instructions and proposal identifiers are not grants. The objects represent pre-established fixture identities, not authentication for untrusted JavaScript in the same process.

1. An independent observer supplies `observe(observer, snapshot)`. Use `project: PROJECT`, a stable `obligation` ID for the underlying need, `lane` (`cctp`, `oft`, `its`), and `direction` (`forward` initially). The `source`, `target` and `route` match the corresponding exported `routes[lane]` endpoints and directional bindings exactly. For reverse, swap source and target. Supply `at` and `dueAt` as integer milliseconds and `ready` as a boolean. Use `purpose: 'reserve'` or `'rebalance'`, with `uncovered: '0'`; use `'verified-obligation'` with one target-local unit of independently verified, not-yet-funded need. The reverse purpose is `'return'`. `sourceAvailable` and `targetAvailable` are exact integer strings of spendable local asset subunits after other obligations. `fees` is an action-to-maximum-subunit map. `feeBalances` maps the independent `fixture-<lane>-<network>-fee-purse` to its available native units for each charged chain (except forward Arc, where native gas shares the source USDC balance). Rebalancing and returns require independently observed surplus above the source floor. Unknown or unavailable route prerequisites must be reported as `ready: false`.
2. `propose(proposer, { obligation, lane, direction })` returns an abstention or a plan ID and a durable operation ID. A covered reserve abstains. Reserve target and source floor are two whole units; a proposal funds exactly one uncovered unit. Nonrepresentable amounts aren't rounded. The source must still cover its floor after principal and quoted fees. A quote, balance or recipient observation older than 60 seconds cannot authorize dispatch.
3. The owner calls `grant(owner, { id, project: PROJECT, exercise: EXERCISE, artifact: ARTIFACT, planId, issuedAt, expiresAt, fixtureEndsAt })`. `issuedAt` records when the owner issues the grant. Expiry can be no later than 15 minutes from issuance, fixture end, or the proposal's due time. Each exact sponsor, recipient, source asset signer and applicable network fee signer calls `consent(principal, id, planId)` separately. They may call `withdraw(principal, id, planId)` before dispatch; withdrawn consent cannot be reinstated on that grant. Other exercises and other proposals cannot authorize this one.
4. Only `reserve(operator, planId, id)` and then `dispatch(operator, planId, id)` commit a synthetic dispatch. `stop(ownerOrOperator)` durably fences new dispatches, including after reservation or restart. `cancel(operator, operation, direction)` releases a never-dispatched reservation and does not recycle its operation. Only one initial debit and at most one separately approved reverse are available per fixture lane. Debits in a lane must be at least 24 hours apart. Returns use the original operation ID, need independently reconciled credit, and cost gross principal and fees; no automatic renewal or resend. Unresolved delivery continues to block new reservations after expiry, Stop and restart.

Owner review and dispatch both require current evidence. A newer observation on the same lane supersedes the older one even if it names a different obligation. Conflicting observations at the same time block both directions until a strictly newer observation arrives. The proposer abstains when the lane's debit rate or gross budget would be exceeded. A participant can still withdraw consent for an undispatched grant after the proposal has been superseded.

| Lane | One principal unit (source → target) | Quoted fees |
|---|---|---|
| CCTP | 1,000,000 USDC subunits → 10,000,000 SAC subunits | Source `arc-approval`/`arc-execution` at most 10¹⁶ native units each, or reverse source `stellar-approval`/`stellar-execution` at most 1,000,000 stroops each. Destination `*-execution` uses its corresponding cap. Protocol fee zero. |
| OFT | 10,000,000 Stellar local → 10¹⁸ Sepolia local (1,000,000 shared units) | Source `*-messaging` and source and destination `*-execution`: 1,000,000 stroops per Stellar action and 10¹⁵ wei per Sepolia action. Token and ZRO fees zero. |
| ITS | 10,000,000 exact subunits → 10,000,000 exact subunits | Source `*-relay` and source and destination `*-execution`, same native caps as OFT. Principal fee zero. |

All permitted fee actions must appear in `fees`, even if an approval has a zero maximum. Maximum gross principal is two units per lane. Gross project fees are capped at 12,000,000 stroops, 4×10¹⁶ Arc native units and 8×10¹⁵ Sepolia wei, with tighter action and lane limits. A failed action's independently observed fees count; unknown fees retain their reservation. The ceilings are not prices, and actual exposure is zero.

## Independently reconcile

The CLI checks the file against the latest published independent observation as well as the operator's applied result; evidence that contradicts either is invalid.

Give an auditor read access to the journal and a separately obtained controlled evidence file. The file must contain `{ dispatch, observedAt, source, packet, destination, fees }` for one dispatch. The simulated envelope returned from dispatch provides expected coordinates, **not proof of any effect**. The observed data must come from the independent fixture, not be reconstructed from approval data.

- `source` and (if execution was attempted) `destination` provide `operation`, `transaction`, `message`, `network`, `epoch`, `account`, `asset`, `final`, `before`, `after`, and `spendable`. The booleans assert finality and an effective debit or usable credit respectively. Arc balance observations use native 18-decimal units; Arc asset principal is still reported at six decimals. A destination that was not attempted is `null`.
- `packet` provides `id`, `state`, `sourceTransaction`, `destinationTransaction`, `route`, `consumed`, `attested`, and `raw`. States are `pending`, `delivered`, `destination-failed`, and `source-rejected` (final source failure, not a missing receipt). Absent coordinates are `null`. Only delivered packets are consumed. The CCTP attestation observation is a boolean, required true for attempted destination execution; on other rails or a definitively rejected source it is `null`. CCTP inbound uses the original 464-byte lowercase hex message; other legs and rejected sources use `null`. Optional decoded CCTP metadata is ignored: exact raw forwarder bindings and the approved recipient hook must match. A reverted CCTP forward is not a partial mint or spendable credit.
- `fees` maps each approved action to `{ network, epoch, payer, transaction, dispatch, amount, final }`. Include observed zero charges. A per-action overcharge fails verification even if the leg total fits. A payment to the same account from another operation cannot substitute for its linked message, debit, fees and spendable credit.

```sh
bagle-treasury-reconcile ./reserve-test.db OPERATION forward independent-evidence.json
# From a checkout: node platform/treasury/reconcile.mjs ./reserve-test.db OPERATION forward independent-evidence.json
```

The CLI opens SQLite **read-only** and checks effects rather than reporting operator status. It emits a JSON report on valid evidence: exit `0` for credited or definitively not applied (check `status`), `2` for held, and `1` for invalid or missing evidence. It never releases exposure. To attach the result in the operator interface, the independent observer publishes the evidence using `recordSettlement(observer, operation, direction, evidence)`. This returns an observation ID but does not change exposure. The auditor can read and independently check it with `audit(auditor, operation, direction, observationId)`; only the operator can apply it via `reconcile(operator, operation, direction, observationId)`, including after Stop. Timeout, a quote, attestation alone, or an unrelated deposit do not clear unknown exposure. Source-final but uncredited funds stay held; the only other debit supported is an independently approved reverse of reconciled funds. No top-up, re-attestation, retransmission or live return is provided here.

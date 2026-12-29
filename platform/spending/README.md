# Spending policy — unaudited offline experiment

`@bagle/spending-policy` is a private Node operator interface for issue #117. It creates exact, single-use **fixture plans**, not funded transactions. The separate `bagle-spending-policy` Soroban smart account independently enforces spending limits in the account authorization path. No provider, real account, transaction signatures, fees, or external spend is used. This is not an alternative to the v1 campaign or cumulative channel authorization interfaces: Stop does not revoke an already signed voucher or erase an issued obligation.

## Operator interface

1. Open `openSpendingPolicy({ path, policy, approvedDigest }, principals, clock)`. The trusted host supplies one durable SQLite book per policy, shared by all adapters, and a trusted clock returning `{ at, ledger }` (integer Unix seconds and ledger sequence). The operator verifies the pinned configuration against `spendingPolicyDigest(policy)`; the digest binds the approval, it does not authenticate its issuer. The host supplies distinct authenticated principal objects, not role names from a request. Only `SOURCE` (`synthetic-offline-unaudited`) and `OFFLINE_NETWORK_ID` are supported.
2. Bind each request to the controller's `scope`, current `revision`, unique `obligation` and `nonce`, its expiry in time and ledgers, and the exact transfer, transaction source, fee payer, resource fee and inclusion fee. Invoke the allowed asset's `transfer` directly, from the policy account to the allowed merchant, with no child invocations. Amounts and fees are unsigned decimal strings in the fixture's asset base units and stroops respectively; ledger and time bounds are exclusive.
3. Record `consent(player, request)`, `approveFee(feePayer, request)` and `approveTransaction(transactionSigner, request)` independently. Passkey consent is represented by the trusted fixture player principal; this package does not verify a WebAuthn assertion. Limited fee approval approves only the pinned fee payer and both declared fee components. It does not pay a fee or grant spending authority. Transaction-source approval is separate and is not a transaction signature.
4. `reserve(operator, request)` claims the obligation and capacity atomically. `authorize(signer, request)` rechecks authority and capacity, then returns the exact public Soroban relay entry and the matching permit for the pinned policy account. A permit is not a signature or a dispatch result. No fee-bump envelope, signing or submission interface is provided.
5. A released fixture plan is durably **unknown** until the independent auditor uses `reconcile(auditor, { obligation, binding, outcome, evidence })`. `outcome` is `applied` or `not-applied`; `evidence` is a unique bound fixture observation digest supplied by the auditor. Neither result releases an issued amount or authorizes another attempt of the same obligation. No blind retry or new authorization is allowed while exposure is unknown. `snapshot` exposes the book's retained exposure and limits to the operator, sponsor, administrator or auditor.
6. Use `stop` (operator, administrator or sponsor), `revoke` (administrator) or `withdraw` (player) to permanently fence new approvals and reservations without hiding already issued amounts. On the smart account, administrator-authorized `stop` and `revoke` also prevent unused Soroban permits from authorizing new transfers. These controls cannot roll back an applied transfer or retract any separate v1 channel authorization.

## Test a virtual passkey

The trusted host can wrap the **player consent** capability with `playerConsent({origin, credentialId, publicKey, userHandle}, request => book.consent(player, request))`. Pin the synthetic holder’s base64url ES256 public SPKI and IDs during private test setup. Never accept a new credential from an assertion. `challenge(intent)` retains one exact request for 60 seconds and invalidates the previous challenge. `confirm(assertion)` consumes the challenge even on refusal. It verifies localhost origin, relying party, user presence and verification, challenge and signature. It can record only consent; the fee payer, transaction source, account and operator checks still apply.

For the isolated test only, fork `consent-fixture.mjs` over Node IPC. Provide a fresh browser context with a software CTAP2 virtual authenticator (resident key, user verification, user present and verified). Open the returned `origin` with `/#` and its private `ticket` as a fragment, never log it. Click **Run virtual consent and withdrawal**. Check that a changed intent, exact expiry, replay and dispatch after withdrawal are denied; then remove the authenticator, close the isolated context and disconnect IPC. Do not point a personal authenticator at this fixture. Enrollment is local bootstrap, not identity verification or attestation. The fixture never signs a transaction or uses an account credential.

## Account and budget changes

The account signer uses Soroban authority to approve an exact permit on the account. The Soroban host computes the actual authorization preimage hash, while the account checks the allowed network, exact matching invocation context, policy revision, nonce, obligation claim, expiry, Stop/revocation and live capacity at consumption. The offline operator encodes Stellar address-bound V2 credentials. The public relay selector is not a secret; it cannot widen the permit. An authorized transfer and its account debit succeed or roll back together. Fees are constrained by the offline operator, not inferred from Soroban's account callback.

The total limit is cumulative, the daily limit is the immediately preceding 86,400 seconds (including the current transfer), and at most 64 authorizations can consume that rolling window. Time moving backwards does not reset capacity. Synthetic fee exposure has separate per-request resource/inclusion and cumulative fee ceilings. Immutable initial sponsor ceilings bound every later change.

`proposeBudget(administrator, { total, daily, expiresAt })` records a binding to the account, scope, active policy digest and next revision, but leaves the active budget unchanged. `approveBudget(coApprover, proposal)` requires the separate fixture principal and the exact live proposal. The smart account mirrors this separation with separately authorized `propose_budget` and `apply_budget` calls. After activation the next spending decision uses the updated budget, prior-revision pending authority cannot be used, and already consumed exposure still counts. This is ordinary separate authority, **not ML-DSA or hybrid protection**. Issue #120 owns cryptographic co-approval and protection against bypass through rotation, recovery or upgrades. Issue #141 owns any separately authorized testnet exercise. No account keys are given to games, rooms, coding agents or player agents.

## Local verification

With the existing locked `tools/stellar` SDK and approved local Rust 1.97.1, Soroban SDK 30.1.0 and Stellar CLI 30.0.1, run from the repository root (Bash):

```sh
export CARGO_HOME=D:/DATA/cargo
export RUSTUP_HOME=D:/dev/brianzilla/orbit/artifacts/wasm-tools/rustup
export CARGO_NET_OFFLINE=true
node --test platform/spending/spending.test.mjs
cargo +1.97.1 test --locked --manifest-path contracts/policy/Cargo.toml
./artifacts/wasm-tools/stellar.exe contract build --manifest-path contracts/policy/Cargo.toml --locked
BAGLE_POLICY_TEST_WASM="$PWD/contracts/policy/target/wasm32v1-none/release/bagle_spending_policy.wasm" \
  cargo +1.97.1 test --locked --manifest-path contracts/policy/Cargo.toml
```

The native and Wasm-backed checks consume the public Node operator output in the Soroban host and verify the merchant balance of a local Stellar asset contract. Fixture principals use SDK test authorization for setup and the two administrative actions; the transfer itself exercises the real account callback and a host-computed authorization payload, without signing or using a network.

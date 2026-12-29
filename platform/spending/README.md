# Spending policy — unaudited offline experiment

`@bagle/spending-policy` is a private Node operator interface for issues #117 and #120. It creates exact, single-use **fixture plans**, not funded transactions. The separate `bagle-spending-policy` Soroban smart account independently enforces spending limits in the account authorization path. No provider, real account, transaction signatures, fees, or external spend is used. This is not an alternative to the v1 campaign or cumulative channel authorization interfaces: Stop does not revoke an already signed voucher or erase an issued obligation.

## Operator interface

1. Provision one authoritative durable SQLite registry with `openSpendingRegistry(path)` and share it across adapters and sponsoring accounts. The trusted host pins each approved configuration with `spendingPolicyDigest(registry.id, policy)` and opens `registry.openPolicy({ policy, approvedDigest }, principals, clock)`. The digest binds the approval to the registry; it does not authenticate the issuer. Preserve the registry at its original path across restart; a fresh registry cannot accept its approvals, a copy at another path is refused, and in-memory registries are not supported. Do not roll back the registry to an older backup or mint fresh approvals to replace its obligations. The host supplies distinct authenticated principal objects, not role names from a request, and a trusted clock returning `{ at, ledger }` (integer Unix seconds and ledger sequence). Only `SOURCE` (`synthetic-offline-unaudited`) and `OFFLINE_NETWORK_ID` are supported.
2. Bind each request to the controller's `scope`, current `revision`, unique `obligation` and `nonce`, its expiry in time and ledgers, and the exact transfer, transaction source, fee payer, resource fee and inclusion fee. Invoke the allowed asset's `transfer` directly, from the policy account to the allowed merchant, with no child invocations. Amounts and fees are unsigned decimal strings in the fixture's asset base units and stroops respectively; ledger and time bounds are exclusive.
3. Record `consent(player, request)`, `approveFee(feePayer, request)` and `approveTransaction(transactionSigner, request)` independently. The base operator accepts consent from the trusted player principal; the optional virtual-passkey flow below verifies an assertion before calling it. Limited fee approval approves only the pinned fee payer and both declared fee components. It does not pay a fee or grant spending authority. Transaction-source approval is separate and is not a transaction signature.
4. `reserve(operator, request)` atomically reserves capacity in that policy and claims the project/build obligation across all its sponsoring accounts in the registry. A reservation permanently claims that obligation even if its unused capacity later expires or is voided; independent projects are not affected. `authorize(signer, request)` rechecks current time, authority and capacity after acquiring the writer lock, then returns the exact public Soroban relay entry and the matching permit for the pinned policy account. A permit is not a signature or a dispatch result. No fee-bump envelope, signing or submission interface is provided.
5. A released fixture plan is durably **unknown** until the independent auditor uses `reconcile(auditor, { obligation, binding, outcome, evidence })`. `outcome` is `applied` or `not-applied`; `evidence` is a unique bound fixture observation digest supplied by the auditor. Neither result releases an issued amount or authorizes another attempt of the same obligation. No blind retry or new authorization is allowed while exposure is unknown. `snapshot` exposes the book's retained exposure and limits to the operator, sponsor, administrator or auditor.
6. Use `stop` (operator, administrator or sponsor), `revoke` (administrator) or `withdraw` (player) to permanently fence new approvals and reservations without hiding already issued amounts. On the smart account, administrator-authorized `stop` and `revoke` also prevent unused Soroban permits from authorizing new transfers. These controls cannot roll back an applied transfer or retract any separate v1 channel authorization.

## Test a virtual passkey

The trusted host can wrap the **player consent** capability with `playerConsent({origin, credentialId, publicKey, userHandle}, request => book.consent(player, request))`. Pin the synthetic holder’s base64url ES256 public SPKI and IDs during private test setup. Never accept a new credential from an assertion. `challenge(intent)` retains one exact request for 60 seconds and invalidates the previous challenge. `confirm(assertion)` consumes the challenge even on refusal. It verifies localhost origin, relying party, user presence and verification, challenge and signature. It can record only consent; the fee payer, transaction source, account and operator checks still apply.

For the isolated test only, fork `consent-fixture.mjs` over Node IPC. Provide a fresh browser context with a software CTAP2 virtual authenticator (resident key, user verification, user present and verified). Open the returned `origin` with `/#` and its private `ticket` as a fragment, never log it. Click **Run virtual consent and withdrawal**. Check that a changed intent, exact expiry, replay and dispatch after withdrawal are denied; then remove the authenticator, close the isolated context and disconnect IPC. Do not point a personal authenticator at this fixture. Enrollment is local bootstrap, not identity verification or attestation. The fixture never signs a transaction or uses an account credential.

## Account and budget changes

The account signer uses Soroban authority to approve an exact permit on the account. The Soroban host computes the actual authorization preimage hash, while the account checks the allowed network, exact matching invocation context, policy revision, nonce, obligation claim, expiry, Stop/revocation and live capacity at consumption. The offline operator encodes Stellar address-bound V2 credentials. The public relay selector is not a secret; it cannot widen the permit. An authorized transfer and its account debit succeed or roll back together. Fees are constrained by the offline operator, not inferred from Soroban's account callback.

The total limit is cumulative, the daily limit is the immediately preceding 86,400 seconds (including the current transfer), and at most 64 authorizations can consume that rolling window. Time moving backwards does not reset capacity. Synthetic fee exposure has separate per-request resource/inclusion and cumulative fee ceilings. Immutable initial sponsor ceilings bound every later change.

Existing **non-hybrid** fixtures retain `proposeBudget(administrator, { total, daily, expiresAt })`, `approveBudget(coApprover, proposal)`, and the account's separately authorized `propose_budget` and `apply_budget`. This is ordinary separate authority, not ML-DSA. A hybrid fixture refuses those entry points; it cannot switch modes.

### Hybrid budget and key changes

1. Pin a raw FIPS 204 ML-DSA-65 public key as `policy.hybridPublicKey` (1952 bytes, lowercase hex) in the operator's initial approval. Give the account constructor the corresponding `hybrid_key` bytes and the operator's hybrid `scope`; use the same sponsored terms and **the actual offline fixture network and account**. Register the policy account as direct Wasm, not an external executable reference or a fleet member. The operator's `registryPolicyDigest` continues to pin genesis configuration to its original registry; it is not the account's live `policyDigest`.
2. As administrator, call `proposeHybridChange(administrator, { action: { kind: 'budget', total, daily }, expiresAt, expiresLedger })`. The proposal records exact scopes and exclusive time and ledger expiries and leaves both caps unchanged until approval. An independent co-approver reviews the exact terms and supplies a raw pure ML-DSA-65 signature over the decoded `proposal.message` with empty FIPS context. Do not sign the hex text, JSON, or hash of the proposal. This package does not sign.
3. `approveHybridChange(administrator, proposal, { signature })` requires the exact live proposal and current key. `signature` is 3309 bytes as lowercase hex. Independently submit the same semantic `HybridChange` to the local host's `apply_hybrid(change, signatureBytes, None)`, with the current administrator authorizing the `(change,)` Soroban arguments. Translate camelCase to the contract's fields (`networkId` to `network`, `policyDigest` to `policy_digest`, `keyDigest` to `key_digest`, and expiry fields to snake case); actions are `Budget(total, daily)` and `Rotate(publicKeyBytes)`. The account rebuilds the bytes itself. An operator receipt alone is not an account approval; the package does not sign or submit a Stellar transaction.
4. For owner-directed rotation use `action: { kind: 'rotate', publicKey }`, then supply `{ signature, possession }`: first the current key's signature, then the replacement key's signature over the same proposal. Pass both proofs to `apply_hybrid` (the second as `Some(possessionBytes)`). Rotation advances revision without changing the caps. It invalidates old permits and proposals; the retired key no longer authorizes fresh changes. Reopen with the original registry pin and genesis configuration; the active key and revision are read from durable state.
5. The next spending decision uses the new limits; previously consumed exposure still counts. Stop and revocation are permanent on this account and cannot change policy. There is no resume, recovery override, alternate key setter, fleet hook, or upgrade entry point. A lost co-approval key cannot be replaced unilaterally. The account is an unaudited local experiment: the hybrid claim covers these budget changes and key rotations only, not ordinary Stellar signatures, the full account, or network-level quantum safety. No game, room, coding agent or player agent receives an account or approval key. Any testnet experiment is separately scoped by #141.

### Canonical hybrid proposal

Use Stellar `ScVal` XDR. Each bracket is `ScVec`; text is `ScString`, network/scope/digests are `ScBytes`, and principals and the contract are `ScAddress`. Revisions, ledger sequences and action tags are `ScU32`, Unix seconds are `ScU64`, and asset terms are `ScI128`. Fingerprints hash raw keys with SHA-256.

```text
context = [networkId, account, scope]
policyDigest = SHA256(XDR([
  "bagle/spending/active-policy/xdr/v1", context,
  [administratorAccount, coApproverAccount, policySignerAccount, asset, merchant],
  [activeTotal, activeDaily, maximumTotal, maximumDaily, policyExpiresAt, policyExpiresLedger],
  activeRevision, activeKeyFingerprint
]))
message = XDR([
  "bagle/spending/hybrid-change/xdr/v1", context, [policyDigest, activeKeyFingerprint, nextRevision],
  [expiresAt, expiresLedger], [0, [total, daily]] OR [1, replacementKeyFingerprint]
])
```

## Local verification

With the existing locked `tools/stellar` SDK and approved local Rust 1.97.1, Soroban SDK 30.1.0 and Stellar CLI 30.0.1, run from the repository root (Bash):

```sh
export CARGO_HOME=D:/DATA/cargo
export RUSTUP_HOME=D:/dev/brianzilla/orbit/artifacts/wasm-tools/rustup
export CARGO_NET_OFFLINE=true
node --test platform/spending/spending.test.mjs platform/spending/hybrid.test.mjs
cargo +1.97.1 test --locked --manifest-path contracts/policy/Cargo.toml
./artifacts/wasm-tools/stellar.exe contract build --manifest-path contracts/policy/Cargo.toml --locked
BAGLE_POLICY_TEST_WASM="$PWD/contracts/policy/target/wasm32v1-none/release/bagle_spending_policy.wasm" \
  cargo +1.97.1 test --locked --manifest-path contracts/policy/Cargo.toml
```

The native and Wasm-backed checks consume the public Node operator output in the Soroban host and verify the merchant balance of a local Stellar asset contract. SDK test authorization supplies administrator authority; ML-DSA is verified by the operator's Node/OpenSSL and by the SDK host, never mocked. The test subprocess alone generates ephemeral synthetic ML-DSA keys in memory; they are not exported, logged, stored, or used outside the test process. The account performs a real local SAC transfer using a host-computed authorization payload, without signing a transaction or using a network.

The [NIST ACVP FIPS 204 prompts](https://github.com/usnistgov/ACVP-Server/blob/c719d09ba78c58c8a2083f0967c23fafb2e088bc/gen-val/json-files/ML-DSA-sigVer-FIPS204/prompt.json) and [expected results](https://github.com/usnistgov/ACVP-Server/blob/c719d09ba78c58c8a2083f0967c23fafb2e088bc/gen-val/json-files/ML-DSA-sigVer-FIPS204/expectedResults.json) are pinned to test group 3, cases 32 and 40 (pure ML-DSA-65). The interoperability tests check valid and invalid published vectors without generating signatures. The hybrid acceptance test also refuses insufficient host instructions and reports local instruction/memory use for budget and rotation with `-- --nocapture`; local meter output is neither a network fee quote nor a testnet verdict.

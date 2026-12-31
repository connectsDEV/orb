# Local season achievement

A player who scored in a completed event can consent to presenting that qualification in a second fictional network context. The destination checks the original event and issuance in the shared private store. A season total, save, or score earned in a different event does not qualify. The presentation contains only scoped identifiers and the qualification, not score totals, private game state, funds, credentials, or seat or administrator rights.

This is a private Node fixture, not a cryptographic credential or proof of acceptance by a real network. It does not sign or call any service. External badge issuance, transport and independent acceptance remain held pending separate, exact owner approval and evidence.

## Issue and present

Import `openAchievement`, `SOURCE_NETWORK`, `TARGET_NETWORK` and `CLAIM` from `@bagle/achievement` (`platform/achievement/index.mjs` in this checkout). Use the same private identity store as the season. Use `identity.host.grantRole` to provision distinct synthetic staff with `achievement-issuer`, `achievement-verifier` and `achievement-operator`, then pin their exact IDs. These roles do not confer general season job authority, and a season operator cannot substitute for any of them.

```js
const source = openAchievement({ identity, network: SOURCE_NETWORK }); // fictional-arbor
const target = openAchievement({ identity, network: TARGET_NETWORK }); // fictional-harbor
const roles = { issuerId, verifierId, operatorId };
source.configure(projectId, adminToken, roles);

// Show this exact scope to the signed-in player and ask for affirmative consent.
// Use the completed event's original content pin, not the current promotion.
const consent = source.consent(playerToken, {
  projectId, seasonId, eventId, contentVersion, buildId, gameId, definitionVersion,
  ...roles, schemaVersion: 1, claim: CLAIM,
  sourceNetwork: SOURCE_NETWORK, targetNetwork: TARGET_NETWORK,
  expiresAtMs, // exclusive; at most five minutes from consent
});
const presentation = source.issue(issuerToken, consent);
const reservation = target.reserve(verifierToken, presentation); // { status: 'reserved' }
const outcome = target.credit(operatorToken, presentation); // { status: 'credited' }
```

Use these interfaces only in trusted host code; keep identity sessions and presentations out of game messages and logs. Never infer consent from sign-in or play. The presentation alone does not authorize any call. `source.withdraw(playerToken, presentation)` revokes that grant. `source.revokeEvidence(projectId, issuerToken, presentation.evidenceId)` revokes the issued evidence across all grants without withdrawing the subject's approvals. The project administrator or exact pinned credit operator may call `source.stop(projectId, sessionToken)` to permanently stop the fixture. Logging out ends the session, not an earlier approval; withdraw the grant or revoke the evidence to end that approval's use.

## Retry and restore

Reservation is the verifier's independent decision, not a credit. The source cannot issue before consent, and both reservation and credit reject clocks earlier than first issuance (`not_yet_issued`). An issuer retry never changes that lower bound. The destination rechecks consent, issuer approval, evidence revocation, event eligibility, pinned roles, expiry and Stop in the same transaction as credit. An exact repeat returns `already_reserved` or `already_credited` without another effect. A different grant cannot take over a reservation or add credit. Stopped, revoked or expired reservations are not reassigned. The only effect is a local nonredeemable credit record.

All adapters for the fixture must use the same authoritative identity store, not separate copies. Stop every writer for restoration and retain the current `<storePath>.restore` safety file. Issuance timing, reservation, credit, Stop and revocation survive restoring an earlier main archive; an archive from before participant deletion is rejected. Deletion removes the participant's achievement approvals and event score. The safety file keeps non-bearer digests and issuance timing without retaining raw participant IDs or presentations. Keep both databases private; the fictional presentation is not a public badge.

Local check: `node --test platform/achievement/achievement.test.mjs`.

## Portable qualification: private offline exercise

The portable exercise uses **Stellar Testnet → Sepolia** identifiers. It exercises the existing season scorer and achievement issuer, but neither network is called. The pins are reviewed references, not chain proofs; changing a pin is not a reset detector. Nothing here establishes network acceptance, an authorized on-chain issuer, portability of money or identity, or permission to proceed on either network.

From this checkout, import `portableConsentScope` from `portable/contract.mjs`, `openPortableSource` and `openPortableSourceAudit` from `portable/source.mjs`, and `openPortableDestination`, `openPortableStatusImport`, and `openPortableVerifier` from `portable/destination.mjs` (relative to this directory). These are private host interfaces, not additions to `@bagle/achievement`.

1. Agree on one exact `policy`: `projectId`, an `issuer` alias for the pinned achievement-issuer role, `recipient` (the intended private destination context), `seasonId`, `eventId`, `contentVersion`, `buildId`, `gameId`, `definitionVersion`, and `stellarReset` / `sepoliaEpoch`. The last two are 64-character lower-case hex references to the independently reviewed reset/epoch provenance for the named test networks; offline fixtures use clearly synthetic references. Do not guess equivalence across a reset. Configure the local achievement roles as above; provision separate source issuance, read-only audit, and destination credit access in trusted host code.
2. Open `openPortableSource({ identity, sourcePath, bindingPath, policy, roles, create: true })` once after local setup. `sourcePath` is the identity SQLite path; `bindingPath` is its separate private portable binding store. Omit `create` on reopen. Show `scope = portableConsentScope(policy)` and the exact `expiresAtMs` to the authenticated player and ask for explicit approval (maximum five minutes; sign-in or fictional-network consent does not count). Call `source.consent(playerToken, { scope, expiresAtMs })` only after agreement, then `source.issue(issuerToken, id)` with the returned private ID. The event must be completed and the player must have scored in it. `source.withdraw(playerToken, id)` ends this consent; `source.revoke(issuerToken, id)` revokes the event evidence across grants. The private credential does not expose score totals, the source's internal player/staff identifiers, raw evidence, funds, or any seat or administrator rights. Its pairwise subject reference stays in the approved recipient context.
3. With separate trusted read-only access, open `openPortableSourceAudit({ sourcePath, bindingPath, policy, roles })` and call `audit.read(id)`. The audit checks the existing source issuance, exact event and content, consent and issuer revocation against the source's current identity store and restore fence. It supports the existing identity/season/achievement v1 schemas; incompatible schema or recovery lineage is a hold, not a reason to infer evidence or migrate the accepted source. The result is an offline observation, not a signature. Deliver it only through the privately controlled verifier-to-destination path. Never let a presenter supply or publish their own cut; a hash binds fields but authenticates nobody.
4. Provision `openPortableDestination({ storePath, journalId, policy, create: true })` once, using a new destination SQLite path unrelated to the source and a stable deployment UUID for `journalId`. Omit `create` on reopen. Separately open `intake = openPortableStatusImport({ storePath, journalId, policy })` for the trusted verifier, who publishes `intake.publish(audit.read(id))`. Do not expose intake to the player or credit operator. Only the latest imported observation for the person and event can qualify, for at most 30 seconds and no later than consent expiry. A new cut must have a strictly later observation time than the last imported cut. Import withdrawal and revocation before any further presentation; hold if current status cannot be independently checked or delivery is uncertain. There is no live revocation feed: an unimported source change cannot be detected offline.
5. The destination host calls `destination.accept(credential, subject)` with the pairwise subject already bound to its authenticated recipient-side session by an independent, approved enrollment; never copy `subject` from the presented object. The module does not enroll anyone or authenticate a session. The only effect is one nonredeemable credit in the separate journal for the person and event. A replay or a concurrent second grant cannot add credit. `openPortableVerifier({ storePath, journalId, policy })` opens the destination read-only; `verify(credential, subject)` reports cached eligibility without a reservation, and `readCredit(credential, subject)` provides the historical readback for the exact credited credential. Close all handles before moving or restoring files.

Keep the source `bindingPath`, source identity `.restore`, and destination `<storePath>.restore` at their original lifetime and under private access control. Restore only the ordinary destination `storePath` from a backup with the same journal ID and policy, retaining the **current** `.restore` file. Do not recreate the binding store or roll back, clone, or replace both halves of the destination; local SQLite cannot detect a coordinated rollback of its authority and journal. Do not delete or rotate these lifetime records to reset scope, consent, or credits. Keep only the required private material under the approved retention policy, and stop accepting when that retention ends. Expired or withdrawn credentials and historical credit records confer no authority.

Offline check: `node --test platform/achievement/portable/portable.test.mjs`. Any actual testnet issuance, acceptance or disclosure is **held** pending an exact, dated owner decision and independent network evidence. Local readback and denial controls do not satisfy that gate.

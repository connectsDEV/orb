# Local season achievement

A player who scored in a completed event can consent to presenting that qualification in a second fictional network context. The destination checks the original event and issuance in the shared private store. A season total, save, or score earned in a different event does not qualify. The presentation contains only scoped identifiers and the qualification, not score totals, private game state, funds, credentials, or seat or administrator rights.

This is a private Node fixture, not a cryptographic credential or proof of acceptance by a real network. It does not sign or call any service. External badge issuance, transport and independent acceptance remain held pending separate, exact owner approval and evidence.

## Issue and present

Import `openAchievement`, `SOURCE_NETWORK`, `TARGET_NETWORK` and `CLAIM` from `@bagle/achievement` (`platform/achievement/index.mjs` in this checkout). Use the same private identity store as the season. Provision distinct synthetic staff with the identity `operator` role, then pin their IDs as achievement issuer, verifier and credit operator. A regular operator token is insufficient unless its staff ID has the exact pinned duty. This pin is not a grant to operate anything outside the fixture.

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

Use these interfaces only in trusted host code; keep identity sessions and presentations out of game messages and logs. Never infer consent from sign-in or play. The presentation alone does not authorize any call. Stop on wrong roles, scope, missing evidence, or expiry (`error.code`). `source.withdraw(playerToken, presentation)` revokes that grant. `source.revokeEvidence(projectId, issuerToken, presentation.evidenceId)` revokes the issued evidence across all grants without withdrawing the subject's approvals. `source.stop(projectId, adminToken)` permanently stops this project's fixture. Removed principals cannot be replaced by another operator. Logging out ends the session, not earlier explicit approval; withdraw the grant or revoke the evidence to end that approval's use.

## Retry and restore

Reservation is the verifier's independent decision, not a credit. Before committing credit, the destination rechecks the subject's consent, issuer approval, evidence revocation, event eligibility, pinned roles, expiry and Stop in the same database transaction as the credit. An exact repeat returns `already_reserved` or `already_credited` without another effect. A different grant for that earned qualification cannot take over a reservation or add credit. Stopped, revoked or expired reservations cannot dispatch and are not reassigned. The only effect is a local nonredeemable credit record; there is no external delivery to retry.

All adapters for the fixture must use the same authoritative identity store, not separate copies. Stop every writer for restoration and retain the current `<storePath>.restore` safety file. Credit, reservation, Stop and revocation survive restoring an earlier main archive; a stale archive from before participant deletion is rejected. Deletion cascades to the participant's achievement approvals and event score. Only non-bearer digests needed to refuse replay or revoked evidence remain. Keep both databases private; the fictional presentation is not a public badge.

Local check: `node --test platform/achievement/achievement.test.mjs`.

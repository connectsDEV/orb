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

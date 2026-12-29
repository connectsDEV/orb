# Local player identity

Import `openIdentity` from `platform/identity/index.mjs` on the trusted Node 26 host. Open a SQLite file in a host-private directory. The module does not contact an account provider, collect personal records, or grant room, wallet, payment or signing authority.

```js
import { openIdentity } from './platform/identity/index.mjs';

const { host, players } = openIdentity({ storePath: './private/identity.sqlite' });
const { projectId } = host.createProject({ progressKeys: ['level'], itemIds: ['lantern'] });
const guest = players.createGuest(projectId);
// Store guest.recoveryCode in the player's private recovery storage before play.
host.savePlayer(projectId, guest.sessionToken, 0, { progress: { level: 2 }, inventory: { lantern: 1 } });

// After recovery consent, durably retain guestHandoff.recoveryCode BEFORE confirming.
const guestHandoff = players.prepareRecoveryCode(projectId, guest.recoveryCode, 'recover-guest');
const returning = players.recoverGuest(projectId, guest.recoveryCode, 'recover-guest', guestHandoff.recoveryCode);

// After consent to link a new account, durably retain accountHandoff.recoveryCode BEFORE confirming.
const accountHandoff = players.prepareRecoveryCode(projectId, returning.sessionToken, 'link-new-account');
players.linkGuest(projectId, returning.sessionToken, {
  consent: 'link-guest', target: 'new-account', replacementCode: accountHandoff.recoveryCode,
});
const signedIn = players.openAccountSession(projectId, accountHandoff.recoveryCode, 'open-account-session');
const save = players.readPlayer(projectId, signedIn.sessionToken);
const gameMessage = host.gamePlayer(projectId, signedIn.sessionToken); // { participantId }
host.close();
```

- **Save data:** Each project declares up to 128 progress keys and 128 item IDs. Saves replace both maps at the expected revision (starting at zero). Progress is a nonnegative safe integer per key; item counts are positive safe integers, with absence meaning none. Store only game data. Link keeps the project’s participant ID, revision, progress and inventory. An existing account needs its own recovery proof: use `{ consent: 'link-guest', target: 'existing-account', recoveryCode }`. It may link a guest in a new project, but cannot replace or merge another participant in a project already linked to it.
- **Recovery handoff:** Collect fresh, purpose-specific consent in the trusted player UI; never infer consent from sign-in or a game action. Prepare and confirm are separate requests. Stop after preparation until the caller has durably retained the server-minted code in private storage. Preparation does not retire any proof. Confirmation needs the live original proof and the matching unexpired prepared code. Only a successful confirmation activates it. Keep both codes until the outcome is known: after a lost reply, the retained replacement works if confirmation committed; otherwise use the original proof.
- **Account sessions and recovery:** `players.openAccountSession(projectId, recoveryCode, 'open-account-session')` signs in to that project without ending other sessions or changing the recovery code. `players.recoverAccount(projectId, recoveryCode, 'recover-account')` replaces the project's sessions without changing the code. Guest recovery replaces both the guest's sessions and the guest recovery code. For account-wide recovery rotation, prepare with `players.prepareRecoveryCode(null, currentCode, 'rotate-account-recovery')`, retain the new code, then call `players.rotateAccountRecovery(currentCode, 'rotate-account-recovery', replacementCode)`. That retires the old code and revokes all linked sessions.
- **Privacy:** Player sessions and prepared handoffs expire in five minutes by default (up to fifteen, boundary exclusive); session-bound confirmation requires the session to still be valid. `players.revokeSession(projectId, sessionToken)` logs out that session. Account-wide `players.exportAccount(code, 'export-account')` and `players.deleteAccount(code, 'delete-account')` require the current **account recovery code**, not a session or ID. Unlinked players can delete their own project save with `players.deleteGuest(projectId, sessionToken, 'delete-guest')`. Deletion removes profiles, saves and usable credentials from the store. Retained recovery-code and inventory-grant digests prevent reuse without keeping raw participant or grant IDs. The host handles deletion of its own backups, exports and downstream copies separately.
- **Roles:** Keep `createProject` on the trusted provisioning path; it returns a distinct `administrator` credential for the new project. Use `host.openStaffSession(projectId, credential)`, then `host.grantRole(projectId, adminToken, role)` to issue a separate credential for `game-author`, `operator`, `sponsor` or `signer`. For [local achievements](../achievement/README.md), use the separate `achievement-issuer`, `achievement-verifier` and `achievement-operator` roles; none can run general season jobs. Use `host.requireRole(projectId, sessionToken, requiredRole)` at the protected operation; there is no inheritance. `host.revokeRole(projectId, adminToken, staffId)` revokes a delegated role and its sessions; `host.revokeStaffSession(projectId, sessionToken)` ends an individual staff session. Keep any external effect and its authorization under that system's own commit and revocation rules.
- **Trust seam:** Keep both interfaces in the trusted host. Bind project IDs to the request's authorized project. Never pass bearer tokens, recovery codes, staff credentials, account IDs, interface objects or the database to an engine, room message, game script or log. Pass only the `gamePlayer` result over the game channel, and separately project any game data needed by that recipient. Recovery codes are high-entropy bearer secrets, not natural-language passwords. The database stores credential digests, not bearer values. Host adapters handle confidential transport, rate limits and redaction. Calls reject invalid or unauthorized proofs with `IdentityError.code`; a rejected handoff, conflicting link or stale save has no effect.

### Season progress and inventory

- Use `host.saveProgress(projectId, sessionToken, expectedRevision, progress)` for progress-only writes. Grants and saves share a revision; stale writes are rejected. A restore can show an earlier save, but new writes skip previously issued revisions. Pass the exact revision returned by the API rather than computing it. The legacy full save may not change an item with a durable grant.
- A project administrator can call `host.grantCreatorInventory(projectId, adminToken, {participantId, grantId, itemId, quantity})`. It is independent of checkout and season rewards. Trusted checkout calls `host.grantInventory` only after independently checking the order and receipt. Each grant adds once: an exact retry returns `duplicate` with its original revision; changed contents or a reused purchase receipt conflict.
- A participant can read their own inventory through `players.readPlayer` or look up one grant with `host.inventoryGrant(projectId, sessionToken, source, grantId)`.
- `openSeason({identity, roomHost, loopback})` from `platform/season/index.mjs` uses the same store. A project administrator can publish/promote content, create seasons, schedule/activate/stop events and manage groups. A separately authorized operator opens event rooms and completes events or runs cosmetic reward jobs. Event UTC windows are inclusive at opening and exclusive at closing. Promotion affects future schedules; an existing event and all its rooms keep their pinned content. In the trusted room host's game factory, call `season.matches.readContent(scope)` with the factory's supplied room scope to read the pin before the first advance. Do not expose this host interface to players. Room admission does not grant a seat. The trusted game host reports only confirmed room effects, and eligible reward retries never add a second grant.

### Backup and restore

`await host.backup(newArchivePath)` takes a consistent point-in-time snapshot of the main SQLite file. It includes player saves, grant history and season data. To restore, stop every writer and close the host, replace the main file at its original `storePath` with the snapshot, then reopen it. Retain the current `<storePath>.restore` file; do not copy an older safety file over it. A missing or mismatched safety file, or a snapshot before a deletion, credential withdrawal, group removal or event Stop, refuses to open with `unsafe_restore`. Keep both files in a private host directory. A snapshot cannot recover later changes that it never contained: reconcile later purchases from independent receipt evidence, without submitting another payment. A receipt previously granted after the snapshot can recover only its exact original grant. Active room and game journals have their own checkpoint/restore procedures; this snapshot does not restore those journals.

Local public-interface checks: `node --test platform/identity/identity.test.mjs platform/identity/restore.test.mjs platform/season/season.test.mjs`.

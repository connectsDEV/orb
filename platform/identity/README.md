# Local player identity

Import `openIdentity` from `platform/identity/index.mjs` on the trusted Node 26 host. Open a SQLite file in a host-private directory. The module does not contact an account provider, collect personal records, or grant room, wallet, payment or signing authority.

```js
import { openIdentity } from './platform/identity/index.mjs';

const { host, players } = openIdentity({ storePath: './private/identity.sqlite' });
const { projectId } = host.createProject({ progressKeys: ['level'], itemIds: ['lantern'] });
const guest = players.createGuest(projectId);

// The host saves an authoritative result; clients and game scripts cannot call savePlayer.
host.savePlayer(projectId, guest.sessionToken, 0, { progress: { level: 2 }, inventory: { lantern: 1 } });

// After the player opts in to recovery, retain the replacement code; the old one stops working.
const returning = players.recoverGuest(projectId, guest.recoveryCode, 'recover-guest');
const account = players.linkGuest(projectId, returning.sessionToken, {
  consent: 'link-guest', target: 'new-account',
});
const signedIn = players.recoverAccount(projectId, account.recoveryCode, 'recover-account');
const save = players.readPlayer(projectId, signedIn.sessionToken);
const gameMessage = host.gamePlayer(projectId, signedIn.sessionToken); // { participantId }
host.close();
```

- **Save data:** Each project declares up to 128 progress keys and 128 item IDs. Saves replace both maps at the expected revision (starting at zero). Progress is a nonnegative safe integer per key; item counts are positive safe integers, with absence meaning none. Store only game data. Link keeps the project’s participant ID, revision, progress and inventory. An existing account needs its own recovery proof: use `{ consent: 'link-guest', target: 'existing-account', recoveryCode }`. It may link a guest in a new project, but cannot replace or merge another participant in a project already linked to it.
- **Recovery and privacy:** Collect fresh, purpose-specific consent in the trusted player UI before calling link, recovery, rotation, export or deletion; never infer consent from sign-in or a game action. Player sessions expire in five minutes by default (up to fifteen, boundary exclusive). `players.revokeSession(projectId, sessionToken)` logs out that session. Recovery replaces the current project's player sessions. Account-wide `players.exportAccount(code, 'export-account')`, `players.deleteAccount(code, 'delete-account')` and `players.rotateAccountRecovery(code, 'rotate-account-recovery')` require the current **account recovery code**, not a session or ID. Rotation replaces the code and revokes all linked sessions; deletion removes the account, all linked saves and their credentials from this store. Unlinked players can delete their own project save with `players.deleteGuest(projectId, sessionToken, 'delete-guest')`. The host must handle retention and deletion of its own backups, exports and downstream copies separately.
- **Roles:** Keep `createProject` on the trusted provisioning path; it returns a distinct `administrator` credential for the new project. Use `host.openStaffSession(projectId, credential)`, then `host.grantRole(projectId, adminToken, role)` to issue a separate credential for `game-author`, `operator`, `sponsor` or `signer`. Use `host.requireRole(projectId, sessionToken, requiredRole)` at the protected operation; there is no inheritance. `host.revokeRole(projectId, adminToken, staffId)` revokes a delegated role and its sessions; `host.revokeStaffSession(projectId, sessionToken)` ends an individual staff session. Keep any external effect and its authorization under that system's own commit and revocation rules.
- **Trust seam:** Keep both interfaces in the trusted host. Bind project IDs to the request's authorized project. Never pass bearer tokens, recovery codes, staff credentials, account IDs, interface objects or the database to an engine, room message, game script or log. Pass only the `gamePlayer` result over the game channel, and separately project any game data needed by that recipient. Recovery codes are high-entropy bearer secrets, not natural-language passwords; keep them in private storage and replace rotated codes immediately. The database stores credential digests, not bearer values. Host adapters handle confidential transport, rate limits and redaction. Calls reject invalid or unauthorized proofs with `IdentityError.code`; a conflicting link or stale save has no effect.

Local public-interface checks: `node --test platform/identity/identity.test.mjs`.

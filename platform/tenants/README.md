# Private local tenant controls

Use Node 26.13.1 and a host-private directory. The tenant journal uses built-in SQLite and the [local identity](../identity/README.md) staff roles. It registers trusted projects using the [release controller's](../releases/README.md) `{ tenantId, gameId }` scope and project definition. It does not run games or open a listener.

From a clean checkout, run the focused public-interface exercise with no installs:

```sh
node --test platform/tenants/tenants.test.mjs
```

The exercise provisions independent Alpha and Beta identity projects in disposable stores. It reads a real guest projection through the protected host path, compares metering and audit history, closes and reopens the tenant journal during suspension, recovers a missing registration from an archive, and deletes Alpha. It also checks wrong-role, wrong-tenant, wrong-game, revoked, expired, prior-session and prior-suspension access, and refuses changed or foreign archives. The tests check Beta's state against its own prior state, not just that Alpha's operations return successfully.

## Compose in the trusted host

```js
import { openIdentity } from './platform/identity/index.mjs';
import { openTenantControls } from './platform/tenants/index.mjs';

// Create the private directory before opening either store.
const identity = openIdentity({ storePath: './private/identity.sqlite' });
const controls = openTenantControls({ storePath: './private/tenants.sqlite', identity });
const { host, players } = identity;
const { operator, projects } = controls;
const definition = { runtime: 'managed-js', entry: 'main.mjs', preview: 'index.html' };

function provision(tenantId) {
  const scope = { tenantId, gameId: 'board' };
  const { projectId, administrator } = host.createProject({ progressKeys: [], itemIds: [] });
  const session = credential => host.openStaffSession(projectId, credential).sessionToken;
  const admin = session(administrator.credential);
  const operatorSession = session(host.grantRole(projectId, admin, 'operator').credential);
  const sessionToken = session(host.grantRole(projectId, admin, 'game-author').credential);
  controls.provision(tenantId, projectId, admin);
  operator.registerProject(scope, operatorSession, definition);
  const accessToken = operator.issueAccess(scope, operatorSession, sessionToken);
  return { scope, operatorSession, proof: { sessionToken, accessToken }, guest: players.createGuest(projectId) };
}

const alpha = provision('alpha');
const beta = provision('beta');
const read = studio => projects.withProject(studio.scope, studio.proof,
  (_scope, projectId) => host.gamePlayer(projectId, studio.guest.sessionToken));
read(alpha); // { participantId }
projects.recordUsage(alpha.scope, alpha.proof, { id: 'first-read', unit: 'requests', units: 1 });
projects.recordUsage(beta.scope, beta.proof, { id: 'first-read', unit: 'requests', units: 2 });
const { archive, digest } = operator.backup('alpha', alpha.operatorSession);
// Save the exact archive text and digest in operator-private storage. Do not log either session.
operator.suspend('alpha', alpha.operatorSession);
// read(alpha) now throws TenantError with code 'suspended'.
read(beta); // Beta remains usable.
operator.restore('alpha', alpha.operatorSession, archive);
operator.resume('alpha', alpha.operatorSession);
// read(alpha) with the old proof now throws 'forbidden'. Resume never reissues access.
alpha.proof.accessToken = operator.issueAccess(alpha.scope, alpha.operatorSession, alpha.proof.sessionToken);
read(alpha);
operator.suspend('alpha', alpha.operatorSession);
operator.delete('alpha', alpha.operatorSession);
operator.audit('alpha', alpha.operatorSession); // Only the deletion event remains.
operator.inspect('beta', beta.operatorSession); // Active, requests: 2.
controls.close();
host.close();
```

- **Roles and binding:** `provision` is private host setup, not a creator operation. It binds one identity project to one tenant permanently. Only that project's administrator can prove the binding at setup. The administrator does not inherit operator access; only a current `operator` session can administer the tenant. Guarded project work requires a live `game-author` session plus an operator-issued token for that exact session and game. Issuing again for the same author and game replaces the prior token. Revoking or expiring the identity session or role makes the associated access unusable. Do not pass credentials, session proofs, the host interfaces or database files to a browser, engine or game.
- **Guarded calls:** Use `withProject` only from a trusted synchronous host. Select the operation in host code, use the supplied canonical scope and bound identity project, and do not re-enter the controls from inside the callback. The callback runs under the journal's guard; do not start background work, use async callbacks or use it to coordinate writes across stores. A release host can guard a synchronous `releases.status(releaseToken, scope)` read the same way; the release controller still checks its own token. Raw identity or release calls outside the guard are not suspended. This is a single trusted host contract, not containment, process termination or a distributed authorization protocol.
- **Metering and audit:** Report only trusted host observations; `requests` and `compute-ms` are distinct non-billable units. Reuse the same opaque ID only for a retry of the same observation; exact retries return `duplicate`, while conflicting reuse is refused. `inspect` reports totals by game and unit; `audit` includes successful configuration, access, usage, backup, restore and lifecycle events. Foreign or refused calls do not write into the target tenant's journal. Never use personal data or credentials as observation IDs or in a project definition.
- **Recovery:** `backup` returns exact JSON text with the tenant's project definitions and a usage cut for inspection. Restore accepts only a cut issued for the same tenant by the retained journal and only while suspended. It replaces that tenant's registrations with the cut while leaving it suspended, preserving newer metering, retry keys and audit events. Resume and issue new access explicitly. The archive is not a replacement for the journal or its authority fence: do not replace the database with an earlier file. It does not contain credentials, release bytes, published routing, identity or season saves, or other tenants' data.
- **Deletion:** Suspend before deleting. Deletion logically removes that tenant's registrations, access, usage, archive pins and prior audit records from this journal. A minimal deletion event and tenant/identity binding remain so the affected operator can confirm deletion and neither an earlier archive nor re-provisioning can revive that tenant. Separately dispose of exported copies according to host policy. This is not disk sanitization or deletion from the independent identity and release stores.

These are offline controls only. They do not establish build isolation, abuse limits, availability, real charges, managed deployment or any downstream acceptance.

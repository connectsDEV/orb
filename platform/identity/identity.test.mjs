import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { openIdentity } from './index.mjs';

const firstSave = { progress: { level: 2 }, inventory: { lantern: 1 } };
const secondSave = { progress: { level: 3 }, inventory: { lantern: 2 } };
const fields = { progressKeys: ['level'], itemIds: ['lantern'] };
const newAccount = replacementCode => ({ consent: 'link-guest', target: 'new-account', replacementCode });
const unissued = `r_${'A'.repeat(43)}`;
const linkTo = recoveryCode => ({ consent: 'link-guest', target: 'existing-account', recoveryCode });
const forbidden = { code: 'forbidden' };

function createAccount(players, projectId, token) {
  const { recoveryCode } = players.prepareRecoveryCode(projectId, token, 'link-new-account');
  return { ...players.linkGuest(projectId, token, newAccount(recoveryCode)), recoveryCode };
}

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'bagle-identity-'));
  const storePath = join(directory, 'identity.sqlite');
  const connections = new Set();
  const workers = new Set();
  let now = 1_000_000;
  t.after(async () => {
    for (const worker of workers) await worker.terminate();
    for (const identity of connections) identity.host.close();
    await rm(directory, { recursive: true });
  });
  function open() {
    const identity = openIdentity({ storePath, clock: () => now, sessionTtlMs: 1000 });
    connections.add(identity);
    return identity;
  }
  function reopen(identity) {
    identity.host.close();
    connections.delete(identity);
    return open();
  }
  async function raceLinks(...requests) {
    const gate = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
    const channels = requests.map(args => {
      const worker = new Worker(new URL(import.meta.url), { workerData: { storePath, now, gate, args } });
      workers.add(worker);
      return worker;
    });
    const ready = channels.map(worker => once(worker, 'message'));
    const results = channels.map(worker => once(worker, 'exit').then(([code]) => assert.equal(code, 0)));
    assert.deepEqual(await Promise.all(ready), requests.map(() => ['ready']));
    const replies = channels.map(worker => once(worker, 'message'));
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
    const output = (await Promise.all(replies)).map(([result]) => result);
    await Promise.all(results);
    for (const worker of channels) workers.delete(worker);
    return output;
  }
  return { identity: open(), open, reopen, raceLinks, advance: ms => { now += ms; } };
}

if (!isMainThread) {
  const { storePath, now, gate, args } = workerData;
  const { host, players } = openIdentity({ storePath, clock: () => now, sessionTtlMs: 1000 });
  try {
    parentPort.postMessage('ready');
    if (Atomics.wait(gate, 0, 0, 5000) === 'timed-out') throw new Error('Link race did not start');
    let result;
    try { result = players.linkGuest(...args); }
    catch (error) { if (!error.code) throw error; result = { error: error.code }; }
    parentPort.postMessage(result);
  } finally {
    host.close();
  }
} else {
  test('a returning participant keeps only their project save through recovery, restart and linking', async t => {
    const { identity, reopen, advance } = await fixture(t);
    const { host, players } = identity;
    const { projectId } = host.createProject(fields);
    const otherProject = host.createProject(fields).projectId;
    const guest = players.createGuest(projectId);
    const stranger = players.createGuest(projectId);
    assert.deepEqual(players.readPlayer(projectId, guest.sessionToken), { revision: 0, progress: {}, inventory: {} });
    assert.equal(host.savePlayer(projectId, guest.sessionToken, 0, firstSave), 1);
    assert.throws(() => host.savePlayer(projectId, guest.sessionToken, 0, secondSave), { code: 'stale' });
    assert.deepEqual(players.readPlayer(projectId, stranger.sessionToken), { revision: 0, progress: {}, inventory: {} });
    assert.throws(() => players.readPlayer(otherProject, guest.sessionToken), forbidden);
    assert.throws(() => host.savePlayer(otherProject, guest.sessionToken, 1, secondSave), forbidden);

    advance(1000);
    const restarted = reopen(identity);
    const returning = restarted.players;
    assert.throws(() => returning.readPlayer(projectId, guest.sessionToken), forbidden);
    assert.throws(() => returning.linkGuest(projectId, guest.sessionToken, newAccount(unissued)), forbidden);
    assert.throws(() => returning.recoverGuest(projectId, guest.recoveryCode, true), { code: 'consent_required' });
    assert.throws(() => returning.prepareRecoveryCode(projectId, guest.participantId, 'recover-guest'), forbidden);
    assert.throws(() => returning.prepareRecoveryCode(otherProject, guest.recoveryCode, 'recover-guest'), forbidden);
    const { recoveryCode } = returning.prepareRecoveryCode(projectId, guest.recoveryCode, 'recover-guest');
    const resumed = returning.recoverGuest(projectId, guest.recoveryCode, 'recover-guest', recoveryCode);
    assert.equal(resumed.participantId, guest.participantId);
    assert.deepEqual(returning.readPlayer(projectId, resumed.sessionToken), { revision: 1, ...firstSave });
    assert.throws(() => returning.prepareRecoveryCode(projectId, guest.recoveryCode, 'recover-guest'), forbidden);
    assert.throws(() => returning.linkGuest(projectId, resumed.sessionToken, { target: 'new-account' }), { code: 'consent_required' });
    assert.throws(() => returning.linkGuest(otherProject, resumed.sessionToken, newAccount(unissued)), forbidden);
    const linked = createAccount(returning, projectId, resumed.sessionToken);
    assert.notEqual(linked.accountId, guest.participantId);
    assert.equal(linked.participantId, guest.participantId);
    assert.deepEqual(returning.readPlayer(projectId, linked.sessionToken), { revision: 1, ...firstSave });
    assert.throws(() => returning.readPlayer(projectId, resumed.sessionToken), forbidden);
    assert.throws(() => returning.prepareRecoveryCode(projectId, recoveryCode, 'recover-guest'), forbidden);
    assert.throws(() => returning.recoverAccount(otherProject, linked.recoveryCode, 'recover-account'), forbidden);
    assert.throws(() => returning.recoverAccount(projectId, linked.recoveryCode, 'recover-guest'), { code: 'consent_required' });
    const afterLink = reopen(restarted);
    assert.deepEqual(afterLink.players.readPlayer(projectId, linked.sessionToken), { revision: 1, ...firstSave });
    const signedIn = afterLink.players.recoverAccount(projectId, linked.recoveryCode, 'recover-account');
    assert.equal(signedIn.participantId, guest.participantId);
    assert.throws(() => afterLink.players.readPlayer(projectId, linked.sessionToken), forbidden);
    assert.equal(afterLink.host.savePlayer(projectId, signedIn.sessionToken, 1, secondSave), 2);
    assert.deepEqual(afterLink.players.readPlayer(projectId, signedIn.sessionToken), { revision: 2, ...secondSave });
  });

  test('retained handoffs survive lost recovery, linking and rotation responses across restarts', async t => {
    const { identity, reopen } = await fixture(t);
    let connection = identity;
    const { projectId } = connection.host.createProject(fields);
    const guest = connection.players.createGuest(projectId);
    connection.host.savePlayer(projectId, guest.sessionToken, 0, firstSave);

    function prepare(proof, purpose, scope = projectId) {
      const { recoveryCode } = connection.players.prepareRecoveryCode(scope, proof, purpose);
      connection = reopen(connection);
      return recoveryCode;
    }

    const recoveredCode = prepare(guest.recoveryCode, 'recover-guest');
    connection.players.recoverGuest(projectId, guest.recoveryCode, 'recover-guest', recoveredCode);
    connection = reopen(connection);
    assert.throws(() => connection.players.prepareRecoveryCode(projectId, guest.recoveryCode, 'recover-guest'), forbidden);
    const latestGuestCode = prepare(recoveredCode, 'recover-guest');
    const returned = connection.players.recoverGuest(projectId, recoveredCode, 'recover-guest', latestGuestCode);
    assert.equal(returned.participantId, guest.participantId);
    assert.deepEqual(connection.players.readPlayer(projectId, returned.sessionToken), { revision: 1, ...firstSave });

    const accountCode = prepare(returned.sessionToken, 'link-new-account');
    connection.players.linkGuest(projectId, returned.sessionToken, newAccount(accountCode));
    connection = reopen(connection);
    assert.throws(() => connection.players.prepareRecoveryCode(projectId, latestGuestCode, 'recover-guest'), forbidden);
    const linked = connection.players.recoverAccount(projectId, accountCode, 'recover-account');
    assert.equal(linked.participantId, guest.participantId);
    assert.deepEqual(connection.players.readPlayer(projectId, linked.sessionToken), { revision: 1, ...firstSave });

    const rotatedCode = prepare(accountCode, 'rotate-account-recovery', null);
    connection.players.rotateAccountRecovery(accountCode, 'rotate-account-recovery', rotatedCode);
    connection = reopen(connection);
    assert.throws(() => connection.players.recoverAccount(projectId, accountCode, 'recover-account'), forbidden);
    assert.throws(() => connection.players.readPlayer(projectId, linked.sessionToken), forbidden);
    const resumed = connection.players.recoverAccount(projectId, rotatedCode, 'recover-account');
    assert.equal(resumed.accountId, linked.accountId);
    assert.deepEqual(connection.players.readPlayer(projectId, resumed.sessionToken), { revision: 1, ...firstSave });
  });

  test('foreign, unissued, expired and spent handoffs cannot change live credentials', async t => {
    const { identity: { host, players }, advance } = await fixture(t);
    const projectId = host.createProject(fields).projectId;
    const otherProjectId = host.createProject(fields).projectId;
    const guest = players.createGuest(projectId);
    const foreign = players.createGuest(otherProjectId);
    host.savePlayer(projectId, guest.sessionToken, 0, firstSave);
    const expiredCode = players.prepareRecoveryCode(projectId, guest.recoveryCode, 'recover-guest').recoveryCode;
    advance(1000);
    assert.throws(() => players.recoverGuest(projectId, guest.recoveryCode, 'recover-guest', expiredCode), forbidden);
    const foreignRecovery = players.prepareRecoveryCode(otherProjectId, foreign.recoveryCode, 'recover-guest').recoveryCode;
    const replacement = players.prepareRecoveryCode(projectId, guest.recoveryCode, 'recover-guest').recoveryCode;
    assert.throws(() => players.recoverGuest(otherProjectId, guest.recoveryCode, 'recover-guest', replacement), forbidden);
    for (const code of [foreignRecovery, unissued, guest.recoveryCode]) {
      assert.throws(() => players.recoverGuest(projectId, guest.recoveryCode, 'recover-guest', code), forbidden);
    }
    const recovered = players.recoverGuest(projectId, guest.recoveryCode, 'recover-guest', replacement);
    assert.deepEqual(players.readPlayer(projectId, recovered.sessionToken), { revision: 1, ...firstSave });
    for (const code of [foreignRecovery, unissued, replacement]) {
      assert.throws(() => players.linkGuest(projectId, recovered.sessionToken, newAccount(code)), forbidden);
    }
    assert.deepEqual(players.readPlayer(projectId, recovered.sessionToken), { revision: 1, ...firstSave });
    const account = createAccount(players, projectId, recovered.sessionToken);
    assert.throws(() => players.recoverAccount(otherProjectId, account.recoveryCode, 'recover-account'), forbidden);
    const staged = players.prepareRecoveryCode(null, account.recoveryCode, 'rotate-account-recovery').recoveryCode;
    for (const code of [account.recoveryCode, replacement, foreignRecovery, unissued]) {
      assert.throws(() => players.rotateAccountRecovery(account.recoveryCode, 'rotate-account-recovery', code), forbidden);
    }
    assert.equal(players.exportAccount(account.recoveryCode, 'export-account').accountId, account.accountId);
    players.rotateAccountRecovery(account.recoveryCode, 'rotate-account-recovery', staged);
    assert.throws(() => players.rotateAccountRecovery(staged, 'rotate-account-recovery', account.recoveryCode), forbidden);
    assert.equal(players.exportAccount(staged, 'export-account').accountId, account.accountId);
  });

  test('competing prepared new-account links activate only the winning retained code', async t => {
    const { identity: { host, players }, raceLinks } = await fixture(t);
    const projectId = host.createProject(fields).projectId;
    const guest = players.createGuest(projectId);
    host.savePlayer(projectId, guest.sessionToken, 0, firstSave);
    const codes = [0, 1].map(() => players.prepareRecoveryCode(projectId, guest.sessionToken, 'link-new-account').recoveryCode);
    const replies = await raceLinks(...codes.map(code => [projectId, guest.sessionToken, newAccount(code)]));
    const winner = replies.findIndex(reply => 'sessionToken' in reply);
    assert.notEqual(winner, -1);
    assert.deepEqual(replies[1 - winner], { error: 'forbidden' });
    assert.throws(() => players.recoverAccount(projectId, codes[1 - winner], 'recover-account'), forbidden);
    const account = players.recoverAccount(projectId, codes[winner], 'recover-account');
    assert.equal(account.accountId, replies[winner].accountId);
    assert.equal(account.participantId, guest.participantId);
    assert.deepEqual(players.readPlayer(projectId, account.sessionToken), { revision: 1, ...firstSave });
  });

  test('simultaneous links of one guest to different accounts consume the guest once', async t => {
    const { identity: { host, players }, raceLinks } = await fixture(t);
    const sourceProject = host.createProject(fields).projectId;
    const projectId = host.createProject(fields).projectId;
    const guest = players.createGuest(projectId);
    const accounts = [0, 1].map(() => {
      const source = players.createGuest(sourceProject);
      return createAccount(players, sourceProject, source.sessionToken);
    });
    host.savePlayer(projectId, guest.sessionToken, 0, firstSave);

    const replies = await raceLinks(...accounts.map(account => [projectId, guest.sessionToken, linkTo(account.recoveryCode)]));
    const winners = replies.filter(reply => 'sessionToken' in reply);
    assert.equal(winners.length, 1);
    const [winner] = winners;
    assert.deepEqual(replies.filter(reply => 'error' in reply), [{ error: 'forbidden' }]);
    assert.deepEqual(host.gamePlayer(projectId, winner.sessionToken), { participantId: guest.participantId });
    assert.throws(() => players.prepareRecoveryCode(projectId, guest.recoveryCode, 'recover-guest'), forbidden);
    for (const account of accounts) {
      const exported = players.exportAccount(account.recoveryCode, 'export-account');
      const own = exported.projects.find(data => data.projectId === projectId);
      if (account.accountId === winner.accountId) {
        assert.deepEqual(own, { projectId, participantId: guest.participantId, revision: 1, ...firstSave });
      } else {
        assert.equal(own, undefined);
        assert.throws(() => players.recoverAccount(projectId, account.recoveryCode, 'recover-account'), forbidden);
      }
      assert.deepEqual(players.readPlayer(sourceProject, account.sessionToken), { revision: 0, progress: {}, inventory: {} });
    }
  });

  test('simultaneous different guests targeting one account cannot merge or replace project saves', async t => {
    const { identity: { host, players }, raceLinks } = await fixture(t);
    const sourceProject = host.createProject(fields).projectId;
    const projectId = host.createProject(fields).projectId;
    const source = players.createGuest(sourceProject);
    host.savePlayer(sourceProject, source.sessionToken, 0, firstSave);
    const account = createAccount(players, sourceProject, source.sessionToken);
    const guests = [players.createGuest(projectId), players.createGuest(projectId)];
    const saves = [firstSave, secondSave];
    for (const [i, guest] of guests.entries()) host.savePlayer(projectId, guest.sessionToken, 0, saves[i]);

    const replies = await raceLinks(...guests.map(guest => [projectId, guest.sessionToken, linkTo(account.recoveryCode)]));
    const winner = replies.findIndex(reply => 'sessionToken' in reply);
    assert.notEqual(winner, -1);
    const loser = 1 - winner;
    assert.deepEqual(replies[loser], { error: 'conflict' });
    assert.deepEqual(players.readPlayer(projectId, replies[winner].sessionToken), { revision: 1, ...saves[winner] });
    assert.deepEqual(players.readPlayer(projectId, guests[loser].sessionToken), { revision: 1, ...saves[loser] });
    assert.deepEqual(players.readPlayer(sourceProject, account.sessionToken), { revision: 1, ...firstSave });
    assert.throws(() => players.linkGuest(projectId, guests[loser].sessionToken, linkTo(account.accountId)), forbidden);

    players.revokeSession(projectId, replies[winner].sessionToken);
    assert.throws(() => players.readPlayer(projectId, replies[winner].sessionToken), forbidden);
    assert.throws(() => host.savePlayer(projectId, replies[winner].sessionToken, 1, firstSave), forbidden);
    assert.throws(() => host.gamePlayer(projectId, replies[winner].sessionToken), forbidden);
    assert.throws(() => players.linkGuest(projectId, replies[winner].sessionToken, newAccount(unissued)), forbidden);
    const resumed = players.recoverAccount(projectId, account.recoveryCode, 'recover-account');
    assert.equal(resumed.participantId, guests[winner].participantId);
    assert.deepEqual(players.readPlayer(projectId, resumed.sessionToken), { revision: 1, ...saves[winner] });
  });

  test('account privacy needs account proof; rotation and deletion fence linked projects, not neighbors', async t => {
    const { identity, open, reopen } = await fixture(t);
    const { host, players } = identity;
    const otherConnection = open();
    const a = host.createProject(fields).projectId;
    const b = host.createProject(fields).projectId;
    const guestA = players.createGuest(a);
    const guestB = players.createGuest(b);
    const neighbor = players.createGuest(b);
    host.savePlayer(a, guestA.sessionToken, 0, firstSave);
    host.savePlayer(b, guestB.sessionToken, 0, secondSave);
    host.savePlayer(b, neighbor.sessionToken, 0, firstSave);
    const account = createAccount(players, a, guestA.sessionToken);
    const linkedB = players.linkGuest(b, guestB.sessionToken, linkTo(account.recoveryCode));
    assert.throws(() => players.exportAccount(account.sessionToken, 'export-account'), forbidden);
    assert.throws(() => players.deleteAccount(neighbor.recoveryCode, 'delete-account'), forbidden);
    assert.throws(() => players.deleteGuest(a, account.sessionToken, 'delete-guest'), forbidden);
    assert.throws(() => players.deleteAccount(account.recoveryCode, 'export-account'), { code: 'consent_required' });
    assert.throws(() => players.rotateAccountRecovery(account.recoveryCode, 'recover-account'), { code: 'consent_required' });

    assert.equal(players.exportAccount(account.recoveryCode, 'export-account').accountId, account.accountId);
    const { recoveryCode } = players.prepareRecoveryCode(null, account.recoveryCode, 'rotate-account-recovery');
    otherConnection.players.rotateAccountRecovery(account.recoveryCode, 'rotate-account-recovery', recoveryCode);
    assert.throws(() => players.exportAccount(account.recoveryCode, 'export-account'), forbidden);
    assert.throws(() => players.readPlayer(a, account.sessionToken), forbidden);
    assert.throws(() => players.readPlayer(b, linkedB.sessionToken), forbidden);
    const resumedA = players.recoverAccount(a, recoveryCode, 'recover-account');
    const resumedB = players.recoverAccount(b, recoveryCode, 'recover-account');
    const exported = players.exportAccount(recoveryCode, 'export-account');
    assert.deepEqual(exported, {
      accountId: account.accountId,
      projects: [
        { projectId: a, participantId: guestA.participantId, revision: 1, ...firstSave },
        { projectId: b, participantId: guestB.participantId, revision: 1, ...secondSave },
      ].sort((left, right) => left.projectId < right.projectId ? -1 : 1),
    });
    otherConnection.players.deleteAccount(recoveryCode, 'delete-account');
    assert.throws(() => players.exportAccount(recoveryCode, 'export-account'), forbidden);

    const restarted = reopen(identity);
    for (const [projectId, oldGuest, oldAccountSession] of [[a, guestA, resumedA], [b, guestB, resumedB]]) {
      for (const proof of [account.recoveryCode, recoveryCode, account.accountId, oldAccountSession.sessionToken]) {
        assert.throws(() => restarted.players.recoverAccount(projectId, proof, 'recover-account'), forbidden);
      }
      assert.throws(() => restarted.players.prepareRecoveryCode(projectId, oldGuest.recoveryCode, 'recover-guest'), forbidden);
      assert.throws(() => restarted.players.linkGuest(projectId, oldAccountSession.sessionToken, newAccount(unissued)), forbidden);
      assert.throws(() => restarted.players.readPlayer(projectId, oldAccountSession.sessionToken), forbidden);
      assert.throws(() => restarted.host.savePlayer(projectId, oldAccountSession.sessionToken, 1, firstSave), forbidden);
      const fresh = restarted.players.createGuest(projectId);
      assert.notEqual(fresh.participantId, oldGuest.participantId);
      assert.throws(() => restarted.players.linkGuest(projectId, fresh.sessionToken, linkTo(recoveryCode)), forbidden);
      assert.deepEqual(restarted.players.readPlayer(projectId, fresh.sessionToken), { revision: 0, progress: {}, inventory: {} });
    }
    assert.throws(() => restarted.players.exportAccount(recoveryCode, 'export-account'), forbidden);
    assert.deepEqual(restarted.players.readPlayer(b, neighbor.sessionToken), { revision: 1, ...firstSave });
    otherConnection.players.revokeSession(b, neighbor.sessionToken);
    assert.throws(() => restarted.players.linkGuest(b, neighbor.sessionToken, newAccount(unissued)), forbidden);
    const replacement = restarted.players.prepareRecoveryCode(b, neighbor.recoveryCode, 'recover-guest').recoveryCode;
    const recovered = restarted.players.recoverGuest(b, neighbor.recoveryCode, 'recover-guest', replacement);
    assert.deepEqual(restarted.players.readPlayer(b, recovered.sessionToken), { revision: 1, ...firstSave });
    assert.throws(() => restarted.players.deleteGuest(b, recovered.sessionToken, 'delete-account'), { code: 'consent_required' });
    restarted.players.deleteGuest(b, recovered.sessionToken, 'delete-guest');
    assert.throws(() => restarted.players.prepareRecoveryCode(b, replacement, 'recover-guest'), forbidden);
    assert.throws(() => restarted.players.readPlayer(b, recovered.sessionToken), forbidden);
  });

  test('the game receives only a project-local participant; exact roles and credentials cannot be substituted', async t => {
    const { identity: { host, players }, advance } = await fixture(t);
    const { projectId, administrator } = host.createProject(fields);
    const other = host.createProject(fields);
    const guest = players.createGuest(projectId);
    const admin = host.openStaffSession(projectId, administrator.credential);
    const account = createAccount(players, projectId, guest.sessionToken);
    const roles = ['game-author', 'operator', 'sponsor', 'signer', 'achievement-issuer', 'achievement-verifier', 'achievement-operator'];
    const staff = roles.map(role => {
      const grant = host.grantRole(projectId, admin.sessionToken, role);
      return { ...grant, ...host.openStaffSession(projectId, grant.credential) };
    });
    const ids = [guest.participantId, account.accountId, admin.staffId, ...staff.map(actor => actor.staffId)];
    assert.equal(new Set(ids).size, ids.length);

    for (const actor of [admin, ...staff]) {
      const role = actor.role;
      assert.deepEqual(host.requireRole(projectId, actor.sessionToken, role), { staffId: actor.staffId, role });
      for (const wrong of ['project-administrator', ...roles].filter(value => value !== role)) {
        assert.throws(() => host.requireRole(projectId, actor.sessionToken, wrong), forbidden);
      }
      assert.throws(() => host.requireRole(other.projectId, actor.sessionToken, role), forbidden);
      assert.throws(() => players.readPlayer(projectId, actor.sessionToken), forbidden);
      assert.throws(() => players.linkGuest(projectId, actor.sessionToken, newAccount(unissued)), forbidden);
      assert.throws(() => players.revokeSession(projectId, actor.sessionToken), forbidden);
    }
    for (const value of [account.sessionToken, account.recoveryCode, account.accountId, guest.participantId]) {
      assert.throws(() => host.requireRole(projectId, value, 'operator'), forbidden);
      assert.throws(() => host.grantRole(projectId, value, 'operator'), forbidden);
      assert.throws(() => host.openStaffSession(projectId, value), forbidden);
    }
    const operator = staff.find(actor => actor.role === 'operator');
    const staffOther = host.openStaffSession(other.projectId, other.administrator.credential);
    assert.throws(() => host.revokeRole(other.projectId, staffOther.sessionToken, operator.staffId), forbidden);
    assert.throws(() => host.requireRole(projectId, operator.credential, 'operator'), forbidden);
    assert.throws(() => host.grantRole(projectId, operator.sessionToken, 'signer'), forbidden);
    assert.throws(() => host.grantRole(projectId, admin.sessionToken, 'project-administrator'), forbidden);
    assert.throws(() => host.revokeStaffSession(projectId, account.sessionToken), forbidden);

    for (const bad of [
      { ...firstSave, credentials: account.recoveryCode },
      { ...firstSave, progress: { level: account.recoveryCode } },
      { ...firstSave, progress: { unregistered: 1 } },
      { ...firstSave, inventory: { lantern: 0 } },
    ]) assert.throws(() => host.savePlayer(projectId, account.sessionToken, 0, bad), { code: 'malformed' });
    host.savePlayer(projectId, account.sessionToken, 0, firstSave);
    const gameMessage = JSON.parse(JSON.stringify(host.gamePlayer(projectId, account.sessionToken)));
    assert.deepEqual(gameMessage, { participantId: guest.participantId });
    assert.throws(() => host.gamePlayer(other.projectId, account.sessionToken), forbidden);
    assert.throws(() => players.readPlayer(projectId, gameMessage.participantId), forbidden);

    host.revokeStaffSession(projectId, operator.sessionToken);
    assert.throws(() => host.requireRole(projectId, operator.sessionToken, 'operator'), forbidden);
    const fresh = host.openStaffSession(projectId, operator.credential);
    host.revokeRole(projectId, admin.sessionToken, operator.staffId);
    assert.throws(() => host.requireRole(projectId, fresh.sessionToken, 'operator'), forbidden);
    assert.throws(() => host.openStaffSession(projectId, operator.credential), forbidden);
    advance(1000);
    assert.throws(() => host.requireRole(projectId, admin.sessionToken, 'project-administrator'), forbidden);
  });
}

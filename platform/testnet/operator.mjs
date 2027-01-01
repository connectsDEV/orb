import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isHash } from '../offline-dispatch.mjs';
import { authorize, authorizeRecovery, checkBuild, checkScope, pin, preparationGaps, readBytes, readJson, requireMatch, requireReady } from './authorization.mjs';
import { openJournal, readEvidence, readJournal } from './journal.mjs';
import { assertPrivate, projectRoot, signerReady, signTransaction } from './signer.mjs';
import { prepareTransaction, submit, fund, checkNetwork, withRpcGuard } from './stellar.mjs';
import { acquire, corroborateInclusion, snapshot, validateCapture, validateSnapshot, verifyAbsence } from './audit.mjs';
import * as routing from './sponsor-routes.mjs';

// External role, browser and service workflows have their own admission paths.
const drivers = new Map([
  ['sponsor-routes', () => routing],
  ['hybrid-approval', () => import('./hybrid-approval.mjs')],
  ['shared-fleet', () => import('./shared-fleet.mjs')],
  ['confidential-wallet', () => import('./confidential-wallet.mjs')],
  ['metered-play', () => import('./metered-play.mjs')],
  ['sponsor-treasury', () => import('./sponsor-treasury.mjs')],
  ['guarded-markets', () => import('./guarded-markets.mjs')],
]);
const recordLimit = 16 * 1024 * 1024;
function store(path, value) {
  const bytes = Buffer.from(JSON.stringify(value));
  requireMatch(bytes.length <= recordLimit);
  writeFileSync(path, bytes, { flag: 'wx', flush: true });
}
const phaseNames = ['prepare', 'dispatch', 'observe', 'audit'];
const name = value => /^[A-Za-z0-9_-]{1,80}$/.test(value);
async function binding(review, hash) {
  requireMatch(isHash(hash) && pin(review) === hash && drivers.has(review.exercise));
  const driver = await drivers.get(review.exercise)();
  if (driver === routing) checkScope(review);
  const prepared = await driver.prepare(review);
  requireMatch(Array.isArray(prepared.intents) && Array.isArray(prepared.blockers));
  if (driver === routing) requireMatch(pin(prepared.intents) === pin(review.actions));
  const blockers = driver === routing ? prepared.blockers : [...prepared.blockers, ...preparationGaps(review)];
  return { driver, prepared: { ...prepared, blockers, reviewHash: hash } };
}
function settlement(review, action, evidence) {
  requireMatch(evidence.obligation === action.obligation && evidence.kind === action.kind &&
    ['applied', 'failed'].includes(evidence.status));
  return { network: review.network, resetAnchor: review.resetAnchor, outcome: evidence.status,
    transactionHash: evidence.hash, signer: action.signer, feePayer: action.feePayer, recipient: action.recipient,
    asset: action.asset, amount: evidence.status === 'applied' ? action.amount : '0', fees: evidence.serviceFee ?? evidence.fee,
    evidenceDigest: pin(evidence.raw), ledger: String(evidence.ledger), ledgerHash: evidence.ledgerHash,
    ledgerTime: evidence.ledgerTime };
}

function checkedCut({ review, grant, prepared, database, records }) {
  const run = readJournal(database, grant.id);
  requireReady(run && run.startedAt && run.records.every(row => row.state === 'applied'));
  requireMatch(run.pins.authorization === pin(grant) && run.reviewHash === pin(review) &&
    run.preparedHash === pin(prepared) && run.records.length === records.length);
  for (const [i, row] of run.records.entries()) {
    const { action, settlement: applied } = row;
    requireMatch(pin(action) === pin(review.actions[i]) && records[i].obligation === action.obligation &&
      applied.transactionHash === records[i].hash && applied.evidenceDigest === pin(records[i].raw) &&
      applied.amount === action.amount && applied.recipient === action.recipient);
  }
  const retained = kind => readEvidence(database, grant.id, kind);
  const cut = retained('cut');
  const replay = routing.retainAllocationCut(review, records, retained('opening').raw, retained('closing').raw);
  requireMatch(pin(cut) === pin(replay));
  return cut;
}

export async function run(phase, dir, hash) {
  requireMatch(phaseNames.includes(phase) && isAbsolute(dir) && isHash(hash));
  const project = projectRoot();
  requireMatch(process.platform === 'win32' && dirname(resolve(dir)) === project && name(basename(dir)));
  await assertPrivate(project);
  await assertPrivate(dir);
  const file = leaf => join(dir, leaf);
  const review = readJson(file('review.json'));
  requireMatch(review.runDir === resolve(dir));
  const { driver, prepared } = await binding(review, hash);
  const intended = pin(prepared);
  if (phase === 'prepare') {
    requireMatch(readdirSync(dir).length === 1);
    if (driver === routing) {
      checkBuild(review);
      requireMatch(dirname(review.identityDir) === project && name(basename(review.identityDir)));
      await assertPrivate(review.identityDir, review.bootstrapHash);
      requireMatch(pin(readJson(join(review.identityDir, 'public.json'))) === pin(review.roles));
    }
    store(file('prepared.json'), prepared);
    return { status: prepared.blockers.length ? 'held' : 'prepared', reviewHash: hash, preparedHash: intended };
  }
  requireMatch(pin(readJson(file('prepared.json'))) === intended);
  const record = i => file(`observation-${i}.json`);
  await assertPrivate(join(project, 'decisions'), review.bootstrapHash);
  const trusted = kind => readBytes(join(project, 'decisions', `${hash}.${kind}.sha256`), 64).toString('ascii');
  const database = join(project, 'project.sqlite');
  if (phase === 'audit') {
    const independent = readJson(file('independent.json'), 128 * 1024 * 1024);
    requireMatch(pin(independent) === trusted('audit'));
    if (driver === routing) requireMatch(independent.reviewDigest === pin(independent.review));
    const records = driver === routing ? review.actions.map((_, i) => readJson(record(i), recordLimit)) :
      readJson(file('records.json'), 128 * 1024 * 1024);
    const observations = await driver.observe(review, records);
    if (driver === routing) {
      const grant = readJson(file('grant.json'));
      observations.cut = checkedCut({ review, grant, prepared, database, records });
      const auditGuard = () => {
        checkBuild(review);
        if (existsSync(file('audit-read.json'))) {
          authorizeRecovery(review, prepared, grant, readJson(file('audit-read.json')), trusted('audit-read'), Date.now(), 'audit');
        } else {
          authorize(review, prepared, grant, readJson(file('decision.json')), trusted('owner'), 'audit', Date.now());
        }
      };
      observations.inclusionChecked = await withRpcGuard(auditGuard, () => corroborateInclusion(review, records));
    }
    const result = await driver.audit(review, observations, independent);
    const report = file(`audit-${pin(result)}.json`);
    if (existsSync(report)) requireMatch(pin(readJson(report, recordLimit)) === pin(result));
    else store(report, result);
    return { status: result.verified ? 'verified' : 'held', auditHash: pin(result) };
  }
  if (driver !== routing) {
    requireReady(phase === 'observe');
    const observations = await driver.observe(review, readJson(file('records.json'), 128 * 1024 * 1024));
    return { status: observations.missing?.length ? 'held' : 'observed', observationHash: pin(observations) };
  }
  let journal;
  function permission() {
    requireMatch(pin(readJson(file('review.json'))) === hash && pin(readJson(file('prepared.json'))) === intended);
    const grant = readJson(file('grant.json'));
    if (phase === 'observe' && existsSync(file('recovery.json'))) {
      authorizeRecovery(review, prepared, grant, readJson(file('recovery.json')), trusted('recovery'), Date.now());
    } else {
      authorize(review, prepared, grant, readJson(file('decision.json')), trusted('owner'), phase, Date.now());
    }
    if (existsSync(join(project, 'STOP'))) {
      journal?.stop();
      requireReady(phase === 'observe');
    }
    return grant;
  }
  const wasm = checkBuild(review);
  if (phase === 'observe') requireReady(existsSync(database));
  journal = openJournal(database);
  try {
    const grant = permission();
    if (phase === 'dispatch') {
      await signerReady(review, hash);
      requireMatch(pin(permission()) === pin(grant));
    }
    const current = () => journal.read(grant.id);
    let run = current();
    if (!run && phase === 'dispatch') run = journal.reserve(review, grant, Date.now());
    requireReady(run);
    requireMatch(run.reviewHash === hash && run.preparedHash === intended);
    if (phase === 'dispatch') journal.retain(grant.id, 'authorization', pin(grant));
    requireMatch(current().pins.authorization === pin(grant));
    const retain = (kind, value) => journal.retain(grant.id, kind, pin(value), value);
    const retained = kind => journal.evidence(grant.id, kind);
    const guard = () => {
      requireMatch(pin(permission()) === pin(grant));
      requireReady(trusted('signer') === hash);
      checkBuild(review);
      const state = current();
      requireReady(!state.stopped && (state.startedAt === null || Date.now() < state.startedAt + 3600000));
    };
    const guardRead = phase === 'dispatch' ? guard : () => requireMatch(pin(permission()) === pin(grant));
    const authorized = operation => withRpcGuard(guardRead, operation);
    if (phase === 'dispatch') {
      requireReady(run.records.some(r => r.state === 'reserved') &&
        run.records.every(r => r.state === 'reserved' || r.state === 'applied'));
      guard();
      await authorized(() => checkNetwork(review));
    }
    for (const [i, action] of review.actions.entries()) {
      const state = current().records[i];
      requireMatch(pin(state.action) === pin(action));
      if (state.state === 'applied') continue;
      const obligation = action.obligation;
      const idFile = file(`transaction-${i}.json`);
      let txHash = state.expectedHash;
      if (phase === 'dispatch') {
        requireReady(state.state === 'reserved');
        guard();
        if (action.kind === 'deposit' && review.actions[i - 1].kind === 'deploy') {
          // An auditor cannot reconstruct a pre-deposit balance from current state later.
          if (!current().pins.opening) retain('opening', await authorized(() => snapshot(review)));
          const opening = retained('opening');
          const raw = readJson(file('independent-opening.json'), recordLimit);
          requireMatch(pin(raw) === trusted('opening'));
          const other = validateSnapshot(review, raw);
          const entries = snapshot => [...snapshot.entries].sort((a, b) => a.keyXdr.localeCompare(b.keyXdr));
          requireMatch(pin(entries(opening)) === pin(entries(other)) &&
            BigInt(other.ledger) >= BigInt(current().records[i - 1].settlement.ledger));
        }
        if (action.kind === 'release') {
          const prior = current().records.slice(0, i).map((row, j) => {
            const receipt = readJson(record(j), recordLimit);
            requireMatch(row.settlement.transactionHash === receipt.hash && row.settlement.evidenceDigest === pin(receipt.raw));
            return receipt;
          });
          await driver.validateReleaseReservation(review, prior, retained('opening').raw);
        }
        const faucet = action.kind === 'fund';
        const tx = faucet ? null : await authorized(() => prepareTransaction(review, action, wasm));
        txHash = tx?.hash ?? null;
        guard();
        journal.claim(grant.id, obligation, txHash, Date.now());
        const beforeSend = ({ hash }) => {
          requireMatch(hash === txHash);
          guard();
          journal.check(grant.id, obligation, Date.now());
        };
        try {
          const signed = faucet ? null : await signTransaction(review, action, tx.xdr, review.identityDir, hash);
          const response = await authorized(() => faucet ? fund(review, action, beforeSend) :
            submit(review, action, signed, beforeSend));
          requireMatch(isHash(response.hash) && (faucet || response.hash === txHash));
          txHash = response.hash;
          store(idFile, { hash: txHash });
        } catch {
          // The durable claim predates signer handoff. Never authorize another send.
          return { status: 'unknown', obligation };
        }
        await delay(faucet ? 3000 : 12000);
      } else {
        if (state.state === 'reserved') break;
        requireReady(state.state === 'unknown');
        if (txHash === null) txHash = readJson(idFile).hash;
        if (existsSync(file(`absence-${i}.json`))) {
          const raw = readJson(file(`absence-${i}.json`), 128 * 1024 * 1024);
          requireMatch(pin(raw) === trusted(`absence-${i}`));
          const horizon = verifyAbsence(review, action, txHash, raw);
          journal.settle(grant.id, obligation, {
            network: review.network, resetAnchor: review.resetAnchor, outcome: 'not-applied', transactionHash: txHash,
            signer: action.signer, feePayer: action.feePayer, recipient: action.recipient, asset: action.asset,
            amount: '0', fees: '0', evidenceDigest: pin(raw), ledger: horizon.ledger, ledgerHash: horizon.ledgerHash,
            ledgerTime: horizon.ledgerTime,
          }, Date.now());
          return { status: 'not-applied', obligation };
        }
      }
      requireReady(isHash(txHash));
      requireMatch(pin(permission()) === pin(grant));
      let evidence;
      try {
        evidence = existsSync(record(i)) ? validateCapture(review, action, txHash, readJson(record(i), recordLimit).raw) :
          await authorized(() => acquire(review, action, txHash));
      } catch (error) {
        if (error.code === 'AUDIT_UNAVAILABLE') return { status: 'unknown', obligation };
        throw error;
      }
      requireMatch(evidence.hash === txHash);
      if (!existsSync(record(i))) store(record(i), { obligation, hash: txHash, raw: evidence.raw });
      journal.settle(grant.id, obligation, settlement(review, action, evidence), Date.now());
      requireReady(evidence.status === 'applied');
    }
    const complete = current().records.every(r => r.state === 'applied');
    if (complete && !current().pins.closing) {
      permission();
      retain('closing', await authorized(() => snapshot(review)));
    }
    if (complete) {
      const records = review.actions.map((_, i) => readJson(record(i), recordLimit));
      const observations = driver.observe(review, records);
      requireReady(!observations.missing.length);
      const cut = driver.retainAllocationCut(review, records, retained('opening').raw, retained('closing').raw);
      if (!current().pins.cut) retain('cut', cut);
      else requireMatch(pin(retained('cut')) === pin(cut));
    }
    if (!complete) return { status: 'held', reviewHash: hash };
    return { status: phase === 'observe' ? 'observed' : 'dispatched', reviewHash: hash };
  } finally {
    journal.close();
  }
}

if (import.meta.main) {
  try {
    requireMatch(process.argv.length === 5);
    const result = await run(...process.argv.slice(2));
    console.log(JSON.stringify(result));
    if (['unknown', 'held'].includes(result.status)) process.exitCode = 2;
  } catch (error) {
    const held = ['ENOENT', 'held', 'AUDIT_UNAVAILABLE'].includes(error.code);
    console.log(JSON.stringify({ status: held ? 'held' : 'conflict' }));
    process.exitCode = held ? 2 : 1;
  }
}

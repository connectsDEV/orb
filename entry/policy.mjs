import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { verifyFleetCapture } from '../platform/fleet/audit/verify.mjs';
import { auditSponsorRoutes, ROUTE_AUDIT_VERSION } from '../platform/routes/audit.mjs';
import { openSponsorRoutes, routeDigest, ROUTE_VERSION } from '../platform/routes/index.mjs';
import { routeFixture } from '../tools/stellar/routes-v2-fixture.mjs';

const root = new URL('../', import.meta.url);
const exec = promisify(execFile);
const source = 'synthetic-offline';
const projectId = 'entry-fixture';

function refusal(action, reason) {
  let message;
  assert.throws(action, error => {
    message = error.message;
    return reason.test(message);
  });
  return message;
}

function wDeposits(directory) {
  const f = routeFixture();
  const creator = {}, operator = {}, sponsorA = {}, sponsorB = {};
  const sponsors = new Map([['sponsor-a', sponsorA], ['sponsor-b', sponsorB]]);
  const base = { gameId: 'beacon', limitStroops: '1500' };
  const routes = [
    { ...base, campaignId: 'spring', routeId: '0', roomId: 'north', sponsorId: 'sponsor-a', source: f.sourceA,
      treasury: f.treasury, treasuryRouteId: f.treasuryRouteId },
    { ...base, campaignId: 'summer', routeId: '18446744073709551615', roomId: 'south', sponsorId: 'sponsor-b', source: f.sourceB,
      treasury: f.otherTreasury, treasuryRouteId: f.otherTreasuryRouteId },
  ];
  const [north, south] = routes;
  const deposits = [f.deposit(90, north.source, f.w(north.routeId), 1000), f.deposit(91, south.source, f.w(south.routeId), 500)];
  // Pin even the malformed event so the refusal exercises routing validation, not an absent digest.
  const wrongTag = f.deposit(92, north.source, f.w(north.routeId), 300, { eventTag: south.routeId });
  const opening = f.balances(Number(f.pins.resetAnchor.ledger), 25, 3000, 4500);
  const closing = f.balances(100, 1525, 3000, 4500);
  const approval = { version: ROUTE_VERSION, source, projectId, expiresAt: Number.MAX_SAFE_INTEGER, pins: f.pins, routes,
    opening: routeDigest(opening), captures: [...deposits, wrongTag].map(routeDigest), releases: [] };
  const manifest = { version: ROUTE_AUDIT_VERSION, routeVersion: ROUTE_VERSION, source, projectId, pins: f.pins,
    openingDigest: routeDigest(opening), closingDigest: routeDigest(closing),
    routes: routes.map(({ limitStroops: _, ...route }) => ({ ...route, retired: false })),
    deposits: [
      { routeId: north.routeId, amountStroops: '1000', digest: routeDigest(deposits[0]) },
      { routeId: south.routeId, amountStroops: '500', digest: routeDigest(deposits[1]) },
    ], releases: [] };
  const path = join(directory, 'routes.sqlite');
  // Reviewed synthetic bindings; a changed fixture must not approve itself.
  using book = openSponsorRoutes({ path, approval,
    approvedDigest: 'cd6f27b05a129bdbc445552f810ad211530fcf5801e051a17ca07b8d90837c3a' }, { creator, operator, sponsors });
  const refs = routes.map(route => book.issue(sponsors.get(route.sponsorId), route.routeId));
  assert.notEqual(refs[0].address, refs[1].address);
  assert.ok(refs.every(({ address, kind }, i) => address.startsWith('W') && address === f.w(routes[i].routeId) && kind === 'deposit-reference'));
  const scope = ({ gameId, campaignId, roomId }) => ({ projectId, gameId, campaignId, roomId });
  const crossRoom = refusal(() => book.credit(operator, scope(south), deposits[0]), /tag, source or room scope/);
  const tagMismatch = refusal(() => book.credit(operator, scope(north), wrongTag), /does not match/);
  for (const [i, route] of routes.entries()) book.credit(operator, scope(route), deposits[i]);
  const replay = refusal(() => book.credit(operator, scope(north), deposits[0]), /Replayed transaction or event coordinates/);
  const report = auditSponsorRoutes({ manifest, approvedDigest: '8742cd6396b27c8b64f1f27c92637b36faec85a1d329bf034958b82b6629bc4b',
    opening, closing, captures: deposits,
    allocations: book.auditCut(operator) });
  assert.equal(report.matches, true, 'W deposit route allocations and pool must match the reviewed synthetic XDR');
  assert.equal(report.pool.unattributedStroops, '0');
  const credits = report.allocations.map(({ observed }) => `${observed.creditedStroops} stroops to ${observed.roomId}`);
  return { title: 'W-address deposits',
    outcome: `Two W references credited ${credits.join(' and ')} in one pool; allocation and balance audit matched at ledger ${report.ledger} (${report.manifestDigest}).`,
    refusal: `Cross-room: ${crossRoom}. Wrong event tag: ${tagMismatch}. Replay: ${replay}.`,
    limitation: 'Unsigned synthetic Stellar XDR and fictional ledger balances; no transfer, fees paid, RPC, or public-ledger inclusion.' };
}

function wasm(name, readme) {
  const path = process.env[name];
  assert.ok(path && isAbsolute(path), `Set ${name} to an absolute path to the trusted local Wasm; see ${readme}`);
  return path;
}

async function cargo(args, env) {
  await exec('cargo', ['+1.97.1', 'test', '--offline', '--locked', ...args], { cwd: root, env });
}

async function hybridPolicy(directory, env) {
  const receipt = join(directory, 'hybrid.json');
  await cargo(['--manifest-path', 'contracts/policy/Cargo.toml', '--lib',
    'test::hybrid_acceptance::public_hybrid_operator_and_account_enforce_the_same_budget_and_key', '--', '--exact'],
  { ...env, BAGLE_HYBRID_AUDIT_OUT: receipt });
  const { approvalMode, dailyLimits, revision, spent, feeExposure, refusals } = JSON.parse(readFileSync(receipt, 'utf8'));
  return { title: 'Hybrid ML-DSA-65 coapproval',
    outcome: `${approvalMode} changed the daily cap ${dailyLimits.join(' → ')} through revision ${revision}; the matching Wasm account settled ${spent} asset units to the local merchant.`,
    refusal: `Missing coapproval: ${refusals.missingProof} Retired key: ${refusals.retiredKey} Stop: ${refusals.stopped}`,
    limitation: `Ephemeral synthetic keys, SDK-scoped administrator authority and local SAC only; ${feeExposure} stroops of synthetic fee exposure, no actual fees, Stellar transaction signature, or network quantum-safety claim.` };
}

async function fleetUpdate(directory, env, files) {
  const capturePath = join(directory, 'fleet.json');
  await cargo(['--manifest-path', 'contracts/fleet/Cargo.toml', '--test', 'fleet',
    'one_tag_switch_and_rollback_preserve_inventory_and_controls', '--', '--ignored', '--exact'],
  { ...env, BAGLE_FLEET_AUDIT_OUT: capturePath });
  const capture = JSON.parse(readFileSync(capturePath, 'utf8'));
  const report = verifyFleetCapture(capture, files);
  const steps = ['before', 'updated', 'rolledBack'].map(phase => capture.snapshots[phase]);
  const presentations = steps.map(({ epoch, issuers }) => `epoch ${epoch}: ${issuers.a.presentation.finish}`).join(' → ');
  return { title: 'Opt-in fleet update',
    outcome: `${report.mode} artifact and inventory comparison ${report.comparison}: two enrolled issuers followed ${presentations}; the pinned issuer stayed ${steps[1].issuers.pinned.presentation.finish}, and rollback retained both seasons' badges.`,
    refusal: `An otherwise eligible activation by the wrong principal was ${capture.unauthorizedActivation.result}; the tag remained at epoch ${capture.snapshots.unauthorized.epoch}.`,
    limitation: `Local Protocol ${capture.protocol}, synthetic SDK authority and presentation-only badges; operation ${report.operation}, testnet ${report.testnet}, and no network fees or deployment.` };
}

export async function run() {
  const env = { ...process.env, CARGO_NET_OFFLINE: 'true', RUSTUP_TOOLCHAIN: '1.97.1' };
  delete env.BAGLE_FLEET_ROOM_CHECKPOINTS;
  wasm('BAGLE_POLICY_TEST_WASM', 'platform/spending/README.md');
  const fleetReadme = 'platform/fleet/README.md';
  const files = { factory: wasm('BAGLE_FLEET_TEST_WASM', fleetReadme), classic: wasm('BAGLE_BADGE_V1_TEST_WASM', fleetReadme),
    foil: wasm('BAGLE_BADGE_V2_TEST_WASM', fleetReadme), verdict: wasm('BAGLE_VERDICT_TEST_WASM', fleetReadme) };
  const directory = mkdtempSync(join(tmpdir(), 'bagle-entry-policy-'));
  try {
    return [wDeposits(directory), await hybridPolicy(directory, env), await fleetUpdate(directory, env, files)];
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

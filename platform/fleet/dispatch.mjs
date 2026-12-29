import { createHash } from 'node:crypto';
import { costs, distinctPrincipals, exact, isHash, openOfflineDispatch } from '../offline-dispatch.mjs';
import { verifyFleetCapture } from './audit/verify.mjs';

export const FLEET_DISPATCH_VERSION = 'bagle/fleet/dispatch/v1';
export const fleetDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const exercise = 'seasonal-badges';
const executableKeys = ['factory', 'classic', 'foil', 'verdict'];
const roles = ['owner', 'creator', 'operator', 'issuer', 'reviewer', 'signer', 'feePayer', 'auditor'];
const feeOnly = value => costs(value) && value.assetStroops === '0' && value.usdMicros === '0';
const releaseId = value => Number.isInteger(value) && value > 0 && value <= 0xffff_ffff;
const validOperation = operation => operation === 'activate' || operation === 'rollback';
const obligation = (policy, epoch, operation) => fleetDigest([policy.factory, exercise, epoch, operation]);
const validCut = cut => exact(cut, ['epoch', 'tagHash']) && Number.isInteger(cut.epoch) && cut.epoch >= 0 && isHash(cut.tagHash);
const captureBindings = new WeakMap();

function actionValid(action, policy) {
  if (!exact(action, ['operation', 'releaseId', 'epoch', 'expectedActive', 'target', 'adapterId', 'costs', 'obligation']) ||
    !validOperation(action.operation)) return false;
  const activate = action.operation === 'activate';
  const { classic, foil } = policy.executables;
  return releaseId(action.releaseId) && action.epoch === (activate ? 0 : 1) &&
    action.expectedActive === (activate ? classic : foil) && action.target === (activate ? foil : classic) &&
    policy.adapters.includes(action.adapterId) && feeOnly(action.costs) &&
    action.obligation === obligation(policy, action.epoch, action.operation);
}

const profile = {
  version: FLEET_DISPATCH_VERSION,
  label: 'Offline fleet dispatch',
  digest: fleetDigest,
  requestMismatch: 'dispatch request does not match its reviewed adapter, fleet action or obligation',
  stopped: 'fixture stopped',
  consentRequired: 'separate exact signer, fee payer and release reviewer or rollback issuer consent required',
  reportFields: ['releaseId', 'before', 'after'],
  validPolicy: policy => exact(policy, ['version', 'source', 'exercise', 'network', 'factory', 'executables', 'adapters', 'ceilings']) &&
    policy.exercise === exercise && typeof policy.factory === 'string' && /^00000001[a-f0-9]{64}$/.test(policy.factory) &&
    exact(policy.executables, executableKeys) && executableKeys.every(key => isHash(policy.executables[key])) &&
    new Set(Object.values(policy.executables)).size === executableKeys.length && feeOnly(policy.ceilings),
  principals(principals, requireDispatch) {
    requireDispatch(exact(principals, roles) && distinctPrincipals(roles.map(role => principals[role])),
      'separate trusted host principals required');
    return { ...principals };
  },
  validGrant: (grant, policy) => grant.actions.length === 1 && grant.executableHash === policy.executables.factory &&
    actionValid(grant.actions[0], policy) && grant.parameterHash === fleetDigest(grant.actions[0]),
  claimScope: () => '',
  canConsent: (actor, actors) => actor === actors.signer || actor === actors.feePayer || actor === actors.reviewer || actor === actors.issuer,
  consentRole(actor, actors, action) {
    if (actor === actors.signer) return 'signer';
    if (actor === actors.feePayer) return 'feePayer';
    const role = action.operation === 'activate' ? 'reviewer' : 'issuer';
    return actor === actors[role] ? role : null;
  },
  stopScope(actor, actors, authorize) {
    authorize(actor, 'owner', 'creator', 'operator', 'issuer', 'feePayer');
  },
  checkPrerequisite(action, policy, lookupClaim, requireDispatch) {
    if (action.operation === 'rollback') {
      const activation = lookupClaim(obligation(policy, 0, 'activate'));
      requireDispatch(activation?.phase === 'confirmed' && activation.action.releaseId === action.releaseId,
        'rollback requires confirmed activation of the same release');
    }
  },
  validObservation: observation => isHash(observation.obligation) && releaseId(observation.releaseId) &&
    validCut(observation.before) && validCut(observation.after),
  checkObservation({ releaseId, before, after, outcome }, action, requireDispatch) {
    const confirmed = outcome === 'confirmed';
    requireDispatch(releaseId === action.releaseId && before.epoch === action.epoch && before.tagHash === action.expectedActive &&
      after.epoch === (confirmed ? action.epoch + 1 : action.epoch) && after.tagHash === (confirmed ? action.target : action.expectedActive),
    'observation does not match the reviewed fleet action');
  },
  bindEvidence(book, policy, attestReviewed) {
    captureBindings.set(book, { policy, attestReviewed });
  },
};

/** A local reservation journal only. Dispatch never signs, sends or contacts a network. */
export function openFleetDispatch(config, principals, clock = Date.now) {
  return openOfflineDispatch(config, principals, clock, profile);
}

/** Corroborate an offline rehearsal with the independent all-Wasm capture, not a ledger receipt. */
export function attestFleetCapture(book, auditor, { request, dispatchId, actual, observation, files }) {
  const result = verifyFleetCapture(observation, files);
  const binding = captureBindings.get(book);
  if (result.mode !== 'all-wasm' || !binding || observation.factory !== binding.policy.factory ||
    !executableKeys.every(key => observation.executables[key] === binding.policy.executables[key])) {
    throw new Error('Offline fleet dispatch: all-Wasm capture must match the bound policy');
  }
  const action = request?.action;
  if (!validOperation(action?.operation)) throw new Error('Offline fleet dispatch: missing reviewed fleet action');
  const { before, updated, rolledBack } = observation.snapshots;
  const [start, end] = action.operation === 'activate' ? [before, updated] : [updated, rolledBack];
  const cut = ({ epoch, tagHash }) => ({ epoch, tagHash });
  // The capture has no proposal ID. The requested release ID is only the local rehearsal reference.
  return binding.attestReviewed(auditor, request, { obligation: action.obligation, dispatchId, outcome: 'confirmed',
    evidenceDigest: fleetDigest([action.operation, observation.factory, observation.executables, start, end]), actual,
    releaseId: action.releaseId, before: cut(start), after: cut(end) });
}

import { costs, distinctPrincipals, exact, fixture, isHash, openOfflineDispatch } from '../offline-dispatch.mjs';
import { routeDigest } from './index.mjs';
import { uint } from '../../tools/stellar/routes-v2.mjs';

export const ROUTE_DISPATCH_VERSION = 'bagle/sponsor-routes/dispatch/v1';
const roles = ['owner', 'creator', 'operator', 'signer', 'feePayer', 'auditor'];
const releaseId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);

function actionValid(action, policy) {
  return exact(action, ['obligation', 'operation', 'routeId', 'sponsorId', 'account', 'feeAccount', 'recipient', 'adapterId', 'costs']) &&
    ((action.operation === 'deposit' && isHash(action.obligation)) ||
      (action.operation === 'release' && releaseId(action.obligation))) && uint(action.routeId, 64) &&
    fixture(action.sponsorId) && fixture(action.account) && fixture(action.feeAccount) && fixture(action.recipient) &&
    action.account !== action.feeAccount && action.account !== action.recipient && action.feeAccount !== action.recipient &&
    policy.adapters.includes(action.adapterId) && costs(action.costs) && action.costs.assetStroops !== '0';
}

const profile = {
  version: ROUTE_DISPATCH_VERSION,
  label: 'Offline W dispatch',
  digest: routeDigest,
  requestMismatch: 'dispatch request does not match its reviewed adapter, account, recipient or obligation',
  stopped: 'fixture or sponsor stopped',
  consentRequired: 'separate exact sponsor, signer and fee payer consent required',
  validPolicy: policy => exact(policy, ['version', 'source', 'exercise', 'network', 'projectId', 'poolId', 'epochId',
    'asset', 'adapters', 'ceilings']) && policy.exercise === 'w-routing' &&
    ['projectId', 'poolId', 'epochId'].every(key => fixture(policy[key])) && policy.asset === 'fixture:native-sac',
  principals(principals, requireDispatch) {
    requireDispatch(exact(principals, [...roles, 'sponsors']) && principals.sponsors instanceof Map &&
      principals.sponsors.size > 0 && [...principals.sponsors.keys()].every(fixture), 'separate trusted host principals required');
    const actors = { ...principals, sponsors: new Map(principals.sponsors) };
    requireDispatch(distinctPrincipals([...roles.map(role => actors[role]), ...actors.sponsors.values()]),
      'separate trusted host principals required');
    return actors;
  },
  validGrant: (grant, policy, actors) => grant.actions.every(action => actionValid(action, policy) && actors.sponsors.has(action.sponsorId)),
  claimScope: action => action.sponsorId,
  canConsent: (actor, actors) => actor === actors.signer || actor === actors.feePayer || [...actors.sponsors.values()].includes(actor),
  consentRole: (actor, actors, action) => actor === actors.sponsors.get(action.sponsorId) ? 'sponsor' : actor === actors.signer ? 'signer' :
    actor === actors.feePayer ? 'feePayer' : null,
  stopScope(actor, actors, authorize) {
    const sponsor = [...actors.sponsors].find(([, identity]) => identity === actor)?.[0];
    // All W actions require the one fee payer's consent.
    if (!sponsor) authorize(actor, 'owner', 'creator', 'operator', 'feePayer');
    return sponsor;
  },
  validObservation: ({ obligation }) => isHash(obligation) || releaseId(obligation),
};

/** One authoritative absolute SQLite path for offline dispatch; clock is trusted host time in milliseconds. */
export function openSponsorRouteDispatch(config, principals, clock = Date.now) {
  return openOfflineDispatch(config, principals, clock, profile);
}

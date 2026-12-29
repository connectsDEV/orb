import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deployment, evidence, meeting, participants, rpcTransaction } from '../../kit/ledger-fixture.mjs';
import { xlmSac } from '../../kit/ledger.mjs';
import { openCheckout, verdictEventSchema, verdictProfile } from '../../kit/products.mjs';

export const {Account, Address, Keypair, Networks, nativeToScVal, SorobanDataBuilder, StrKey, TransactionBuilder, xdr} =
  createRequire(new URL('../../kit/package.json', import.meta.url))('@stellar/stellar-sdk');
const testnet = Networks.TESTNET;
const contractAddress = value => Address.fromString(value).toScAddress();
const address = value => Address.fromString(value).toScVal();
const operation = (contract, functionName, args) => new xdr.InvokeContractArgs({
  contractAddress:contractAddress(contract), functionName, args,
});
const authorized = (call, subInvocations = []) => new xdr.SorobanAuthorizedInvocation({
  function:xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(call), subInvocations,
});
export const room = (meetingId = '1', event = null) => ({roomId:'12'.repeat(16), meetingId, event});
export const selector = (productId, version = 1, projectId = 'project') => ({projectId, buildId:'reviewed', productId, version});
export const otherEvent = {id:'second-ballot', version:3};
export const firstEvent = {id:'original-ballot', version:1};

export function signed(quote, key) {
  // Only the synthetic fixture's ephemeral test key can reach this test helper.
  const tx = TransactionBuilder.fromXDR(quote.unsignedXdr, testnet);
  tx.sign(key);
  return tx.toXdr();
}

function contractRecord(signedXdr, ledger, events, createdAt) {
  const tx = TransactionBuilder.fromXDR(signedXdr, testnet);
  return {...rpcTransaction(evidence(tx, ledger, events)), createdAt};
}

export function ordinaryRecord(quote, signedXdr, {failed = false, ...overrides} = {}) {
  const payment = result => xdr.OperationResult.opInner(xdr.OperationResultTr.payment(result));
  const results = [payment(xdr.PaymentResult.paymentSuccess()),
    payment(failed ? xdr.PaymentResult.paymentUnderfunded() : xdr.PaymentResult.paymentSuccess())];
  const result = new xdr.TransactionResult({feeCharged:200n, ext:xdr.TransactionResultExt.v0(),
    result:failed ? xdr.TransactionResultResult.txFailed(results) : xdr.TransactionResultResult.txSuccess(results)});
  return {status:failed ? 'FAILED' : 'SUCCESS', txHash:quote.hash, feeBump:false, ledger:quote.archiveLedger + 1,
    createdAt:1_001, envelopeXdr:signedXdr, resultXdr:result.toXDR('base64'), ...overrides};
}

export async function fixture(t, {aggregateFeeStroops = 6_000, maxFeeStroops = 1_500} = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'bagle-platform-checkout-'));
  const parties = participants();
  const installed = deployment(parties);
  const {pins, host, payer} = parties;
  const observations = new Map();
  const calls = [];
  const state = {now:1_000, ledger:15, sourceSequence:1n, fee:'1000', wrongCode:false, dropSecondAuth:false, beforeDeployment:null};
  const members = {signer:host.publicKey(), buyer:payer.publicKey(), author:pins.author, artist:pins.artist,
    otherBuyer:StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 93)),
    sponsor:StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 91)), owner:null, creator:null, auditor:null, operator:null};
  const keys = new Map();
  function identities(projectId) {
    return Object.fromEntries(Object.entries(members).map(([principalId, wallet]) => {
      const credential = {};
      const role = principalId === 'author' || principalId === 'artist' ? 'payee' :
        principalId === 'otherBuyer' ? 'buyer' : principalId;
      keys.set(credential, {principalId, projectId, role, address:wallet});
      return [principalId, credential];
    }));
  }
  const actors = identities('project');
  const others = identities('other');
  const bounds = {buildId:'reviewed', buildDigest:'a4'.repeat(32), release:pins, maxPriceStroops:'150000',
    maxFeeStroops, aggregateFeeStroops, expiresAt:1_400,
    events:[firstEvent, otherEvent].map(event => ({...event, schema:verdictEventSchema}))};
  const splits = [{address:pins.author, stroops:'30000'}, {address:pins.artist, stroops:'25000'}];
  const verdictSplit = [{address:pins.author, stroops:'80000'}, {address:pins.artist, stroops:'20000'}];

  async function fixtureRead({method, params}) {
    calls.push(method);
    switch (method) {
      case 'getNetwork': return {passphrase:testnet};
      case 'getHealth': return {status:'healthy'};
      case 'getLedgerEntries': {
        if (params.keys.length !== 1) {
          const archive = installed.ledgerEntries(params.keys);
          if (state.wrongCode) archive.entries[1].xdr = installed.instance.toXDR('base64');
          return archive;
        }
        const [key] = params.keys;
        const {accountId} = xdr.LedgerKey.fromXDR(key, 'base64').value;
        assert.ok([host, payer].some(signer => signer.xdrPublicKey().toXDR('base64') === accountId.toXDR('base64')));
        const entry = new xdr.AccountEntry({accountId, balance:10000000n, seqNum:state.sourceSequence, numSubEntries:0,
          inflationDest:null, flags:0, homeDomain:'', thresholds:Uint8Array.of(1, 1, 1, 1), signers:[], ext:xdr.AccountEntryExt.v0()});
        return {latestLedger:state.ledger, entries:[{key, xdr:xdr.LedgerEntryData.account(entry).toXDR('base64')}]};
      }
      case 'getLatestLedger': return {id:'dd'.repeat(32), sequence:state.ledger, closeTime:state.now};
      case 'getTransaction': {
        if (params.hash === pins.deployHash) {
          await state.beforeDeployment?.();
          return rpcTransaction(installed.record);
        }
        return observations.get(params.hash) ?? {status:'NOT_FOUND'};
      }
      case 'simulateTransaction': {
        const tx = TransactionBuilder.fromXDR(params.transaction, testnet);
        const call = tx.operations[0].func.value;
        const children = call.functionName.toString() === 'certify' ? verdictSplit.slice(0, state.dropSecondAuth ? 1 : 2)
          .map(({address:recipient, stroops}) => authorized(operation(xlmSac, 'transfer', [address(tx.source),
            address(recipient), nativeToScVal(BigInt(stroops), {type:'i128'})]))) : [];
        const entry = new xdr.SorobanAuthorizationEntry({credentials:xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
          rootInvocation:authorized(call, children)});
        return {latestLedger:state.ledger, minResourceFee:state.fee,
          transactionData:new SorobanDataBuilder().setResourceFee(state.fee).build().toXDR('base64'),
          results:[{auth:[entry.toXDR('base64')]}]};
      }
      default: assert.fail(`Unexpected fixture method ${method}. Ledger dispatch is prohibited.`);
    }
  }

  const opened = [];
  const open = () => {
    const checkout = openCheckout({directory, principals:keys, fixtureRead, clock:() => state.now});
    opened.push(checkout);
    return checkout;
  };
  const closed = new Set();
  async function close(checkout) { closed.add(checkout); await checkout.close(); }
  t.after(async () => {
    await Promise.all(opened.filter(checkout => !closed.has(checkout)).map(checkout => checkout.close()));
    await rm(directory, {recursive:true, force:true});
  });
  const checkout = open();
  checkout.pinRelease(actors.owner, {projectId:'project', ...bounds});
  checkout.pinRelease(others.owner, {projectId:'other', ...bounds});

  function configure(key, kind = 'ordinary', events = otherEvent, checkoutInstance = checkout) {
    const role = key.projectId === 'project' ? actors : others;
    const pin = checkoutInstance.pinProduct(role.creator, key, kind === 'ordinary' ? {kind, recipients:splits} :
      {kind, event:events, recipients:verdictSplit, profile:verdictProfile});
    for (const individual of [role.author, role.artist]) checkoutInstance.acceptSplit(individual, key, pin.pin);
    return pin;
  }

  return {actors, others, parties, checkout, open, close, state, bounds, calls, observations, configure, splits, verdictSplit,
    archiveContract(quote, signedXdr, expected, {dropSecondLeg = false} = {}) {
      const {events} = meeting(parties, quote.operation, expected);
      observations.set(quote.hash, contractRecord(signedXdr, state.ledger + 1,
        dropSecondLeg ? [events[0], ...events.slice(2)] : events, state.now + 1));
    }};
}

import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createHost, nativePath } from '../../games/ship/server.mjs';
import { loadPreset } from '../../games/ship/preset.mjs';
import { createSponsorship, maximumBallotPrompt, settlement } from '../rooms/sponsored.mjs';
import { charge, openSponsor } from '../sponsor/index.mjs';
import { describeOtari } from '../sponsor/otari.mjs';
import { CampaignBook } from './campaign.mjs';
import { assembleRun, captureStep, checkedLedger, replayFunding, validateDeposits, validateStage } from './capture.mjs';
import { authorize, checkSigner, readConfig, readCredential, readRecovery, reviewedCheckout, sha256 } from './operator-controls.mjs';
import { openFiles } from './operator-files.mjs';
import { corroborate, rpcClient } from './rpc.mjs';
import { openChannel } from './session.mjs';
import { verifyCapture } from './verify.mjs';

const id = () => randomBytes(16).toString('hex');
const study = 'Reply with the digit 1.';
const encode = value => Buffer.from(JSON.stringify(value));
const deposits = ['deposit-a','deposit-b'];
const stages = ['release','open','close','close_start','refund'];
const refused = 'Operator command refused. Check approval, phase and outstanding work.';
function requireThat(value) { if (!value) throw new Error(refused); }

export function openOperator(path, digest, directory, boundaries = {}) {
  const {rpc = rpcClient, reviewedCheckout: review = reviewedCheckout, authorize: sign = authorize, apiKey} = boundaries;
  const source = rpc === rpcClient ? 'stellar-rpc' : 'synthetic';
  const config = readConfig(path,digest);
  const {pins, routes, allowedSources, expiresAt, otari, signer, candidateRevision} = config;
  const {releaseId, capStroops} = pins;
  const files = openFiles(directory,releaseId,digest);
  const lifetime = new AbortController();
  let book, channel, meter, sponsorship, host, closed = false;
  function openMeter(settlementOnly, requireExisting = false) {
    return openSponsor({path:files.path('meter.sqlite'),sessionId:releaseId,capStroops,expiresAt,
      otari:settlementOnly ? otari : {...otari,apiKey},settlementOnly,requireExisting});
  }
  function dispose() {
    try { meter?.close(); } finally {
      try { channel?.close(); } finally { try { book?.close(); } finally { files.close(); } }
    }
  }
  try {
    book = new CampaignBook(files.campaignPath,{...pins,routes,allowedSources});
    channel = openChannel(files.path('channel.sqlite'),pins,book);
    const {phase} = channel.status();
    if (phase !== 'initial') {
      const allocation = book.allocation(releaseId);
      requireThat(allocation?.campaignId === pins.campaignId && allocation.amountStroops === capStroops &&
        (phase !== 'active' || allocation.state === 'released'));
      files.bindChannel(pins.instance);
    }
    if (files.read('started') || existsSync(files.path('meter.sqlite'))) meter = openMeter(true,true);
  } catch (error) { dispose(); throw error; }

  function current(recovery = false) {
    requireThat(sha256(readFileSync(path)) === digest);
    if (Date.now() >= expiresAt) {
      requireThat(recovery);
      readRecovery(digest,releaseId);
    }
  }
  function stop() {
    lifetime.abort();
    sponsorship?.stop();
    meter?.stop();
  }
  function status() {
    const state = channel.status();
    const {phase,authorizedStroops,effectiveAt} = state;
    const balance = meter?.snapshot();
    return {phase,effectiveAt,capStroops,authorizedStroops,heldStroops:balance?.heldStroops ?? '0',
      pendingAuthorization:meter?.offeredAuthorization()?.authorizationId ?? null,
      measurements:meter?.evidence().gateway.measurements.map(m=>m.totals) ?? [],
      ...settlement(state,capStroops),
      campaigns:routes.map(route=>book.balance(route.campaignId))};
  }
  function saved(kind,hash) {
    const bytes = files.read(`${kind}.json`);
    if (!bytes) return null;
    const record = JSON.parse(bytes);
    requireThat(record.source === source && record.digest === sha256(encode(record.capture)) &&
      bytes.equals(encode(record)) && (!hash || record.capture.transaction.hash === hash));
    validateStage(config,kind,record.capture);
    return record.capture;
  }
  function archive(kind,capture) {
    files.write(`${kind}.json`,encode({source,digest:sha256(encode(capture)),capture}));
  }
  function history() {
    const {observations} = channel.status();
    const captures = {};
    for (const kind of [...deposits,...Object.keys(observations)]) {
      captures[kind] = saved(kind,observations[kind]);
      requireThat(captures[kind]);
    }
    return captures;
  }
  async function credit(hashes) {
    current();
    const request = rpc(config.rpc);
    const captures = {}, fresh = [];
    for (const [i,kind] of deposits.entries()) {
      captures[kind] = saved(kind,hashes[i]);
      if (!captures[kind]) {
        fresh.push(kind);
        captures[kind] = await captureStep(request,pins,kind,hashes[i]);
      }
    }
    current();
    applyDeposits(captures,fresh);
  }
  function applyDeposits(captures,fresh = []) {
    const transfers = validateDeposits(config,captures);
    files.bindPair(...transfers.map(transfer=>transfer.transactionHash));
    for (const kind of fresh) archive(kind,captures[kind]);
    for (const transfer of transfers) book.credit(transfer);
  }
  async function observe(kind,hash) {
    const previous = channel.status().observations[kind];
    const stored = saved(kind,hash);
    if (previous) { requireThat(stored && hash === previous); return; }
    const capture = stored ?? await captureStep(rpc(config.rpc),pins,kind,hash);
    validateStage(config,kind,capture);
    if (kind === 'release') replayFunding(config,{...history(),release:capture});
    channel.observe(kind,capture,()=>{ if (!stored) archive(kind,capture); });
  }
  function operation(op,recovery = false) {
    const name = `${op.kind}.operation.json`, bytes = encode(op);
    const old = files.read(name);
    if (old) requireThat(recovery && old.equals(bytes));
    else files.write(name,bytes);
    return {path:files.path(name),digest:sha256(bytes)};
  }
  async function prepare(kind) {
    current(kind === 'close' || kind === 'refund');
    if (kind === 'release') {
      requireThat(channel.status().phase === 'initial');
      applyDeposits(history());
      files.bindChannel(pins.instance);
      return operation(channel.prepareRelease());
    }
    if (kind === 'open') return operation(channel.prepareOpen(config.salt));
    if (kind === 'close') {
      requireThat(channel.status().phase === 'active');
      if (!meter) { requireThat(lifetime.signal.aborted); meter = openMeter(true); }
      return operation(channel.prepareClose(meter));
    }
    requireThat(kind === 'refund' && channel.status().phase === 'refund-pending');
    const ledger = await checkedLedger(rpc(config.rpc),pins);
    current(true);
    return operation(channel.prepareRefund(ledger));
  }
  async function start(match) {
    current();
    requireThat(config.purpose === (match ? 'match' : 'meter') && !meter && !files.read('started') &&
      !lifetime.signal.aborted && channel.status().phase === 'active' && channel.status().authorizedStroops === '0' &&
      !book.balance(pins.campaignId).stopped && charge(otari.maximumPromptTokens,otari.maximumOutputTokens)<=BigInt(capStroops));
    const messages = [{role:'user',content:match ? maximumBallotPrompt : study}];
    requireThat(describeOtari(otari).shape(messages));
    review(candidateRevision);
    checkSigner(signer);
    requireThat(loadPreset(nativePath).roster.some(seat=>seat.ai && seat.id === config.seatId));
    const captures = history();
    requireThat(captures.open);
    replayFunding(config,captures);
    current();
    meter = openMeter(false);
    const balance = meter.snapshot();
    requireThat(!balance.stopReason && balance.heldStroops === '0' && balance.authorizedStroops === '0' &&
      !balance.pendingAuthorization && !meter.evidence().operator.attempts.length);
    files.write('started',Buffer.from(digest));
    const issue = (request,signal) => { current(); return sign(signer,request,signal); };
    if (match) {
      try {
        sponsorship = createSponsorship({name:config.name,meter,channel,authorize:issue,seatId:config.seatId,runId:releaseId,expiresAt});
        host = createHost({sponsorship});
        host.listen(48372,'127.0.0.1');
        await once(host,'listening');
        return;
      } catch (error) { stop(); throw error; }
    }
    try {
      current();
      const signal = AbortSignal.any([lifetime.signal,AbortSignal.timeout(Math.min(25000,expiresAt-Date.now()))]);
      const measured = await meter.run({seatId:id(),decisionId:id(),attemptId:id(),signal,
        messages});
      requireThat(!signal.aborted && measured.status === 'measured' && measured.text.trim() === '1' && measured.chargeStroops !== '0');
      const request = channel.request(meter);
      requireThat(request);
      const credential = await issue(request,signal);
      signal.throwIfAborted();
      channel.accept(meter,credential);
    } finally { stop(); }
  }
  async function exportRun() {
    current();
    requireThat(source === 'stellar-rpc' && config.purpose === 'match' && meter?.matchFinished() &&
      channel.status().phase === 'reconciled' && meter.snapshot().heldStroops === '0' && !meter.offeredAuthorization() &&
      !files.read('recorded.json'));
    review(candidateRevision);
    const captures = history();
    for (const kind of stages) requireThat(!!captures[kind] === !!files.read(`${kind}.json`));
    const crew = new URL('../../games/ship/crew/',import.meta.url);
    const lock = readFileSync(new URL('crew.lock.json',crew));
    const harness = JSON.parse(lock).selections.find(s=>s.slot === 'harness').pin.digest;
    requireThat(sha256(readFileSync(new URL(`artifacts/${harness}.bin`,crew))) === harness);
    const inputs = {'crew-lock':sha256(lock),'game-harness':harness,'operator-config':digest};
    const bytes = encode(assembleRun({config,captures,meterEvidence:meter.evidence(),capturedAt:new Date().toISOString(),inputs,source}));
    const verified = verifyCapture(bytes);
    requireThat(await corroborate(verified.run,rpcClient(config.rpc)) === 'corroborated');
    files.write('recorded.json',bytes);
    return {digest:verified.digest};
  }
  async function execute(line) {
    requireThat(!closed);
    const [cmd,a,b,...extra] = line.trim().split(/\s+/);
    requireThat(!extra.length);
    if (cmd === 'status' && !a) return status();
    if (cmd === 'stop' && !a) stop();
    else if (cmd === 'deposits' && b) await credit([a,b]);
    else if (cmd === 'observe' && stages.includes(a) && b) await observe(a,b);
    else if (cmd === 'funding' && !a) return replayFunding(config,history());
    else if (cmd === 'prepare' && !b) return prepare(a);
    else if (cmd === 'recover' && b === 'confirmed-not-executed') {
      current(true);
      return operation(channel.recoverPrepared({allocation:releaseId,kind:a,confirmedNotExecuted:true}),true);
    } else if ((cmd === 'meter' || cmd === 'play') && !a) await start(cmd === 'play');
    else if (cmd === 'reconcile' && a) {
      current(true);
      const intent = meter?.pendingAuthorization();
      requireThat(intent);
      if (a === 'unsigned') {
        requireThat(b === intent.authorizationId && channel.status().authorizedStroops === meter.snapshot().authorizedStroops);
        requireThat(meter.abandonUnsignedAuthorization(intent) === 'released');
      } else { requireThat(!b); channel.accept(meter,readCredential(a)); }
    } else if (cmd === 'export' && !a) return exportRun();
    else throw new Error(refused);
    return status();
  }
  async function close() {
    if (closed) return;
    closed = true;
    try {
      stop();
      if (host) {
        const done = new Promise(resolve=>host.close(resolve));
        host.closeAllConnections();
        await done;
        await host.drain();
      }
      await sponsorship?.drain();
    } finally { dispose(); }
  }
  return {execute,stop,close};
}

async function main(args) {
  const apiKey = process.env.BAGLE_OTARI_KEY;
  delete process.env.BAGLE_OTARI_KEY;
  requireThat(args.length === 3);
  const operator = openOperator(...args,{apiKey});
  const input = createInterface({input:process.stdin,terminal:false});
  let pending = Promise.resolve(), quitting = false;
  function quit() { quitting = true; operator.stop(); input.close(); process.stdin.pause(); }
  process.once('SIGINT',quit);
  process.once('SIGTERM',quit);
  try {
    const done = once(input,'close');
    input.on('line',line=>{
      if (quitting) return;
      if (line.trim() === 'quit') return quit();
      if (line.trim() === 'stop') { operator.stop(); console.log('Stopped.'); return; }
      pending = pending.then(async()=>{
        if (!quitting) console.log(JSON.stringify(await operator.execute(line)));
      }).catch(()=>console.error(refused));
    });
    await done;
    quit();
    await pending;
  } finally { await operator.close(); }
}
if (import.meta.main) main(process.argv.slice(2)).catch(()=>{ console.error(refused); process.exitCode = 1; });

// The endpoint comes from the judge, never from a shared bundle. Only ledger numbers,
// transaction hashes and the asset contract identifier may leave this machine.
export function rpcClient(endpoint) {
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('Supply an HTTPS RPC URL without credentials or query parameters.');
  }
  let id = 0;
  const end = Date.now() + 30000;
  return async (method, params = {}) => {
    const remaining = end - Date.now();
    if (remaining <= 0) return null;
    const nonce = ++id;
    const body = JSON.stringify({jsonrpc:'2.0', id:nonce, method, params});
    let message;
    try {
      const response = await fetch(url, {method:'POST', body, headers:{'Content-Type':'application/json'},
        redirect:'error', signal:AbortSignal.timeout(Math.min(5000, remaining))});
      if (!response.ok) return null;
      message = await response.json();
    } catch (error) {
      if (error instanceof TypeError || error instanceof SyntaxError || error.name === 'TimeoutError') return null;
      throw error;
    }
    return message?.id === nonce && message.jsonrpc === '2.0' && !message.error ? message.result : null;
  };
}

export async function corroborate(run, request) {
  const { chain, transactions } = run.ledger;
  let complete = true;
  function match(actual, expected, what) {
    if (actual == null) complete = false;
    else if (actual !== expected) throw new Error(`RPC conflict: ${what}.`);
  }
  const network = await request('getNetwork');
  if (!network?.passphrase) return 'unavailable';
  match(network.passphrase, chain.networkPassphrase, 'network');
  if ((await request('getHealth'))?.status !== 'healthy') return 'unavailable';

  // A current contract query cannot substitute for state captured at the close ledger.
  for (const [sequence, hash] of [[chain.resetAnchor.ledger, chain.resetAnchor.ledgerHash], [chain.evidenceLedger, chain.evidenceLedgerHash]]) {
    const data = await request('getLedgers', {startLedger:Number(sequence), pagination:{limit:1}});
    const ledger = data?.ledgers?.[0];
    match(ledger?.sequence, Number(sequence), 'ledger sequence');
    match(ledger?.hash, hash, 'ledger anchor');
  }
  const byLedger = new Map();
  const {credits, accounting} = run.operator;
  const refs = [...credits.map(c => c.deposit), accounting.release, ...accounting.movements.map(m => m.evidence)];
  const ledgers = new Map(transactions.map(t => [t.hash, Number(t.ledger)]));
  for (const ref of refs) {
    const number = ledgers.get(ref.transactionHash);
    if (!byLedger.has(number)) byLedger.set(number, new Map());
    byLedger.get(number).set(ref.eventId, ref.transactionHash);
  }
  for (const tx of transactions) {
    const live = await request('getTransaction', {hash:tx.hash});
    if (!live || live.status === 'NOT_FOUND') { complete = false; continue; }
    match(live.status, 'SUCCESS', 'transaction result');
    match(live.ledger, Number(tx.ledger), 'transaction ledger');
    match(live.envelopeXdr, tx.envelopeXdr, 'transaction envelope');
    match(live.resultXdr, tx.resultXdr, 'transaction result bytes');
    match(live.resultMetaXdr, tx.metaXdr, 'transaction metadata');
  }
  for (const [number, expected] of byLedger) {
    const result = await request('getEvents', {startLedger:number, endLedger:number+1,
      filters:[{contractIds:[chain.xlmSac]}], pagination:{limit:10000}});
    if (!Array.isArray(result?.events)) { complete = false; continue; }
    for (const event of result.events) {
      if (!expected.has(event.id)) continue;
      match(event.ledger, number, 'event ledger');
      match(event.contractId, chain.xlmSac, 'event contract');
      match(event.txHash, expected.get(event.id), 'event transaction');
      expected.delete(event.id);
    }
    if (expected.size) {
      if (result.events.length < 10000 && result.oldestLedger <= number && number <= result.latestLedger)
        throw new Error('RPC conflict: missing event in retained ledger.');
      complete = false;
    }
  }
  return complete ? 'corroborated' : 'unavailable';
}

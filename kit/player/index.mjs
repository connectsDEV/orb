import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as sleep } from 'node:timers/promises';
import { action, empty, errorCode, pairSecret, refuse, tools } from './wire.mjs';

const secret = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest('hex');
const equal = (a, b) => a?.seatId === b?.seatId && a?.generation === b?.generation;
const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/;
const json = (response, status, body) => {
  if (!response.destroyed) response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
};

async function readBody(request) {
  try {
    if (request.headers['content-type'] !== 'application/json') refuse('malformed');
    const chunks = [];
    let bytes = 0;
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > 128 * 1024) refuse('malformed');
      chunks.push(chunk);
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)));
  } catch { return refuse('malformed'); }
}

/**
 * One trusted local player UI for an already admitted human and seat. `authorizeHuman`
 * must revalidate the current player session and return its immutable participant ID.
 * `connectAgent` returns a fresh participant client bound to this scope, not an operator.
 * `seatAuthority` reads the host's current binding without extending member activity.
 * No identity/room credentials are accepted from the UI or passed to the stdio bridge.
 */
export async function listenPlayerPairing({ scope, selection, seatId, participantId, authorizeHuman,
  operator, human, admit, connectAgent, seatAuthority, clock = Date.now, codeTtlMs = 45_000, leaseTtlMs = 120_000,
}) {
  if (typeof seatAuthority !== 'function' || !Number.isSafeInteger(codeTtlMs) || codeTtlMs < 1 || codeTtlMs > 60_000 ||
      !Number.isSafeInteger(leaseTtlMs) || leaseTtlMs < 1 || leaseTtlMs > 300_000) refuse('malformed');
  const ownsSession = async () => {
    try { return await authorizeHuman() === participantId; }
    catch { return false; }
  };
  if (!participantId || !await ownsSession()) refuse('forbidden');
  const initial = await human.request('snapshot', {});
  let humanBinding = initial.result.authority;
  if (humanBinding?.seatId !== seatId || ['projectId', 'buildId', 'roomId'].some(key => initial.scope[key] !== scope[key])) refuse('forbidden');
  scope = Object.freeze({ projectId: scope.projectId, buildId: scope.buildId, roomId: scope.roomId });
  selection = Object.freeze({ gameId: selection.gameId, definitionVersion: selection.definitionVersion });
  const uiKey = secret();
  const files = new Map(await Promise.all([
    ['/', './ui.html', 'text/html; charset=utf-8'], ['/ui.mjs', './ui.mjs', 'text/javascript; charset=utf-8'],
    ['/ui.css', './ui.css', 'text/css; charset=utf-8'],
  ].map(async ([path, file, type]) => [path, { type, body: await readFile(new URL(file, import.meta.url)) }])));
  let pending, session, closing;
  let consentEpoch = 0;
  let tail = Promise.resolve();
  const order = work => {
    const result = tail.then(work);
    tail = result.catch(() => {});
    return result;
  };
  const scopeOf = record => ({ scope, agentId: record.agentId, expiresAtMs: record.expiresAtMs });

  function end(record, code) {
    if (!record || record.ended) return;
    record.ended = code;
    record.outcomes = null;
    record.stop.abort();
  }

  function check(record) {
    if (record.consentEpoch !== consentEpoch) end(record, 'revoked');
    if (record.expiresAtMs <= clock()) end(record, 'expired');
    if (record.ended) refuse(record.ended);
  }

  async function ensure(record) {
    check(record);
    if (!await ownsSession()) end(record, 'revoked');
    check(record);
  }

  async function claim(client, expiresAtMs, authorizeClaim) {
    const { result: offer } = await operator.request('offer', { seatId, memberId: client.memberId, expiresAtMs }, scope);
    if (authorizeClaim) await authorizeClaim();
    return (await client.request('claim', { offerId: offer.offerId }, scope)).result;
  }

  // Do not transfer the seat while its old effect is unresolved. The room owns
  // this drain; an unsuccessful fence or missing response is never a success.
  async function handback(record) {
    if (record.done) return 'left';
    if (record.agent) {
      if (record.binding) {
        try { await operator.request('revoke', record.binding, scope); }
        catch (error) { if (error?.code !== 'revoked') return 'draining'; }
      }
      try { if (record.agent.memberId) await record.agent.request('leave', {}); }
      catch (error) { if (!['revoked', 'forbidden', 'closed'].includes(error?.code)) return 'draining'; }
      await record.agent.disconnect().catch(() => {});
      record.agent = null;
    }
    if (!record.displacedHuman || !await ownsSession()) {
      record.done = true;
      return 'left';
    }
    try {
      humanBinding = (await human.request('snapshot', {})).result.authority ?? await claim(human, clock() + 5000, async () => {
        if (!await ownsSession()) refuse('forbidden');
      });
      if (humanBinding.seatId !== seatId) return 'draining';
      record.done = true;
      return 'left';
    } catch { return 'draining'; }
  }

  async function redeem(value) {
    if (!pairSecret.test(value ?? '') || !pending || pending.code !== digest(value)) refuse('forbidden');
    const offer = pending;
    pending = null; // consume even if an uncertain room command follows
    if (offer.expiresAtMs <= clock()) refuse('expired');
    if (!await ownsSession()) refuse('forbidden');
    if (offer.consentEpoch !== consentEpoch) refuse('revoked');
    const proof = secret();
    const record = session = { agentId: offer.agentId, expiresAtMs: clock() + leaseTtlMs, consentEpoch,
      proof: digest(proof), stop: new AbortController() };
    try {
      record.agent = await connectAgent(record.agentId, scope);
      const admission = await admit(scope, record.agentId, record.expiresAtMs);
      await record.agent.request('join', { ...selection, admission }, scope);
      await ensure(record);
      // Only the currently bound human may surrender the generation consented to.
      // Host revocation accepts an already vacant generation; it cannot prove this transfer.
      const { result } = await human.request('revoke', offer.humanBinding, scope);
      record.displacedHuman = true;
      if (result.status !== 'vacant') refuse('pending_effect');
      await ensure(record);
      record.binding = await claim(record.agent, record.expiresAtMs, () => ensure(record));
      await ensure(record);
      return { proof };
    } catch (error) {
      end(record, errorCode(error) === 'expired' ? 'expired' : 'revoked');
      await handback(record);
      throw error;
    }
  }

  async function inspect(record, events) {
    await ensure(record);
    const { result: projection, serverTimeMs } = await record.agent.request('snapshot', {});
    await ensure(record);
    if (!equal(projection.authority, record.binding)) {
      end(record, 'revoked');
      refuse('revoked');
    }
    return { ...scopeOf(record), projection, serverTimeMs, ...(events && { events }) };
  }

  async function call(record, tool, input, signal) {
    if (tool === 'game_wait') {
      const deadline = performance.now() + input.timeoutMs;
      for (;;) {
        const result = await order(async () => {
          await ensure(record);
          if (signal.aborted) refuse('unavailable');
          const events = record.outcomes ?? (await record.agent.poll()).map(message => message.result)
            .filter(event => !['offer', 'projection'].includes(event.name));
          try {
            const observation = await inspect(record, events);
            if (signal.aborted) refuse('unavailable');
            record.outcomes = null;
            return observation;
          } catch (error) {
            // A poll consumes its pushes even when the following snapshot fails.
            // Keep only terminal outcomes, which belong to this exact generation.
            // Other directed events may no longer be authorized by the next snapshot.
            if (!record.ended && !record.outcomes) {
              const outcomes = events.filter(event => event.name === 'outcome');
              if (outcomes.length) record.outcomes = outcomes;
            }
            throw error;
          }
        });
        const remaining = deadline - performance.now();
        if (result.events.length || remaining <= 0 || signal.aborted) return result;
        await sleep(Math.min(100, remaining), undefined, { signal: AbortSignal.any([record.stop.signal, signal]) }).catch(() => {});
      }
    }
    if (tool === 'game_leave') {
      end(record, 'revoked');
      return order(async () => ({ status: await handback(record) }));
    }
    return order(async () => {
      if (tool === 'game_observe') return inspect(record);
      await ensure(record);
      let result;
      try { ({ result } = await record.agent.request('action', { ...input, ...record.binding })); }
      catch (error) {
        // The room means the decision deadline; the bridge checks lease expiry separately.
        if (error?.code === 'expired') {
          await ensure(record);
          refuse('decision_expired');
        }
        throw error;
      }
      await ensure(record);
      return result;
    });
  }

  async function ui(path, input) {
    if (path === '/ui/revoke') {
      consentEpoch++;
      pending = null;
      end(session, 'revoked');
      return order(async () => ({ status: session ? await handback(session) : 'left' }));
    }
    const requestedEpoch = consentEpoch;
    return order(async () => {
      if (!await ownsSession()) refuse('forbidden');
      if (path === '/ui/pair') {
        if (session && !session.done) refuse('unavailable');
        const current = (await human.request('snapshot', {})).result.authority;
        if (current?.seatId !== seatId || requestedEpoch !== consentEpoch) refuse('revoked');
        humanBinding = current;
        const pairCode = secret();
        pending = { code: digest(pairCode), agentId: randomUUID(), expiresAtMs: clock() + codeTtlMs, consentEpoch, humanBinding };
        return { pairCode, ...scopeOf(pending), seatId };
      }
      if (path === '/ui/action') {
        const projection = (await human.request('snapshot', {})).result;
        if (!equal(projection.authority, humanBinding) || !projection.authority) refuse('revoked');
        if (!await ownsSession()) refuse('forbidden');
        return (await human.request('action', { ...input, ...humanBinding })).result;
      }
      const { result: projection } = await human.request('snapshot', {});
      if (session && !session.ended) {
        const live = await seatAuthority(scope, seatId);
        if (session.expiresAtMs <= clock()) end(session, 'expired');
        else if (!equal(live, session.binding)) end(session, 'revoked');
      }
      const active = session && !session.ended ? { ...scopeOf(session), authority: session.binding } : null;
      return { scope, seatId, projection, active, draining: !!(session?.ended && !session.done) };
    });
  }

  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('Referrer-Policy', 'no-referrer');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const stop = new AbortController();
    response.once('close', () => stop.abort());
    try {
      if (request.headers.host !== authorityHost ||
          (request.headers.origin && request.headers.origin !== origin)) refuse('forbidden');
      const path = request.url;
      if (request.method === 'GET' && files.has(path)) {
        const { body, type } = files.get(path);
        response.writeHead(200, { 'Content-Type': type }).end(body);
        return;
      }
      if (closing || request.method !== 'POST') refuse('forbidden');
      const token = bearer.exec(request.headers.authorization ?? '')?.[1];
      if (path === '/pair') {
        if (!token || !empty.safeParse(await readBody(request)).success) refuse('forbidden');
        json(response, 200, await order(() => redeem(token)));
        return;
      }
      if (['/ui/pair', '/ui/revoke', '/ui/state', '/ui/action'].includes(path)) {
        if (token !== uiKey) refuse('forbidden');
        const parsed = (path === '/ui/action' ? action : empty).safeParse(await readBody(request));
        if (!parsed.success) refuse('malformed');
        json(response, 200, await ui(path, parsed.data));
        return;
      }
      const record = session;
      const tool = path?.slice('/tool/'.length);
      if (!path?.startsWith('/tool/') || !Object.hasOwn(tools, tool) || !record || !token ||
          record.proof !== digest(token)) refuse('forbidden');
      check(record);
      const parsed = tools[tool].schema.safeParse(await readBody(request));
      if (!parsed.success) refuse('malformed');
      try { json(response, 200, await call(record, tool, parsed.data, stop.signal)); }
      catch (error) {
        if (['revoked', 'forbidden', 'closed'].includes(errorCode(error))) end(record, 'revoked');
        throw error;
      }
    } catch (error) { json(response, 400, { error: errorCode(error) }); }
  });
  let origin, authorityHost;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  authorityHost = `127.0.0.1:${server.address().port}`;
  origin = `http://${authorityHost}`;
  let reconciling = false;
  const timer = setInterval(() => {
    if (reconciling || !session || session.done) return;
    reconciling = true;
    const record = session;
    if (record.expiresAtMs <= clock()) end(record, 'expired');
    order(async () => {
      if (!record.ended && !await ownsSession()) end(record, 'revoked');
      if (record.ended) await handback(record);
    }).finally(() => { reconciling = false; }).catch(() => {});
  }, 100);
  timer.unref();
  return Object.freeze({
    origin, uiUrl: `${origin}/#${uiKey}`,
    close() {
      closing ??= (async () => {
        clearInterval(timer);
        consentEpoch++;
        pending = null;
        end(session, 'closed');
        const stopped = new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
        server.closeAllConnections();
        await stopped;
        await order(() => session && handback(session));
      })();
      return closing;
    },
  });
}

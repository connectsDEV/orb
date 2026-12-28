const prefix = '/bagle/v1/';
const invitePattern = /^#bagle=([0-9a-f]{32})\.([0-9a-f]{64})$/;

export class KitError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'KitError';
    this.status = status;
  }
}

// Game authors supply public text only. This validator does not redact game state.
export function validateView({ seat, choices, observations }) {
  if (!Number.isInteger(seat) || seat < 1 || seat > 7 || !Array.isArray(choices) ||
      choices.length < 1 || choices.length > 7 || !Array.isArray(observations) || observations.length > 128) {
    throw new TypeError('Expected a seat, 1–7 legal choices and up to 128 public observations.');
  }
  const seen = new Set();
  for (const choice of choices) {
    if (typeof choice !== 'string' || (choice !== 'skip' && !/^seat-[1-7]$/.test(choice)) ||
        choice === `seat-${seat}` || seen.has(choice)) throw new TypeError('Invalid or repeated seat choice.');
    seen.add(choice);
  }
  for (const line of observations) {
    if (typeof line !== 'string' || line.length > 512) throw new TypeError('Invalid public observation.');
  }
}

async function request(command, body, token, { keepalive = false, signal } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(prefix + command, {
    method: body === undefined ? 'GET' : 'POST', headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store', credentials: 'omit', redirect: 'error', keepalive, signal,
  });
  const result = await response.json();
  if (!response.ok) throw new KitError(response.status, result.error);
  return result;
}

 const decisionScope = ({ seat, generation, meetingId, revision, deadline, turn }) =>
   ({ seat, generation, meetingId, revision, deadline, turn });

export async function createRoom({ gameId, rules, mode = 'free' }) {
  const { roomId, token } = await request('rooms', { gameId, rules, mode });
  const page = new URL(location.href);
  page.hash = '';
  const policies = new Map();
  const running = new Map();
  const send = (command, data, options) => request(command, { ...data, roomId }, token, options);
  let closed = false;
   let confirmedClosed = false;
   function seatScope(lease) {
     if (lease.roomId !== roomId) throw new KitError(403, 'Lease belongs to another room.');
     return { seat: lease.seat, generation: lease.generation };
   }

  function stop() {
    closed = true;
    clearInterval(heartbeat);
    for (const run of running.values()) run.abort();
    running.clear();
    policies.clear();
    globalThis.removeEventListener?.('pagehide', leave);
  }
  function leave(event) {
    if (!closed && !event.persisted) {
      stop();
      void send('close', {}, { keepalive: true }).catch(() => {});
    }
  }
  const heartbeat = setInterval(async () => {
    try {
      await send('heartbeat', {});
    } catch (err) {
      if (err instanceof KitError && [401, 404, 409].includes(err.status)) stop();
    }
  }, 20_000);
  heartbeat.unref?.();
  globalThis.addEventListener?.('pagehide', leave);

  const keyOf = ({ seat, generation }) => `${seat}:${generation}`;
  return Object.freeze({
    roomId,
    mode,
    async offer({ seat, controller, policy }) {
      if (controller === 'policy' && typeof policy?.decide !== 'function') throw new TypeError('Expected a policy with decide(view, signal).');
      const { capability, ...lease } = await send('offer', { seat, controller });
       lease.roomId = roomId;
      if (capability) {
        const url = new URL(page);
        url.hash = `bagle=${roomId}.${capability}`;
        lease.invite = url.href;
      } else {
        lease.invite = null;
         policies.set(keyOf(lease), { policy, turn: 0 });
      }
      return Object.freeze(lease);
    },
    async decide({ lease, meetingId, revision, choices, observations, ttlMs }) {
      validateView({ seat: lease.seat, choices, observations });
      const scope = seatScope(lease);
      const start = { ...scope, meetingId, revision, choices, observations, ttlMs };
      if (lease.controller !== 'policy') return send('decide', start);
      const key = keyOf(lease);
      const binding = policies.get(key);
      if (!binding) throw new KitError(409, 'Policy lease is no longer active.');
      const { view } = await send('decide', start);
      if (!policies.has(key) || closed || Date.now() >= view.deadline) return null;
       if (view.turn <= binding.turn) return null;
       binding.turn = view.turn;
      running.get(key)?.abort();
      const controller = new AbortController();
      running.set(key, controller);
      const { signal } = controller;
      const timer = setTimeout(() => controller.abort(), Math.max(0, view.deadline - Date.now()));
      const canceled = new Promise((resolve) => signal.addEventListener('abort', () => resolve(null), { once: true }));
      Object.freeze(view.choices);
      Object.freeze(view.observations);
      Object.freeze(view);
      let choiceId;
      try {
        choiceId = await Promise.race([canceled, Promise.resolve().then(() => signal.aborted ? null : binding.policy.decide(view, signal))]);
      } catch (err) {
        if (signal.aborted) return null;
        try {
          await send('propose', { ...decisionScope(view), choiceId: null });
        } catch (cancelError) {
          if (!(cancelError instanceof KitError && cancelError.status === 409)) throw cancelError;
        }
        throw err;
      } finally {
        clearTimeout(timer);
        if (running.get(key) === controller) running.delete(key);
      }
      if (signal.aborted) return null;
      if (choiceId !== null && !view.choices.includes(choiceId)) {
        await send('propose', { ...decisionScope(view), choiceId: null });
        throw new TypeError('Policy returned a choice outside its observed view.');
      }
      try {
        return await send('propose', { ...decisionScope(view), choiceId });
      } catch (err) {
        if (err instanceof KitError && err.status === 409) return null;
        throw err;
      }
    },
    acknowledge(submissionId, accepted) {
      return send('acknowledge', { submissionId, accepted });
    },
     async pending(lease) {
      return send('pending', seatScope(lease));
    },
     async status(lease) {
      return send('status', seatScope(lease));
    },
    async revoke(lease) {
      const result = await send('revoke', seatScope(lease));
      const key = keyOf(lease);
      policies.delete(key);
      running.get(key)?.abort();
      return result;
    },
    seal({ meetingId, points }) {
      return send('seal', { meetingId, points });
    },
    confirmSeal({ meetingId }) {
      return send('confirm-seal', { meetingId });
    },
    abandon({ meetingId }) {
      return send('abandon', { meetingId });
    },
    prove({ meetingId, finalChoice, outcome }) {
      return send('prove', { meetingId, finalChoice, outcome });
    },
     async close() {
       if (confirmedClosed) return;
       if (!closed) stop();
       try {
         await send('close', {});
       } catch (err) {
         if (!(err instanceof KitError && [404, 409].includes(err.status))) throw err;
       }
       confirmedClosed = true;
    },
  });
}

export async function joinSeat({ invite = location.hash } = {}) {
  const storageKey = `bagle/guest/v1:${location.pathname}${location.search}`;
  // Remove the capability before any network access, including on malformed invites.
  if (location.hash.startsWith('#bagle=')) history.replaceState(history.state, '', location.pathname + location.search);
  let session;
  if (invite) {
    const url = invite.startsWith('#') ? null : URL.parse(invite);
    const parsed = invitePattern.exec(url?.origin === location.origin ? url.hash : invite);
    if (!parsed) throw new TypeError('Invalid seat invite.');
    session = { roomId: parsed[1], ...await request('join', { roomId: parsed[1], capability: parsed[2] }) };
    sessionStorage.setItem(storageKey, JSON.stringify(session));
  } else {
    const saved = sessionStorage.getItem(storageKey);
    if (!saved) throw new KitError(401, 'No active seat in this tab.');
    session = JSON.parse(saved);
    try {
      await request(`view?roomId=${encodeURIComponent(session.roomId)}`, undefined, session.token);
    } catch (err) {
      if (err instanceof KitError && [401, 404, 409].includes(err.status)) sessionStorage.removeItem(storageKey);
      throw err;
    }
  }
  const { roomId, token } = session;
  const forget = () => {
    if (sessionStorage.getItem(storageKey) === JSON.stringify(session)) sessionStorage.removeItem(storageKey);
  };
  async function seatRequest(command, body) {
    try {
      return await request(command, body, token);
    } catch (err) {
      if (err instanceof KitError && [401, 404].includes(err.status)) forget();
      throw err;
    }
  }
  return Object.freeze({
    async view() {
      try {
        return await seatRequest(`view?roomId=${encodeURIComponent(roomId)}`);
      } catch (err) {
        if (err instanceof KitError && [401, 404, 409].includes(err.status)) {
          forget();
          return { status: 'rejected', reason: 'disconnected', seat: session.seat, generation: session.generation };
        }
        throw err;
      }
    },
    propose(view, choiceId) {
      if (!view.choices?.includes(choiceId)) throw new TypeError('Choice is not in the observed seat view.');
      return seatRequest('propose', { roomId, ...decisionScope(view), choiceId });
    },
    async disconnect() {
      await seatRequest('disconnect', { roomId });
      forget();
    },
  });
}

export function checkout({ roomId, meetingId, token, ...quote }) {
  const key = `bagle/signer/v1:${location.pathname}${location.search}`;
  if (location.hash.startsWith('#bagle-sign=')) {
    const capability = /^#bagle-sign=([0-9a-f]{64})$/.exec(location.hash)?.[1];
    history.replaceState(history.state, '', location.pathname + location.search);
    if (!capability) throw new TypeError('Invalid signer invite.');
    sessionStorage.setItem(key, capability);
    token ??= capability;
  }
  token ??= sessionStorage.getItem(key);
  if (!token) throw new KitError(401, 'No signer capability in this tab.');
  return request('quote', { ...quote, roomId, meetingId }, token);
}

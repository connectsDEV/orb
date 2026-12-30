// Run with Node and open the printed URL in a browser to exercise mountLobby's lifetime.
if (typeof window === 'undefined') {
  const { readFile } = await import('node:fs/promises');
  const { openLobbyDemo } = await import('./local.mjs');
  let at = 1_000_000;
  const lobby = await openLobbyDemo({
    tickMs: 0, clock: () => at, privateEvent: 'intentRecorded',
    wrapExchange: exchange => request => {
      const reply = exchange(request);
      if (request.op === 'submit') at++;
      return reply;
    },
    assets: new Map([
      ['/', { type: 'text/html', body: '<!doctype html><title>Lobby lifetime check</title><main></main><pre>Checking…</pre><script type="module" src="/check.mjs"></script>' }],
      ['/check.mjs', { type: 'text/javascript', body: await readFile(new URL(import.meta.url)) }],
      ['/lobby.mjs', { type: 'text/javascript', body: await readFile(new URL(import.meta.resolve('@bagle/lobby/client'))) }],
    ]),
  });
  console.log(`${lobby.url}/`);
  process.once('SIGINT', () => void lobby.close());
} else {
  const { mountLobby } = await import('/lobby.mjs');
  const container = document.querySelector('main');
  const result = document.querySelector('pre');
  const sessionKey = 'bagle:lobby:lifetime-check';
  const send = window.fetch.bind(window);
  const release = Promise.withResolvers();
  const held = Promise.withResolvers();
  const rendered = Promise.withResolvers();
  let stop, signal, submit, renders = 0, actions = 0;
  const check = (condition, message) => { if (!condition) throw new Error(message); };

  async function post(route, body, session) {
    const response = await send(`/api/${route}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...(session && { Authorization: `Bearer ${session}` }) },
      body: JSON.stringify(body),
    });
    check(response.ok, `${route} returned ${response.status}`);
    return response.json();
  }

  try {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const attempt = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
    const { session } = await post('create', { name: 'Ada', visibility: 'private', attempt });
    await post('ready', { ready: true }, session);
    await post('start', {}, session);
    sessionStorage.setItem(sessionKey, session);
    window.fetch = async (path, options) => {
      if (path !== '/api/action') return send(path, options);
      actions++;
      // Model an already-received reply whose delivery to the caller is delayed,
      // even after abort. The body comes from the real lobby and RoomClient.
      try {
        const response = await send(path, { ...options, signal: undefined });
        held.resolve({ reply: await response.clone().json(), requestSignal: options.signal });
        await release.promise;
        return response;
      } catch (error) {
        held.reject(error);
        throw error;
      }
    };
    stop = mountLobby(container, {
      sessionKey,
      mountGame(_, sendAction, ownership) {
        submit = sendAction;
        signal = ownership;
        return view => {
          renders++;
          if (view?.you.canAct) rendered.resolve(view.game.public.turn);
        };
      },
    });
    const turn = await Promise.race([rendered.promise, new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new Error('Unmounted before receiving a live board')), { once: true });
      setTimeout(() => reject(new Error('No live board was rendered')), 3000);
    })]);
    const action = submit('hold', turn);
    const { reply, requestSignal } = await Promise.race([held.promise, action.then(() => {
      throw new Error('The action completed without a held response');
    })]);
    const event = reply.state.room.game.private.event;
    check(event?.name === 'intentRecorded' && event.value.submissionId === reply.action.submissionId,
      'The held response did not include the real directed action event');
    const before = renders;
    stop();
    stop = undefined;
    check(signal.aborted && requestSignal.aborted, 'Unmount did not abort the renderer and request');
    release.resolve();
    check(await action === undefined, 'The settled request delivered a result after unmount');
    check(renders === before && container.childElementCount === 0, 'The retired renderer received a view after unmount');
    await submit('hold', turn);
    check(actions === 1, 'A retired renderer submitted another action');
    result.textContent = 'PASS: the directed reply arrived after unmount; the retired renderer saw nothing and could not submit again.';
  } catch (error) {
    result.textContent = `FAIL: ${error.message}`;
    throw error;
  } finally {
    stop?.();
    release.resolve();
    sessionStorage.removeItem(sessionKey);
    window.fetch = send;
  }
}

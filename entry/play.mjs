import { listenDemo } from '../kit/demo.mjs';
import { listenConsole, runConsoleCommand } from '../platform/console/server.mjs';
import { openLobbyDemo } from '../platform/lobby/local.mjs';
import { openRendererLobby } from '../platform/renderers/host.mjs';

export async function startPlay() {
  const stops = [];
  let closing;
  let commands = Promise.resolve();
  const close = () => closing ??= (async () => {
    await commands;
    const results = await Promise.allSettled(stops.splice(0).map(async stop => stop()));
    const errors = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length) throw new AggregateError(errors, 'Could not close all local play surfaces.');
  })();

  try {
    const renderers = await openRendererLobby();
    stops.push(renderers.close);
    // Do not use the Kit CLI launcher: it can read testnet checkout configuration.
    const ballots = await listenDemo();
    stops.push(ballots.close);
    if (!ballots.capabilities.detention) throw new Error('The pinned Detention school is missing from this checkout.');
    const beacon = await openLobbyDemo();
    stops.push(beacon.close);
    const desk = await listenConsole();
    stops.push(desk.close);

    return {
      links: [
        { title: 'Night Council', url: `${ballots.url}/council/`,
          description: 'Open a free council ballot; invite a guest or return the seat to a local policy.' },
        { title: 'Detention, Please!', url: `${ballots.url}/detention/`,
          description: 'Choose Free and host a guest meeting in the pinned school. A guest can cast only Rue’s ballot.' },
        { title: 'Beacon lobby', url: `${beacon.url}/`,
          description: 'Create a local room, invite a second tab, ready both players and start a match.' },
        { title: 'Creator console', url: `${desk.url}/`,
          description: 'Request a tab code, then approve it from the private terminal with allow <code> creator alpha.' },
        { title: 'Beacon renderer studio', url: `${renderers.url}/`,
          description: 'Play the live lobby using JavaScript, Phaser, Three.js or React; switch or remount during play.' },
      ],
      close,
      command(line) {
        if (closing) throw new Error('The local play session is closing.');
        const next = commands.then(() => runConsoleCommand(desk, line));
        commands = next.catch(() => {});
        return next;
      },
    };
  } catch (error) {
    try { await close(); }
    catch (cleanup) { throw new AggregateError([error, cleanup], 'Local play startup and cleanup failed.'); }
    throw error;
  }
}

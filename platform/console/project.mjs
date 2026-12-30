import { randomBytes } from 'node:crypto';
import { openIdentity } from '../identity/index.mjs';
import { openSeason } from '../season/index.mjs';
import { createRoomHost, listenLoopback } from '../room/node.mjs';
import { check, fields, int } from '../room/protocol.mjs';
import { beacon, beaconDefinition } from '../room/beacon/index.mjs';
import { createMatch, gameFactory } from './match.mjs';

const cosmetics = ['crest', 'banner', 'lantern'];
const permissions = {
  creator: {
    build: ['version'], preview: ['artifact'], stage: ['artifact'], promote: ['artifact'], rollback: ['artifact'], retire: ['artifact'],
    publish: ['artifact', 'version', 'price', 'cosmetic', 'points'], feature: ['version'],
    schedule: ['seasonId', 'eventId', 'duration'], activate: ['eventId'], cancel: ['eventId'], suspend: [], resume: [],
    grant: ['grantId', 'itemId', 'quantity'], purchases: ['eventId'], incident: [],
  },
  operator: { open: ['eventId'], complete: ['eventId'], dispatch: ['eventId'], stop: ['eventId'],
    investigate: ['eventId'], recover: ['eventId'], handback: ['eventId'], measure: [], resolve: [], revoke: [] },
  sponsor: { approve: [], revoke: [] },
  player: { join: ['eventId'], play: ['eventId', 'turn', 'choice'], return: [], delegate: ['eventId'],
    consent: ['eventId', 'generation', 'revision'], stop: ['eventId'], approve: [], revoke: [] },
};
const slug = value => typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value);
const iso = ms => new Date(ms).toISOString();

export async function openProject(name, studio, storePath, requireStudio) {
  const command = text => studio.command(`${name} ${text}`);
  // Bind seats to reviewed artifacts, never to the mutable release selection.
  const builds = new Map();
  for (const [version, seat] of studio.revisions) builds.set((await command(`plan ${version}`)).id, seat);
  function available({ active, artifacts }) {
    if (artifacts.length && !active) return [];
    return [...studio.revisions.keys()].filter(version => !artifacts.some(row => row.version === version));
  }
  let now = Date.now();
  const clock = () => now;
  const identity = openIdentity({ storePath, clock, sessionTtlMs: 900_000 });
  const { host, players } = identity;
  const { projectId, administrator } = host.createProject({ progressKeys: ['score'], itemIds: cosmetics });
  let staff = host.openStaffSession(projectId, administrator.credential);
  let admin = staff.sessionToken;
  const jobs = host.grantRole(projectId, admin, 'operator');
  let operator = host.openStaffSession(projectId, jobs.credential).sessionToken;
  function advance(time) {
    now = time;
    // A sequence of fast-forwarded seasons can cross the identity TTL before
    // the terminal delegation expires. Never silently renew a guest proof.
    if (now >= staff.expiresAtMs) {
      staff = host.openStaffSession(projectId, administrator.credential);
      admin = staff.sessionToken;
      operator = host.openStaffSession(projectId, jobs.credential).sessionToken;
    }
  }
  const games = new Map();
  const roomHost = createRoomHost({ clock, games: [...builds.keys()].map(buildId => ({
    ...beaconDefinition(gameFactory(games, clock, scope => season.matches.readContent(scope))), projectId, buildId,
  })) });
  const loopback = await listenLoopback(roomHost);
  const season = openSeason({ identity, roomHost, loopback });
  const { creator } = season;
  const eventIds = new Set(), matches = new Map(), catalog = new Map(), audit = [], saves = [];
  const inspect = eventId => creator.inspectEvent(projectId, admin, eventId);
  let guest, featured, incident, purchases, sales, suspended = false, tail = Promise.resolve();
  const authenticated = () => guest && guest.expiresAtMs > now;
  const save = () => authenticated() ? players.readPlayer(projectId, guest.sessionToken) : undefined;
  const stats = seasonId => authenticated() ? season.players.readStats(projectId, guest.sessionToken, seasonId) : null;
  const active = () => [...matches.values()].find(match => !match.closed);
  const blocked = () => check(!suspended, 'closed');
  function serial(work) {
    const result = tail.then(work);
    tail = result.catch(() => {});
    return result;
  }
  function recordSave(source, revision) {
    saves.push({ at: Date.now(), source, revision, score: save()?.progress.score ?? saves.at(-1)?.score ?? 0 });
  }

  async function view({ role, projects }) {
    const base = { project: name, projects, role, suspended, sampledAt: Date.now() };
    if (incident && role !== 'creator') base.incident = incident.view(role);
    if (role === 'sponsor') return base;
    const events = [];
    for (const id of eventIds) {
      const event = inspect(id);
      const match = matches.get(id);
      events.push({ ...event, stats: stats(event.seasonId), room: match && await match.view(role) });
    }
    const common = { ...base, events, clock: now };
    if (role === 'player') return { ...common, hasPlayer: !!guest, save: save() };
    const releases = await command('status');
    const visible = role === 'creator' ? audit : audit.filter(entry => entry.action !== 'grant');
    return { ...common, releases, sales, hasIncident: !!incident, audit: visible.slice(-60).reverse(), activeUsers: active()?.joined ? 1 : 0,
      ...(role === 'creator' && { saves, hasPlayer: !!guest, catalog: [...catalog.values()], featured, versions: available(releases), cosmetics }) };
  }

  async function release(action, { version, artifact }) {
    if (action === 'build') {
      check(studio.revisions.has(version));
      check(available(await command('status')).includes(version), 'invalid_transition');
      const plan = await command(`plan ${version}`);
      const built = await command(`build ${plan.reviewId}`);
      return { artifact: built.artifact };
    }
    check(builds.has(artifact), 'forbidden');
    const status = await command(`select ${artifact}`);
    if (action === 'preview') {
      if (status.active === artifact) blocked();
      const pairing = randomBytes(16).toString('hex');
      const ticket = await command(`${status.active === artifact ? 'admit' : 'preview'} ${pairing}`);
      return { url: ticket.url, pairing, artifact, expiresAtMs: ticket.expiresAtMs };
    }
    if (action === 'retire') {
      check(![...eventIds].some(id => {
        const event = inspect(id);
        return event.content.buildId === artifact && !['completed', 'stopped'].includes(event.status);
      }), 'draining');
    }
    await command(action === 'retire' ? 'drain' : action);
  }

  async function perform(action, data, role) {
    const { eventId, seasonId, version, artifact, cosmetic, points, price, duration } = data;
    switch (action) {
      case 'build': case 'preview': case 'stage': case 'promote': case 'rollback': case 'retire': return release(action, data);
      case 'purchases': {
        blocked();
        check(!purchases && eventIds.has(eventId), 'conflict');
        const { runPurchaseExercise, reconcilePurchases } = await import('./purchases.mjs');
        purchases = await runPurchaseExercise({ projectId: name, seasonId: inspect(eventId).seasonId });
        sales = { ...reconcilePurchases(purchases), orders: purchases.orders.map(({ orderId, receiptId, verification, grant }) =>
          ({ orderId, receiptId, verification, grant })) };
        break;
      }
      case 'incident':
        blocked();
        check(!incident, 'conflict');
        incident = await (await import('./incident.mjs')).openIncident(name);
        break;
      case 'approve': case 'measure': case 'resolve': case 'revoke':
        check(incident, 'unavailable');
        if (action === 'approve' || action === 'measure') blocked();
        return incident.act(action, role);
      case 'publish': {
        check(slug(version) && cosmetics.includes(cosmetic) && int(price) && price <= 1_000_000 && int(points, 1) && points <= 1000);
        check((await command('status')).active === artifact, 'unavailable');
        const content = { ...beacon, buildId: artifact, version, pointsPerUnit: points, maxUnits: 1, configuration: { price, cosmetic } };
        creator.publishContent(projectId, admin, content);
        catalog.set(version, content);
        break;
      }
      case 'feature':
        check(slug(version) && catalog.has(version));
        check((await command('status')).active === catalog.get(version).buildId, 'unavailable');
        creator.promoteContent(projectId, admin, version);
        featured = version;
        break;
      case 'schedule': {
        blocked();
        check(slug(eventId) && slug(seasonId) && int(duration, 60) && duration <= 300);
        check(!eventIds.has(eventId), 'conflict');
        const content = catalog.get(featured);
        check(content && content.buildId === (await command('status')).active, 'unavailable');
        const window = { seasonId, opensAtUtc: iso(now), closesAtUtc: iso(now + duration * 1000) };
        creator.createSeason(projectId, admin, window);
        creator.scheduleEvent(projectId, admin, { ...window, eventId, reward: {
          itemId: content.configuration.cosmetic, minimumScore: content.pointsPerUnit, quantity: 1,
        } });
        eventIds.add(eventId);
        break;
      }
      case 'activate': blocked(); creator.activateEvent(projectId, admin, eventId); break;
      case 'suspend': suspended = true; break;
      case 'resume': suspended = false; break;
      case 'grant': {
        check(slug(data.grantId) && cosmetics.includes(data.itemId) && int(data.quantity, 1) && data.quantity <= 99);
        check(guest, 'unavailable');
        const receipt = host.grantCreatorInventory(projectId, admin, { ...data, participantId: guest.participantId });
        if (receipt.status === 'granted') recordSave('Creator grant', receipt.revision);
        return receipt;
      }
      case 'return': {
        check(guest, 'unavailable');
        const { recoveryCode } = players.prepareRecoveryCode(projectId, guest.recoveryCode, 'recover-guest');
        const returned = players.recoverGuest(projectId, guest.recoveryCode, 'recover-guest', recoveryCode);
        guest = { ...returned, recoveryCode };
        break;
      }
      case 'open': {
        blocked();
        check(!active() && !matches.has(eventId), 'conflict');
        const match = await season.matches.create(projectId, operator, eventId);
        matches.set(eventId, createMatch({ match, seatId: builds.get(match.scope.buildId), roomHost, games, season, clock, advance, player: () => guest }));
        break;
      }
      case 'complete': case 'cancel': {
        const event = inspect(eventId);
        check(action === 'complete' ? ['open', 'ended'].includes(event.status) : ['scheduled', 'open'].includes(event.status), 'closed');
        await matches.get(eventId)?.closeRoom();
        advance(Date.parse(event.closesAtUtc));
        if (action === 'complete') season.operator.completeEvent(projectId, operator, eventId);
        else creator.stopEvent(projectId, admin, eventId);
        break;
      }
      default: {
        const match = matches.get(eventId);
        check(match && !match.closed, 'closed');
        if (!['stop', 'investigate', 'recover', 'handback'].includes(action)) {
          blocked();
          check(inspect(eventId).status === 'open', 'closed');
        }
        if (action === 'join') {
          guest ??= players.createGuest(projectId);
          check(guest.expiresAtMs > Date.parse(inspect(eventId).closesAtUtc), 'expired');
          return match.join();
        }
        if (action === 'play') {
          await match.play(data.turn, data.choice);
          const { score } = stats(inspect(eventId).seasonId);
          const revision = host.saveProgress(projectId, guest.sessionToken, save().revision, { score });
          recordSave('Match progress', revision);
          break;
        }
        return match.control(action, data, role);
      }
    }
  }

  return {
    run: (session, action, input) => serial(async () => {
      const { role } = session;
      requireStudio();
      check(session.until > Date.now(), 'expired');
      if (role === 'creator' || role === 'operator') host.requireRole(projectId, role === 'creator' ? admin : operator,
        role === 'creator' ? 'project-administrator' : 'operator');
      if (action === 'state') { check(fields(input, [])); return { state: await view(session) }; }
      check(typeof action === 'string' && Object.hasOwn(permissions[role], action), 'forbidden');
      check(fields(input, permissions[role][action]) && (!Object.hasOwn(input, 'eventId') || slug(input.eventId)));
      const at = Date.now();
      const entry = { at, role, action, eventId: input.eventId,
        target: input.eventId ?? input.artifact ?? input.version ?? input.grantId ?? name };
      let result;
      try { result = await perform(action, input, role); }
      catch (error) {
        // Invalid input must never become a new text channel in the shared log.
        if (action === 'recover' || action === 'investigate') audit.push({ ...entry, outcome: 'unresolved', elapsedMs: Date.now() - at });
        throw error;
      }
      audit.push({ ...entry, outcome: result?.status ?? 'done', elapsedMs: Date.now() - at,
        ...(action === 'recover' && { cost: result }) });
      // A projection failure cannot undo a committed operation or turn it into
      // a retryable error. Acknowledge the receipt separately from telemetry.
      try {
        requireStudio();
        return { result, state: await view(session) };
      } catch (error) {
        return { result, state: null, warning: error.code === 'restart_required' ? 'restart_required' : 'telemetry_unavailable' };
      }
    }),
    accounts: () => serial(() => {
      check(incident && purchases, 'unavailable');
      return { project: name, purchases, ...incident.cut() };
    }),
    cut: eventId => serial(() => {
      const match = matches.get(eventId);
      check(match, 'unavailable');
      return { ...match.cut(), interventions: audit.filter(row => row.eventId === eventId) };
    }),
    async close() {
      await tail;
      try { await Promise.all([incident?.dispose(), ...[...matches.values()].map(match => match.dispose())]); }
      finally {
        await loopback.close();
        await roomHost.shutdown();
        for (const game of games.values()) game.stop();
        host.close();
      }
    },
  };
}

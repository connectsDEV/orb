import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { RoomError, check, fields, id, int } from '../room/protocol.mjs';
import { beaconBuild, beaconDefinition } from '../room/beacon/definition.mjs';
import { createBeaconGame } from '../room/beacon/game.mjs';
import { beaconJournal, gameSchema } from '../room/beacon/game-journal.mjs';
import { createPartyRooms } from './worker.mjs';
import { sqliteStatements } from './sqlite.mjs';

const seed = 1_700_000_000_000;
const digest = token => createHash('sha256').update(token).digest();
const enabled = env => env.BAGLE_MODE === 'loopback' && typeof env.BAGLE_FIXTURE_TOKEN === 'string' &&
  env.BAGLE_FIXTURE_TOKEN.length >= 32 && ['seeded', 'wall'].includes(env.BAGLE_FIXTURE_CLOCK);
const sameBuild = scope => Object.entries(beaconBuild).every(([key, value]) => scope[key] === value);

const host = createPartyRooms({
  originPolicy: env => ({ mode: enabled(env) ? 'loopback' : 'disabled' }),
  graceMs: 15_000, idleMs: 60_000, fixtureProbe: true,
  authenticate(token, scope, env, ctx) {
    if (!enabled(env) || !sameBuild(scope)) return null;
    const hash = digest(token);
    if (timingSafeEqual(hash, digest(env.BAGLE_FIXTURE_TOKEN))) {
      return { role: 'host', principal: 'fixture-operator', expiresAtMs: Date.now() + 60_000 };
    }
    if (!ctx) return null;
    const row = ctx.storage.sql.exec('SELECT principal, expiry FROM fixture_grants WHERE token_hash = ?', hash.toString('hex')).next().value;
    return row ? { role: 'participant', principal: row.principal, expiresAtMs: row.expiry } : null;
  },
  openGame(scope, env, ctx) {
    check(enabled(env) && sameBuild(scope), 'unsupported_game');
    const { sql } = ctx.storage;
    const db = sqliteStatements(sql);
    sql.exec(gameSchema);
    sql.exec(`CREATE TABLE IF NOT EXISTS fixture_clock (id INTEGER PRIMARY KEY, time INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS fixture_labels (member TEXT PRIMARY KEY, label TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS fixture_grants (token_hash TEXT PRIMARY KEY, principal TEXT NOT NULL, expiry INTEGER NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS fixture_probe (id INTEGER PRIMARY KEY, sentinel TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS fixture_alarm_boards (tick INTEGER PRIMARY KEY, time INTEGER NOT NULL, board TEXT NOT NULL) STRICT;`);
    const seeded = env.BAGLE_FIXTURE_CLOCK === 'seeded';
    let time = sql.exec('SELECT time FROM fixture_clock WHERE id = 1').next().value?.time ?? seed;
    const startMs = seeded ? seed : Date.now();
    const clock = seeded ? () => time : Date.now;
    const label = member => sql.exec('SELECT label FROM fixture_labels WHERE member = ?', member).next().value?.label ?? member;
    const journal = beaconJournal(db, work => ctx.storage.transactionSync(work), () => {});
    const game = createBeaconGame({ scope, startMs, clock, label, store: journal });
    const startup = randomUUID();
    return {
      definition: beaconDefinition(() => request => game.exchange(request, { reportedOnly: seeded })),
      clock,
      nextWake: () => seeded ? null : game.nextWake(),
      onAlarm: ({ tick, serverTimeMs }) => {
        sql.exec('INSERT OR IGNORE INTO fixture_alarm_boards VALUES (?, ?, ?)', tick, serverTimeMs, JSON.stringify(game.board()));
      },
      async control(data, room) {
        switch (data?.op) {
          case 'grant': {
            check(fields(data, ['op', 'principal']) && typeof data.principal === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(data.principal));
            const token = randomBytes(32).toString('base64url');
            sql.exec('INSERT INTO fixture_grants VALUES (?, ?, ?)', digest(token).toString('hex'), data.principal, Date.now() + 15 * 60_000);
            return token;
          }
          case 'label':
            check(fields(data, ['op', 'memberId', 'label']) && id(data.memberId) && typeof data.label === 'string' && data.label.length <= 32);
            sql.exec('INSERT INTO fixture_labels VALUES (?, ?) ON CONFLICT(member) DO UPDATE SET label = excluded.label', data.memberId, data.label);
            return true;
          case 'probe': {
            check(fields(data, ['op'], ['sentinel']) && (data.sentinel === undefined || (typeof data.sentinel === 'string' && data.sentinel.length <= 64)));
            if (data.sentinel !== undefined) sql.exec('INSERT INTO fixture_probe VALUES (1, ?) ON CONFLICT(id) DO NOTHING', data.sentinel);
            return { startup, sentinel: sql.exec('SELECT sentinel FROM fixture_probe WHERE id = 1').next().value?.sentinel ?? null };
          }
          case 'alarms': {
            check(fields(data, ['op']));
            return sql.exec('SELECT tick,time,board FROM fixture_alarm_boards ORDER BY tick').toArray()
              .map(row => ({ ...row, board: JSON.parse(row.board) }));
          }
          default: break;
        }
        check(seeded, 'forbidden');
        switch (data?.op) {
          case 'advance':
          case 'restart':
            check(fields(data, ['op', 'time']) && int(data.time, time) && data.time <= seed + 60_000);
            sql.exec('INSERT INTO fixture_clock VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET time = excluded.time', data.time);
            time = data.time;
            if (data.op === 'restart') {
              await ctx.storage.sync();
              return ctx.abort('Fixture restart');
            }
            await room.settleClock(true);
            return true;
          case 'checkpoint': {
            check(fields(data, ['op']));
            await room.settleClock();
            const cut = await room.checkpoint();
            game.confirmCheckpoint(cut);
            return cut;
          }
          case 'commit':
          case 'acknowledge': {
            check(fields(data, ['op', 'submissionId']) && id(data.submissionId));
            const { submissionId } = data;
            if (data.op === 'commit') return game.commit(submissionId);
            return room.acknowledge(submissionId, game.report(submissionId));
          }
          case 'effects':
            check(fields(data, ['op']));
            return game.effects();
          default: throw new RoomError('malformed');
        }
      },
    };
  },
});

export const { RoomServer } = host;
export default { fetch: host.fetch };

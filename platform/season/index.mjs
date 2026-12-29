import { createHash } from 'node:crypto';
import { createRoomClient } from '../room/client.mjs';
import { identityStores } from '../identity/store.mjs';
import { seasonSchema } from './schema.mjs';

const creatorRole = 'project-administrator';
const operatorRole = 'operator';
const key = value => typeof value === 'string' && /^[a-zA-Z0-9_.-]{1,64}$/.test(value);
const roomId = value => typeof value === 'string' && value.length > 0 && value.length <= 256;
const count = (value, min = 1) => Number.isSafeInteger(value) && value >= min;

export class SeasonError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

function requireThat(ok, code = 'malformed') {
  if (!ok) throw new SeasonError(code);
}

function fields(value, required, optional = []) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    required.every(name => Object.hasOwn(value, name)) &&
    Object.keys(value).every(name => required.includes(name) || optional.includes(name));
}

function encodeConfiguration(value) {
  let nodes = 0;
  function validate(node, depth) {
    requireThat(++nodes <= 4096 && depth <= 16);
    if (node === null || typeof node === 'boolean' || typeof node === 'string') return;
    if (typeof node === 'number') {
      requireThat(Number.isFinite(node) && (!Number.isInteger(node) || Number.isSafeInteger(node)));
      return;
    }
    if (Array.isArray(node)) {
      for (const element of node) validate(element, depth + 1);
      return;
    }
    requireThat(node && typeof node === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(node)));
    for (const element of Object.values(node)) validate(element, depth + 1);
  }
  validate(value, 0);
  const encoded = JSON.stringify(value);
  requireThat(Buffer.byteLength(encoded) <= 16_384);
  return encoded;
}

function parseUtc(value) {
  requireThat(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value));
  const ms = Date.parse(value);
  requireThat(count(ms, 0) && new Date(ms).toISOString() === (value.length === 20 ? `${value.slice(0, -1)}.000Z` : value));
  return ms;
}

function windowOf({ opensAtUtc, closesAtUtc }) {
  const opens = parseUtc(opensAtUtc);
  const closes = parseUtc(closesAtUtc);
  requireThat(opens < closes);
  return { opens, closes };
}

function scopeOf(scope) {
  requireThat(fields(scope, ['projectId', 'buildId', 'roomId']) && key(scope.projectId) && roomId(scope.buildId) && key(scope.roomId));
  return scope;
}

function phase(event, at) {
  if (event.state === 'stopped' || event.state === 'completed') return event.state;
  if (at >= event.closes_at) return 'ended';
  if (event.state === 'activated' && at >= event.opens_at) return 'open';
  return event.state;
}

const selection = row => ({ gameId: row.game_id, definitionVersion: row.definition_version });
const content = row => ({ version: row.content_version, buildId: row.build_id, ...selection(row),
  pointsPerUnit: row.points_per_unit, maxUnits: row.max_units,
  ...(row.configuration !== null && { configuration: JSON.parse(row.configuration) }) });
function eventView(event, at) {
  return {
    eventId: event.event_id, seasonId: event.season_id, content: content(event), status: phase(event, at),
    opensAtUtc: new Date(event.opens_at).toISOString(), closesAtUtc: new Date(event.closes_at).toISOString(),
    reward: event.reward_item === null ? null : {
      itemId: event.reward_item, quantity: event.reward_quantity, minimumScore: event.minimum_score,
    },
  };
}

/** Trusted Node host. `roomHost` and `loopback` are the public room v2 host and its private carrier.
 * Do not wire the trusted `matches` interface directly to participant messages. */
export function openSeason({ identity, roomHost, loopback } = {}) {
  const store = identityStores.get(identity);
  requireThat(store && typeof roomHost?.admit === 'function' && typeof roomHost.evidence === 'function' &&
    typeof loopback?.credential === 'function' && typeof loopback.url === 'string');
  const { atomic, now, sql, exec, staffSession, playerSession, fenceRestore, grantSeasonReward } = store;
  atomic(() => exec(seasonSchema));
  const initializing = new Map();

  function staff(projectId, token, role, operation) {
    return atomic(() => {
      const at = now();
      const actor = staffSession(projectId, token, role, at);
      return operation(at, actor);
    });
  }

  function player(projectId, token, operation) {
    return atomic(() => {
      const at = now();
      return operation(at, playerSession(projectId, token, at));
    });
  }

  function season(projectId, seasonId) {
    requireThat(key(seasonId));
    const result = sql.get`SELECT opens_at, closes_at FROM seasons WHERE project_id = ${projectId} AND season_id = ${seasonId}`;
    requireThat(result, 'not_found');
    return result;
  }

  function event(projectId, eventId) {
    requireThat(key(eventId));
    const result = sql.get`SELECT e.*, c.build_id, c.game_id, c.definition_version, c.points_per_unit, c.max_units, c.configuration
      FROM season_events e JOIN season_content c ON c.project_id = e.project_id AND c.version = e.content_version
      WHERE e.project_id = ${projectId} AND e.event_id = ${eventId}`;
    requireThat(result, 'not_found');
    return result;
  }

  function match({ projectId, roomId, buildId }) {
    const row = sql.get`SELECT event_id FROM season_matches
      WHERE project_id = ${projectId} AND room_id = ${roomId} AND build_id = ${buildId}`;
    requireThat(row, 'forbidden');
    return event(projectId, row.event_id);
  }

  function group(projectId, groupId) {
    requireThat(key(groupId));
    requireThat(sql.get`SELECT 1 FROM season_groups WHERE project_id = ${projectId} AND group_id = ${groupId}`, 'not_found');
  }

  const creator = Object.freeze({
    publishContent(projectId, token, data) {
      requireThat(fields(data, ['version', 'buildId', 'gameId', 'definitionVersion', 'pointsPerUnit', 'maxUnits'], ['configuration']));
      const { version, buildId, gameId, definitionVersion, pointsPerUnit, maxUnits } = data;
      requireThat(key(version) && [buildId, gameId, definitionVersion].every(roomId) && count(pointsPerUnit) && count(maxUnits) &&
        count(pointsPerUnit * maxUnits));
      return staff(projectId, token, creatorRole, () => {
        const configuration = Object.hasOwn(data, 'configuration') ? encodeConfiguration(data.configuration) : null;
        const { changes } = sql.run`INSERT INTO season_content VALUES
          (${projectId}, ${version}, ${buildId}, ${gameId}, ${definitionVersion}, ${pointsPerUnit}, ${maxUnits}, ${configuration})
          ON CONFLICT DO NOTHING`;
        requireThat(changes === 1, 'conflict');
      });
    },

    promoteContent(projectId, token, version) {
      requireThat(key(version));
      return staff(projectId, token, creatorRole, () => {
        requireThat(sql.get`SELECT 1 FROM season_content WHERE project_id = ${projectId} AND version = ${version}`, 'not_found');
        sql.run`INSERT INTO season_promotions VALUES (${projectId}, ${version})
          ON CONFLICT(project_id) DO UPDATE SET version = excluded.version`;
      });
    },

    createSeason(projectId, token, data) {
      requireThat(fields(data, ['seasonId', 'opensAtUtc', 'closesAtUtc']) && key(data.seasonId));
      const { opens, closes } = windowOf(data);
      const { seasonId } = data;
      return staff(projectId, token, creatorRole, at => {
        requireThat(at < closes, 'closed');
        requireThat(!sql.get`SELECT 1 FROM seasons WHERE project_id = ${projectId}
          AND (season_id = ${seasonId} OR (opens_at < ${closes} AND closes_at > ${opens}))`, 'conflict');
        sql.run`INSERT INTO seasons VALUES (${projectId}, ${seasonId}, ${opens}, ${closes})`;
      });
    },

    scheduleEvent(projectId, token, data) {
      requireThat(fields(data, ['eventId', 'seasonId', 'opensAtUtc', 'closesAtUtc'], ['reward']) && key(data.eventId));
      const { eventId, seasonId, reward = null } = data;
      const { opens, closes } = windowOf(data);
      requireThat(reward === null || (fields(reward, ['itemId', 'quantity', 'minimumScore']) &&
        key(reward.itemId) && count(reward.quantity) && count(reward.minimumScore)));
      return staff(projectId, token, creatorRole, at => {
        const parent = season(projectId, seasonId);
        requireThat(opens >= parent.opens_at && closes <= parent.closes_at);
        requireThat(at < closes, 'closed');
        const promotion = sql.get`SELECT version FROM season_promotions WHERE project_id = ${projectId}`;
        requireThat(promotion, 'not_found');
        if (reward) requireThat(identity.host.hasItem(projectId, reward.itemId));
        const { changes } = sql.run`INSERT INTO season_events
          (project_id, event_id, season_id, content_version, opens_at, closes_at, reward_item, reward_quantity, minimum_score)
          VALUES (${projectId}, ${eventId}, ${seasonId}, ${promotion.version}, ${opens}, ${closes},
            ${reward?.itemId ?? null}, ${reward?.quantity ?? null}, ${reward?.minimumScore ?? null}) ON CONFLICT DO NOTHING`;
        requireThat(changes === 1, 'conflict');
        return eventView(event(projectId, eventId), at);
      });
    },

    activateEvent(projectId, token, eventId) {
      return staff(projectId, token, creatorRole, at => {
        const row = event(projectId, eventId);
        requireThat(phase(row, at) !== 'ended' && row.state !== 'stopped' && row.state !== 'completed', 'closed');
        if (row.state === 'scheduled') {
          sql.run`UPDATE season_events SET state = 'activated' WHERE project_id = ${projectId} AND event_id = ${eventId}`;
          row.state = 'activated';
        }
        return eventView(row, at);
      });
    },

    stopEvent(projectId, token, eventId) {
      return staff(projectId, token, creatorRole, at => {
        const row = event(projectId, eventId);
        if (row.state !== 'stopped') {
          sql.run`UPDATE season_events SET state = 'stopped' WHERE project_id = ${projectId} AND event_id = ${eventId}`;
          fenceRestore();
          row.state = 'stopped';
        }
        return eventView(row, at);
      });
    },

    inspectEvent(projectId, token, eventId) {
      return staff(projectId, token, creatorRole, at => eventView(event(projectId, eventId), at));
    },

    createGroup(projectId, token, groupId) {
      requireThat(key(groupId));
      return staff(projectId, token, creatorRole, () => {
        requireThat(sql.run`INSERT INTO season_groups VALUES (${projectId}, ${groupId})
          ON CONFLICT DO NOTHING`.changes === 1, 'conflict');
      });
    },

    setGroupMembership(projectId, token, groupId, participantId, member) {
      requireThat(key(participantId) && typeof member === 'boolean');
      return staff(projectId, token, creatorRole, () => {
        group(projectId, groupId);
        requireThat(sql.get`SELECT 1 FROM participants WHERE project_id = ${projectId} AND id = ${participantId}`, 'forbidden');
        const membership = createHash('sha256').update(JSON.stringify([projectId, groupId, participantId])).digest();
        if (member) {
          sql.run`INSERT INTO season_group_players VALUES (${projectId}, ${groupId}, ${participantId}) ON CONFLICT DO NOTHING`;
          sql.run`DELETE FROM restore_fence.season_group_withdrawals WHERE membership_digest = ${membership}`;
        } else {
          const { changes } = sql.run`DELETE FROM season_group_players WHERE project_id = ${projectId} AND group_id = ${groupId}
            AND participant_id = ${participantId}`;
          // Same-fence archives can contain a grant missing from this snapshot.
          const withdrawal = sql.run`INSERT INTO restore_fence.season_group_withdrawals VALUES (${membership}) ON CONFLICT DO NOTHING`;
          if (changes || withdrawal.changes) fenceRestore();
        }
      });
    },
  });

  const operator = Object.freeze({
    completeEvent(projectId, token, eventId) {
      return staff(projectId, token, operatorRole, at => {
        const row = event(projectId, eventId);
        if (row.state !== 'completed') {
          requireThat(row.state === 'activated' && at >= row.closes_at, 'unavailable');
          sql.run`UPDATE season_events SET state = 'completed' WHERE project_id = ${projectId} AND event_id = ${eventId}`;
          row.state = 'completed';
        }
        return eventView(row, at);
      });
    },

    grantEventReward(projectId, token, eventId, participantId) {
      requireThat(key(participantId));
      return staff(projectId, token, operatorRole, () => {
        const row = event(projectId, eventId);
        requireThat(row.state === 'completed' && row.reward_item !== null, 'unavailable');
        const stats = sql.get`SELECT score FROM season_event_scores WHERE project_id = ${projectId}
          AND event_id = ${eventId} AND participant_id = ${participantId}`;
        requireThat(stats && stats.score >= row.minimum_score, 'forbidden');
        return grantSeasonReward({ projectId, participantId, grantId: `${eventId}:${participantId}`,
          itemId: row.reward_item, quantity: row.reward_quantity });
      });
    },
  });

  const players = Object.freeze({
    readEvent(projectId, token, eventId) {
      return player(projectId, token, at => eventView(event(projectId, eventId), at));
    },

    readStats(projectId, token, seasonId) {
      return player(projectId, token, (_at, participantId) => {
        season(projectId, seasonId);
        const row = sql.get`SELECT score, confirmed_actions FROM season_stats WHERE project_id = ${projectId}
          AND season_id = ${seasonId} AND participant_id = ${participantId}`;
        return { score: row?.score ?? 0, confirmedActions: row?.confirmed_actions ?? 0 };
      });
    },

    groups(projectId, token) {
      return player(projectId, token, (_at, participantId) => sql.all`SELECT group_id FROM season_group_players
        WHERE project_id = ${projectId} AND participant_id = ${participantId} ORDER BY group_id`.map(row => row.group_id));
    },

    leaderboard(projectId, token, seasonId, options = {}) {
      requireThat(fields(options, [], ['groupId', 'limit']));
      const { groupId, limit = 20 } = options;
      requireThat(count(limit) && limit <= 100);
      return player(projectId, token, (_at, participantId) => {
        season(projectId, seasonId);
        let rows;
        if (groupId === undefined) {
          rows = sql.all`SELECT participant_id, score FROM season_stats
            WHERE project_id = ${projectId} AND season_id = ${seasonId}
            ORDER BY score DESC, participant_id LIMIT ${limit}`;
        } else {
          group(projectId, groupId);
          requireThat(sql.get`SELECT 1 FROM season_group_players WHERE project_id = ${projectId} AND group_id = ${groupId}
            AND participant_id = ${participantId}`, 'forbidden');
          rows = sql.all`SELECT s.participant_id, s.score FROM season_stats s
            JOIN season_group_players g ON g.project_id = s.project_id AND g.participant_id = s.participant_id
            WHERE s.project_id = ${projectId} AND s.season_id = ${seasonId} AND g.group_id = ${groupId}
            ORDER BY s.score DESC, s.participant_id LIMIT ${limit}`;
        }
        let rank = 0;
        return rows.map(({ participant_id: participantId, score }, index) => {
          if (index === 0 || score !== rows[index - 1].score) rank = index + 1;
          return { participantId, score, rank };
        });
      });
    },
  });

  function roomClient(context, onEvent, prepareCreate) {
    return createRoomClient({ url: loopback.url, token: loopback.credential(context, prepareCreate), onEvent });
  }

  async function abandon(client, op, initialized, scope) {
    try {
      if (initialized) await client.request(op, {}, scope);
    } catch {
      // Closing the transport still fences this carrier. The room uses its own grace period.
    } finally {
      await client.disconnect().catch(() => {});
    }
  }

  function openEvent(row, at) {
    requireThat(phase(row, at) === 'open', 'closed');
    return row;
  }

  async function enter(scope, token, resume) {
    scope = { ...scopeOf(scope) };
    const { projectId, roomId, buildId } = scope;
    const checked = (at, participantId) => {
      const row = openEvent(match(scope), at);
      if (resume) requireThat(sql.get`SELECT 1 FROM season_room_players WHERE project_id = ${projectId}
        AND room_id = ${roomId} AND member_id = ${resume.memberId} AND participant_id = ${participantId}`, 'forbidden');
      return row;
    };
    const { row, principal, expiresAt } = player(projectId, token, (at, participantId) => {
      const row = checked(at, participantId);
      return { row, principal: participantId, expiresAt: Math.min(at + 5000, row.closes_at) };
    });
    let catchUp = resume ? [] : null;
    const client = roomClient({ role: 'participant', principal, projectId, buildId, scope },
      resume ? message => catchUp?.push(message) : undefined);
    try {
      const data = selection(row);
      const reply = resume ? await client.request('resume', { ...data, ...resume }, scope) :
        await client.request('join', { ...data, admission: roomHost.admit(scope, principal, expiresAt) }, scope);
      player(projectId, token, (at, participantId) => {
        checked(at, participantId);
        if (!resume) sql.run`INSERT INTO season_room_players VALUES (${projectId}, ${roomId}, ${reply.result.memberId}, ${participantId})`;
      });
      const joined = resume ? { client, reply, catchUp } : { client, reply };
      catchUp = null;
      return joined;
    } catch (error) {
      await abandon(client, 'leave', client.memberId);
      throw error;
    }
  }

  const matches = Object.freeze({
    async create(projectId, token, eventId) {
      const { row, actor } = staff(projectId, token, operatorRole, (at, actor) => ({
        row: openEvent(event(projectId, eventId), at), actor,
      }));
      const buildId = row.build_id;
      let reservation;
      let accepting = true;
      const client = roomClient({ role: 'host', principal: actor.staffId, projectId, buildId }, undefined, scope => {
        requireThat(accepting, 'closed');
        reservation = scope;
        initializing.set(scope.roomId, { scope, row });
      });
      try {
        const reply = await client.request('create', selection(row));
        const scope = client.scope;
        staff(projectId, token, operatorRole, at => {
          openEvent(event(projectId, eventId), at);
          sql.run`INSERT INTO season_matches VALUES (${projectId}, ${scope.roomId}, ${buildId}, ${eventId})`;
        });
        return { scope, client, reply, content: content(row) };
      } catch (error) {
        accepting = false;
        const scope = client.scope ?? reservation;
        await abandon(client, 'close', scope, scope);
        throw error;
      } finally {
        if (reservation) initializing.delete(reservation.roomId);
      }
    },

    join(scope, playerToken) {
      return enter(scope, playerToken);
    },

    resume(scope, playerToken, memberId, after) {
      requireThat(key(memberId));
      return enter(scope, playerToken, { memberId, after });
    },

    // Resolve immutable rules in the trusted factory, even before the first room advance.
    // Provisional pins only authorize this read, never admission or scoring.
    readContent(scope) {
      const { projectId, roomId, buildId } = scopeOf(scope);
      const pending = initializing.get(roomId);
      if (pending?.scope.projectId === projectId && pending.scope.buildId === buildId) return content(pending.row);
      return content(match(scope));
    },

    recordScore(scope, submissionId, units) {
      const { projectId, roomId } = scopeOf(scope);
      requireThat(key(submissionId) && count(units));
      return atomic(() => {
        const row = match(scope);
        const previous = sql.get`SELECT units, points FROM season_score_effects
          WHERE project_id = ${projectId} AND room_id = ${roomId} AND submission_id = ${submissionId}`;
        if (previous) {
          requireThat(previous.units === units, 'conflict');
          return { status: 'duplicate', points: previous.points };
        }
        openEvent(row, now());
        requireThat(units <= row.max_units);
        const committed = roomHost.evidence(scope, submissionId);
        requireThat(committed?.status === 'applied', committed?.status === 'rejected' ? 'rejected' : 'pending_effect');
        const memberId = committed.memberId;
        const player = sql.get`SELECT participant_id FROM season_room_players WHERE project_id = ${projectId}
          AND room_id = ${roomId} AND member_id = ${memberId}`;
        requireThat(player, 'forbidden');
        const participantId = player.participant_id;
        const { season_id: seasonId, event_id: eventId } = row;
        const points = units * row.points_per_unit;
        const total = sql.get`SELECT score, confirmed_actions FROM season_stats WHERE project_id = ${projectId}
          AND season_id = ${seasonId} AND participant_id = ${participantId}`;
        requireThat(count((total?.score ?? 0) + points) && count((total?.confirmed_actions ?? 0) + 1), 'limit');
        sql.run`INSERT INTO season_score_effects VALUES (${projectId}, ${roomId}, ${submissionId}, ${memberId}, ${units}, ${points})`;
        sql.run`INSERT INTO season_stats VALUES (${projectId}, ${seasonId}, ${participantId}, ${points}, 1)
          ON CONFLICT(project_id, season_id, participant_id) DO UPDATE SET score = score + excluded.score,
            confirmed_actions = confirmed_actions + 1`;
        sql.run`INSERT INTO season_event_scores VALUES (${projectId}, ${eventId}, ${participantId}, ${points})
          ON CONFLICT(project_id, event_id, participant_id) DO UPDATE SET score = score + excluded.score`;
        return { status: 'recorded', points };
      });
    },
  });

  return Object.freeze({ creator, operator, players, matches });
}

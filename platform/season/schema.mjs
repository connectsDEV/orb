export const seasonSchema = `
  CREATE TABLE IF NOT EXISTS season_content (
    project_id TEXT NOT NULL REFERENCES projects(id), version TEXT NOT NULL,
    build_id TEXT NOT NULL, game_id TEXT NOT NULL, definition_version TEXT NOT NULL,
    points_per_unit INTEGER NOT NULL, max_units INTEGER NOT NULL, configuration TEXT,
    PRIMARY KEY (project_id, version)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS season_promotions (
    project_id TEXT PRIMARY KEY, version TEXT NOT NULL,
    FOREIGN KEY (project_id, version) REFERENCES season_content(project_id, version)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS seasons (
    project_id TEXT NOT NULL REFERENCES projects(id), season_id TEXT NOT NULL,
    opens_at INTEGER NOT NULL, closes_at INTEGER NOT NULL,
    PRIMARY KEY (project_id, season_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS season_events (
    project_id TEXT NOT NULL, event_id TEXT NOT NULL, season_id TEXT NOT NULL, content_version TEXT NOT NULL,
    opens_at INTEGER NOT NULL, closes_at INTEGER NOT NULL,
    state TEXT NOT NULL DEFAULT 'scheduled' CHECK (state IN ('scheduled', 'activated', 'completed', 'stopped')),
    reward_item TEXT, reward_quantity INTEGER, minimum_score INTEGER,
    PRIMARY KEY (project_id, event_id),
    FOREIGN KEY (project_id, season_id) REFERENCES seasons(project_id, season_id),
    FOREIGN KEY (project_id, content_version) REFERENCES season_content(project_id, version)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS season_groups (
    project_id TEXT NOT NULL REFERENCES projects(id), group_id TEXT NOT NULL,
    PRIMARY KEY (project_id, group_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS season_group_players (
    project_id TEXT NOT NULL, group_id TEXT NOT NULL, participant_id TEXT NOT NULL,
    PRIMARY KEY (project_id, group_id, participant_id),
    FOREIGN KEY (project_id, group_id) REFERENCES season_groups(project_id, group_id),
    FOREIGN KEY (project_id, participant_id) REFERENCES participants(project_id, id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS season_groups_by_player ON season_group_players(project_id, participant_id, group_id);
  CREATE TABLE IF NOT EXISTS restore_fence.season_group_withdrawals (
    membership_digest BLOB PRIMARY KEY
  ) STRICT;
  CREATE TABLE IF NOT EXISTS season_matches (
    project_id TEXT NOT NULL, room_id TEXT NOT NULL, build_id TEXT NOT NULL, event_id TEXT NOT NULL,
    PRIMARY KEY (project_id, room_id),
    FOREIGN KEY (project_id, event_id) REFERENCES season_events(project_id, event_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS season_room_players (
    project_id TEXT NOT NULL, room_id TEXT NOT NULL, member_id TEXT NOT NULL, participant_id TEXT NOT NULL,
    PRIMARY KEY (project_id, room_id, member_id),
    FOREIGN KEY (project_id, room_id) REFERENCES season_matches(project_id, room_id),
    FOREIGN KEY (project_id, participant_id) REFERENCES participants(project_id, id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS season_room_players_by_player ON season_room_players(project_id, participant_id);
  CREATE TABLE IF NOT EXISTS season_score_effects (
    project_id TEXT NOT NULL, room_id TEXT NOT NULL, submission_id TEXT NOT NULL, member_id TEXT NOT NULL,
    units INTEGER NOT NULL, points INTEGER NOT NULL,
    PRIMARY KEY (project_id, room_id, submission_id),
    FOREIGN KEY (project_id, room_id, member_id)
      REFERENCES season_room_players(project_id, room_id, member_id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS season_effects_by_member ON season_score_effects(project_id, room_id, member_id);
  CREATE TABLE IF NOT EXISTS season_stats (
    project_id TEXT NOT NULL, season_id TEXT NOT NULL, participant_id TEXT NOT NULL,
    score INTEGER NOT NULL, confirmed_actions INTEGER NOT NULL,
    PRIMARY KEY (project_id, season_id, participant_id),
    FOREIGN KEY (project_id, season_id) REFERENCES seasons(project_id, season_id),
    FOREIGN KEY (project_id, participant_id) REFERENCES participants(project_id, id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS season_rank ON season_stats(project_id, season_id, score DESC, participant_id);
  CREATE INDEX IF NOT EXISTS season_stats_by_player ON season_stats(project_id, participant_id);
  CREATE TABLE IF NOT EXISTS season_event_scores (
    project_id TEXT NOT NULL, event_id TEXT NOT NULL, participant_id TEXT NOT NULL, score INTEGER NOT NULL,
    PRIMARY KEY (project_id, event_id, participant_id),
    FOREIGN KEY (project_id, event_id) REFERENCES season_events(project_id, event_id),
    FOREIGN KEY (project_id, participant_id) REFERENCES participants(project_id, id) ON DELETE CASCADE
  ) STRICT;
  CREATE INDEX IF NOT EXISTS season_event_scores_by_player ON season_event_scores(project_id, participant_id);
`;

-- State for the ingest pipeline (docs/design/ingest-on-server.md). Pulls store no job data; these
-- two small tables are all they keep.
--
-- ingest_cursor: where each source's pull stopped, per shard, so a run resumes instead of
-- re-walking (replaces the laptop's agg_shards).
-- ingest_source: each source's health, so an expired login or a block is visible and alerted
-- (state ok | needs_login | rate_limited | error).
CREATE TABLE IF NOT EXISTS ingest_cursor (
  source     TEXT        NOT NULL,
  shard      TEXT        NOT NULL,
  cursor     TEXT,
  done       BOOLEAN     NOT NULL DEFAULT false,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (source, shard)
);
CREATE TABLE IF NOT EXISTS ingest_source (
  source            TEXT PRIMARY KEY,
  state             TEXT        NOT NULL DEFAULT 'ok',
  last_ok_at        TIMESTAMPTZ,
  last_error        TEXT,
  state_since       TIMESTAMPTZ NOT NULL DEFAULT now(),
  boards_added_total BIGINT     NOT NULL DEFAULT 0,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

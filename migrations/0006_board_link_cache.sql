-- board_link_cache: answers from scripts/lib/nordic-resolve.js. Visma Recruit, Recman, HR-Manager,
-- Talentadore and Jobylon apply links carry a JOB id, not the employer's board, so each link is
-- fetched once to find its board; the answer (found or not: ats NULL) is kept here so a daily pull
-- over the same ads only resolves the new ones. url_key is the link with tracking parameters
-- dropped (nordic-resolve's cacheKey).
--
-- Until now nordic-resolve created this table at runtime; the ingest app (stage 2 of
-- docs/design/ingest-on-server.md) needs it on production, where schema changes go through here.
-- Same columns as that runtime CREATE, and IF NOT EXISTS: a database that already has it is unchanged.
CREATE TABLE IF NOT EXISTS board_link_cache (
  url_key     TEXT PRIMARY KEY,
  ats         TEXT,
  slug        TEXT,
  career_url  TEXT,
  domain      TEXT,
  resolved_at TIMESTAMPTZ DEFAULT now()
);

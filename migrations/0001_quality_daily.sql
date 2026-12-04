-- The data-quality scoreboard: one row per metric per day, written by scripts/quality-report.js.
-- These are the numbers the Phase 1-3 work is measured against (logo coverage, unverified live
-- jobs, duplicate boards, field fill), kept as history so a regression shows up as a trend.
CREATE TABLE IF NOT EXISTS quality_daily (
  day        DATE        NOT NULL,
  metric     TEXT        NOT NULL,
  value      NUMERIC     NOT NULL,
  detail     JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (day, metric)
);

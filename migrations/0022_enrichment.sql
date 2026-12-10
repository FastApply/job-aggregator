-- Phase 3 enrichment groundwork: the skills/occupation vocabulary (ESCO), the mapping from the
-- names an LLM writes to that vocabulary, one stored LLM result per distinct description, and the
-- per-job columns the results are applied to. Nothing writes to any of this until the ESCO loader
-- and the enrichment scripts run; the new jobs columns stay NULL.

-- ESCO v1.2.x (scripts/fetch-esco.js, loaded by scripts/load-esco.js). Integer ids keep the
-- per-job skill arrays compact; the ESCO uri is the stable identity across releases.
CREATE TABLE IF NOT EXISTS esco_skills (
  id            serial PRIMARY KEY,
  uri           text NOT NULL UNIQUE,
  label         text NOT NULL,                  -- English preferred label
  skill_type    text,                           -- skill | knowledge | language ...
  reuse_level   text,                           -- transversal | cross-sector | sector-specific | occupation-specific
  labels        jsonb NOT NULL DEFAULT '{}',    -- preferred label per language
  alt_labels    jsonb NOT NULL DEFAULT '{}',    -- alternative labels per language
  esco_version  text NOT NULL
);

CREATE TABLE IF NOT EXISTS esco_occupations (
  id                  serial PRIMARY KEY,
  uri                 text NOT NULL UNIQUE,
  label               text NOT NULL,
  code                text,                     -- ESCO code, e.g. 2166.3.1; first four digits = ISCO-08 unit group
  isco08              char(4),
  labels              jsonb NOT NULL DEFAULT '{}',
  alt_labels          jsonb NOT NULL DEFAULT '{}',
  essential_skill_ids integer[] NOT NULL DEFAULT '{}',
  optional_skill_ids  integer[] NOT NULL DEFAULT '{}',
  esco_version        text NOT NULL
);

-- Every distinct name the LLM has written, normalised (src/enrich/skill-map.js normalize()), and
-- what it maps to. method: 'label' (ESCO preferred/alternative label), 'embedding', 'manual';
-- NULL skill_id = not mapped yet. `seen` counts jobs, so review starts with the most common gaps.
CREATE TABLE IF NOT EXISTS skill_names (
  name_key    text PRIMARY KEY,
  example     text NOT NULL,
  skill_id    integer REFERENCES esco_skills (id),
  method      text,
  seen        integer NOT NULL DEFAULT 0,
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS occupation_names (
  name_key       text PRIMARY KEY,
  example        text NOT NULL,
  occupation_id  integer REFERENCES esco_occupations (id),
  method         text,
  seen           integer NOT NULL DEFAULT 0,
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- One validated LLM result per distinct description text (sha1 of src/utils/html.js htmlToText).
-- ~19% of live jobs share a description with another (2026-12-10), so results are keyed by text,
-- not by job, and each text is paid for once. `fields` is what src/enrich/llm-extract.js
-- parseExtraction() kept; `issues` what it dropped.
CREATE TABLE IF NOT EXISTS description_enrichments (
  description_sha1  text PRIMARY KEY,
  model             text NOT NULL,
  prompt_version    text NOT NULL,
  fields            jsonb NOT NULL,
  issues            text[] NOT NULL DEFAULT '{}',
  cost_usd          numeric(12, 8),
  enriched_at       timestamptz NOT NULL DEFAULT now()
);

-- Per-job columns the apply step fills from description_enrichments. None is watched by the
-- index trigger: they reach search through a paced re-index, never as a side effect of a write.
-- Adding nullable columns without defaults is a catalog-only change (no table rewrite).
ALTER TABLE jobs
  ADD COLUMN IF NOT EXISTS description_sha1      text,
  ADD COLUMN IF NOT EXISTS skill_ids             integer[],
  ADD COLUMN IF NOT EXISTS occupation_id         integer,
  ADD COLUMN IF NOT EXISTS job_function          text,
  ADD COLUMN IF NOT EXISTS years_experience_min  smallint,
  ADD COLUMN IF NOT EXISTS enriched_at           timestamptz;

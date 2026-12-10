-- Phase 3 enrichment groundwork: the ESCO vocabulary, our own skill vocabulary, the mapping from
-- the names an LLM writes to both, one stored LLM result per distinct description, and the per-job
-- columns the results are applied to. Nothing writes to any of this until the ESCO loader and the
-- enrichment scripts run; the new jobs columns stay NULL.
--
-- Why our own skills table rather than ESCO skills directly (measured 2026-12-10 on 2,915 skill
-- names the LLM wrote for 300 live jobs): only 14% match an ESCO label exactly, and embedding
-- similarity places the rest well only above ~0.80. ESCO phrases skills as activities ("manage
-- inventory") and lacks most tools (AWS, Kubernetes, Power BI); credentials (degrees, licences,
-- clearances) are not skills at all. ESCO stays the occupation vocabulary (45% exact match) and a
-- reference that a skill links to when the match is strong, for its translations and its
-- occupation-skill relations.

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

-- Our skill vocabulary: one row per distinct skill, grown from the names the LLM writes (variants
-- such as "MS Office" / "Microsoft Office" merged into one). jobs.skill_ids and candidate profiles
-- point here, so matching works on ids. A skill links to its closest ESCO skill only when the match
-- is strong (esco_similarity: 1 for an exact label match, else the embedding cosine).
-- kind: 'skill' | 'tool' | 'language' — credentials (degrees, licences, clearances) are extracted
-- as a separate field, not as skills.
CREATE TABLE IF NOT EXISTS skills (
  id               serial PRIMARY KEY,
  name             text NOT NULL,                -- display name, e.g. "Microsoft Excel"
  name_key         text NOT NULL UNIQUE,         -- src/enrich/skill-map.js normalize(name)
  kind             text,
  esco_skill_id    integer REFERENCES esco_skills (id),
  esco_similarity  real,
  jobs_seen        integer NOT NULL DEFAULT 0,   -- distinct descriptions naming it, for review order
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- Every distinct normalised name the LLM has written and the skill it resolves to. method:
-- 'exact' (same key as a skill), 'esco_label' (an ESCO preferred/alternative label of the linked
-- skill), 'embedding' (merged into an existing skill by similarity), 'manual'. A name with no
-- skill yet is waiting for the next vocabulary pass. `seen` orders review by frequency.
CREATE TABLE IF NOT EXISTS skill_names (
  name_key    text PRIMARY KEY,
  example     text NOT NULL,
  skill_id    integer REFERENCES skills (id),
  method      text,
  similarity  real,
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
  ADD COLUMN IF NOT EXISTS skill_ids             integer[],     -- skills.id (ours, not esco_skills.id)
  ADD COLUMN IF NOT EXISTS occupation_id         integer,
  ADD COLUMN IF NOT EXISTS job_function          text,
  ADD COLUMN IF NOT EXISTS years_experience_min  smallint,
  ADD COLUMN IF NOT EXISTS enriched_at           timestamptz;

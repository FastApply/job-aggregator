-- Employer entity, Phase 2.2: a companies row is one ATS board; an employer can run several.
--
-- employers.key is how boards are grouped (src/utils/employer-key.js): 'host:<tenant host>|<name
-- core>' for boards on one tenant host with one name core, else 'board:<companies.id>'. Unique, so
-- the assignment pass (src/tasks/assign-employers.js) is idempotent and a new board finds its
-- employer by key.
--
-- name / domain / logo_url start as the busiest member board's values (*_source = 'board'). Later
-- phases write better values with their own source (2.3 the website and logo read off the board's
-- page, 2.4 cleaned names); the assignment pass only refreshes fields whose source is 'board' or
-- empty, so it never overwrites them.
--
-- companies.employer_id: set on main boards by the pass; a board merged into a main board
-- (canonical_id) takes its main board's employer. Nullable, no default: catalog-only. Its index is
-- 0018 (CONCURRENTLY). The API keeps company.id = the board and adds company.employer_id (2.5).
CREATE TABLE IF NOT EXISTS employers (
  id            serial PRIMARY KEY,
  key           text NOT NULL UNIQUE,
  name          text,
  name_source   text,
  domain        text,
  domain_source text,
  logo_url      text,
  logo_source   text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE companies ADD COLUMN IF NOT EXISTS employer_id integer;

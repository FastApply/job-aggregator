-- Employer website and logo, Phase 2.3: what each board's own ATS page shows (src/enrich/board-page.js).
--
-- One row per board, written by scripts/board-page-facts.js: the logo the employer uploaded to the
-- platform (checked: an image, big enough, with its bytes' sha1) and the employer website the page
-- links to, with the evidence. A staging table: nothing reads it but the apply step
-- (scripts/apply-board-page-facts.js), which refuses a logo whose bytes many employers share (a
-- vendor default) and writes employers.logo_url / domain with source 'board_page'.
CREATE TABLE IF NOT EXISTS board_page_facts (
  company_id       integer PRIMARY KEY,
  ats              text NOT NULL,
  fetched_at       timestamptz NOT NULL DEFAULT now(),
  http_status      integer,
  page_url         text,
  logo_url         text,
  logo_sha1        text,
  logo_bytes       integer,
  logo_type        text,
  logo_reject      text,
  website          text,
  website_evidence text,
  error            text
);

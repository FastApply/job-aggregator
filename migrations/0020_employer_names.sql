-- Employer names, Phase 2.4.
--
-- board_page_facts.name: the employer name a board's own page states (og:site_name or its title,
-- src/enrich/board-page.js nameOf). The apply step writes it to employers.name (name_source
-- 'board_page') only where the current name is weak (empty, an id, a slug) and the page name matches
-- the board.
--
-- employers.display_name: the name to show (src/utils/display-name.js): legal suffixes and
-- "Careers" words dropped, shouting names Title Cased, hyphenated slugs as words. employers.name
-- keeps the raw value. Filled by the employer pass (src/tasks/assign-employers.js).
ALTER TABLE board_page_facts ADD COLUMN IF NOT EXISTS name text;
ALTER TABLE employers ADD COLUMN IF NOT EXISTS display_name text;

-- Phase 3: the two extraction fields (prompt extract-v2) that had no job column. Written by
-- src/tasks/apply-enrichments.js, read by the API and the search index. Nullable, no default:
-- a catalog-only change. Not watched by the index trigger; the apply step queues re-index itself.
ALTER TABLE jobs
  ADD COLUMN IF NOT EXISTS education_min  text,     -- none | high_school | vocational | associate | bachelor | master | doctorate
  ADD COLUMN IF NOT EXISTS credentials    text[];   -- licences, certifications, clearances, degrees in a field

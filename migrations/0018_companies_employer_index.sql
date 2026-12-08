-- migrate:no-transaction
-- The boards of each employer (migrations/0017): read by the API (2.5) and the assignment pass.
-- Partial: empty until src/tasks/assign-employers.js first runs.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_companies_employer ON companies (employer_id) WHERE employer_id IS NOT NULL;

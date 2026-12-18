-- Migration 130: key a stored manual evidence pairing on the content of the requirements it paired.
--
-- Root cause: manual_evidence_pairings was keyed by (workspace, job version, requirement set, profile
-- version, method). A compare that ran while the set had no requirements stored a COMPLETED row with
-- no pairs; after requirements were added to the same set the lookup found that row, the model pairing
-- never ran, and no requirement had evidence. COMPLETED rows are never overwritten.
--
-- Fix: add requirements_fingerprint (hash of the requirement keys and texts actually paired) and make
-- it part of the unique scope. A different requirement list inserts a NEW row. Rows written before this
-- migration keep a NULL fingerprint: they are left untouched and never match a lookup (the lookup tests
-- requirements_fingerprint = $n, which is never true for NULL), and they do not conflict with any new
-- row because NULLs are distinct in a unique constraint. No row is updated, replaced or deleted.
--
-- Safe rollback (removes only the rows written under the new key, which can be paired again; rows from
-- before this migration are kept exactly as they were):
--   DELETE FROM manual_evidence_pairings WHERE requirements_fingerprint IS NOT NULL;
--   ALTER TABLE manual_evidence_pairings DROP CONSTRAINT IF EXISTS manual_evidence_pairings_scope_v2;
--   ALTER TABLE manual_evidence_pairings DROP COLUMN IF EXISTS requirements_fingerprint;
--   ALTER TABLE manual_evidence_pairings ADD CONSTRAINT manual_evidence_pairings_scope UNIQUE (workspace_id, job_version_id, requirement_set_id, profile_version_id, method);

ALTER TABLE manual_evidence_pairings
  ADD COLUMN IF NOT EXISTS requirements_fingerprint TEXT;

ALTER TABLE manual_evidence_pairings
  DROP CONSTRAINT IF EXISTS manual_evidence_pairings_fingerprint_shape;
ALTER TABLE manual_evidence_pairings
  ADD CONSTRAINT manual_evidence_pairings_fingerprint_shape
  CHECK (requirements_fingerprint IS NULL OR requirements_fingerprint ~ '^[0-9a-f]{64}$');

ALTER TABLE manual_evidence_pairings
  DROP CONSTRAINT IF EXISTS manual_evidence_pairings_scope;

ALTER TABLE manual_evidence_pairings
  DROP CONSTRAINT IF EXISTS manual_evidence_pairings_scope_v2;
ALTER TABLE manual_evidence_pairings
  ADD CONSTRAINT manual_evidence_pairings_scope_v2
  UNIQUE (workspace_id, job_version_id, requirement_set_id, profile_version_id, method, requirements_fingerprint);

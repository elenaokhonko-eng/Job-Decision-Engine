-- Migration 125: a passed closing date is not a confirmed closure (owner decision).
--
-- Migration 114 stated a passed source closing date as CLOSED. It now hides the job (not current, state
-- UNKNOWN) until a re-check confirms the posting open or closed. src/decision/availability.ts is the
-- TypeScript statement of the same rule; availabilityParity.integration.test.ts fails if the two differ.
--
--   CLOSED  : availability_status = 'CLOSED'. Nothing else.
--   closing date passed : source_expires_at is past and no re-check of this job version has confirmed the
--             posting open since that date (a job_availability_recheck_events row with decision MARK_OPEN).
--   OPEN    : status OPEN, verified, availability_recheck_at in the future, and no passed closing date.
--   UNKNOWN : everything else.
--
-- Two columns are added at the end:
--   availability_closing_date_passed : the closing date hides the job and a re-check is due.
--   availability_confirmed_closed    : the stored status is CLOSED and the closure does not rest only on a
--             manual check that read it from page wording and asked for it to be checked by hand. The one
--             definition of a confirmed closure; readers use this column and do not repeat the rule.
--
-- Additive: no table changes, no row changes, the existing columns keep their names, order and types.
--
-- Rollback, in this order:
--   1. Revert the code that reads the two new columns (with or before the view: it fails without them).
--   2. DROP VIEW v_job_availability_current; then run migration 114 (its CREATE VIEW and its COMMENT).
--   3. DELETE FROM schema_migrations for version 125_closing_date_is_not_a_closure.sql, or a later deploy skips it.
-- This view reads job_availability_recheck_events, so rolling back migration 119 needs this rollback first.

CREATE OR REPLACE VIEW v_job_availability_current AS
SELECT
  readiness.workspace_id,
  readiness.canonical_job_id,
  readiness.job_version_id,
  readiness.availability_status,
  readiness.availability_verified_at,
  readiness.availability_recheck_at,
  readiness.source_expires_at,
  CASE
    WHEN readiness.availability_status = 'CLOSED' THEN 'CLOSED'
    WHEN readiness.availability_status = 'OPEN'
      AND readiness.availability_verified_at IS NOT NULL
      AND readiness.availability_recheck_at IS NOT NULL
      AND readiness.availability_recheck_at > NOW()
      AND NOT closing.passed THEN 'OPEN'
    ELSE 'UNKNOWN'
  END AS availability_state,
  COALESCE(
    readiness.availability_status = 'OPEN'
    AND readiness.availability_verified_at IS NOT NULL
    AND readiness.availability_recheck_at IS NOT NULL
    AND readiness.availability_recheck_at > NOW()
    AND NOT closing.passed,
    FALSE
  ) AS availability_current,
  closing.passed AS availability_closing_date_passed,
  -- A closure read from page wording alone is not confirmed: only while the stored verdict is that check's own (same
  -- instant) and no other read of this version since it was last seen open confirmed the closure.
  COALESCE(
    readiness.availability_status = 'CLOSED'
    AND NOT (
      EXISTS (
        SELECT 1
          FROM job_versions version
          JOIN job_availability_recheck_events by_hand
            ON by_hand.workspace_id = version.workspace_id
           AND by_hand.canonical_job_id = version.canonical_job_id
           AND by_hand.job_version_id = version.id
         WHERE version.workspace_id = readiness.workspace_id
           AND version.id = readiness.job_version_id
           AND by_hand.decision = 'MARK_CLOSED'
           AND by_hand.details->>'check_by_hand' = 'true'
           AND by_hand.occurred_at BETWEEN version.availability_verified_at - INTERVAL '1 second'
                                       AND version.availability_verified_at + INTERVAL '1 second')
      AND NOT EXISTS (
        SELECT 1
          FROM job_availability_recheck_events confirmed
         WHERE confirmed.workspace_id = readiness.workspace_id
           AND confirmed.canonical_job_id = readiness.canonical_job_id
           AND confirmed.job_version_id = readiness.job_version_id
           AND confirmed.decision = 'MARK_CLOSED'
           AND confirmed.details->>'check_by_hand' IS DISTINCT FROM 'true'
           AND confirmed.occurred_at > COALESCE((
             SELECT MAX(seen.occurred_at)
               FROM job_availability_recheck_events seen
              WHERE seen.workspace_id = readiness.workspace_id
                AND seen.canonical_job_id = readiness.canonical_job_id
                AND seen.job_version_id = readiness.job_version_id
                AND seen.decision = 'MARK_OPEN'), '-infinity'::timestamptz))
    ),
    FALSE
  ) AS availability_confirmed_closed
FROM v_application_readiness_current AS readiness
CROSS JOIN LATERAL (
  SELECT COALESCE(
    readiness.source_expires_at <= NOW()
    AND NOT EXISTS (
      SELECT 1
        FROM job_availability_recheck_events open_read
       WHERE open_read.workspace_id = readiness.workspace_id
         AND open_read.canonical_job_id = readiness.canonical_job_id
         AND open_read.job_version_id = readiness.job_version_id
         AND open_read.decision = 'MARK_OPEN'
         AND open_read.occurred_at >= readiness.source_expires_at),
    FALSE
  ) AS passed
) AS closing;

COMMENT ON VIEW v_job_availability_current IS
  'One row per current job version with availability_state (OPEN / CLOSED / UNKNOWN), availability_current (true only for OPEN), availability_closing_date_passed (hidden until a re-check) and availability_confirmed_closed (the one definition of a confirmed closure). A passed closing date is never CLOSED. The read-model statement of the rule in src/decision/availability.ts.';

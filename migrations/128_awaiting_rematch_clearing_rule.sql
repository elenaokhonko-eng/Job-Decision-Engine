-- Additive: replaces the view v_job_awaiting_rematch (124) and appends two columns. No table or row changes. The first
-- four columns keep their names, order and types.
--
-- Reversal. First revert the code that reads the two new columns (the zero check). Then, in this order:
--   DROP VIEW v_job_awaiting_rematch;
--   run the CREATE OR REPLACE VIEW statement of migration 124;
--   DELETE FROM schema_migrations WHERE version = '128_awaiting_rematch_clearing_rule.sql';
-- Needs migration 125 (v_job_availability_current.availability_confirmed_closed): roll this back before 125. It also reads
-- v_job_content_state (120): roll this back before 120.
-- Reversing 124 as its header says drops this view too: delete this migration's ledger row as well.
--
-- Owner's rule: the waiting mark is cleared only by a new match, or by something real that replaces the result: a hard
-- reject, a closed or removed job, or an ineligible or no-match verdict.
--   * Closed: only a CONFIRMED closure (125). A passed closing date, or a closure read from page wording alone, is not.
--   * Removed: removed by the owner (state MANUALLY_REMOVED, or a MANUAL% archive reason).
--   * Hard reject, ineligible, no-match: for a restored or lifted job only one recorded AFTER its wait began. The old
--     Skip a restore gives back is not a replacement.
--   * A decision that is ineligible only because availability was blocked is not an ineligible verdict: the closure
--     clause alone decides about closures.
--   * Archived for any other reason: the job keeps a mark it had when it was archived (archived = true). It never
--     starts to wait while archived. The zero check does not count it.
--
-- no_rematch_reason names why nothing can re-match the job as it stands. Such jobs are reported by that name and do not
-- fail the zero check; a waiting job without a name does. Only one reason is named:
--   POSTING_CONTENT_INCOMPLETE : no matcher run selects a job without the full posting (v_job_content_state).
--   AWAITING_OWNER_CHECK : the owner has an open check on the job (v_current_user_actions) and its verification cannot
--             be routed, so nothing matches it until she answers (owner decision). A routable verification is matched
--             while the check is open, so it is not named.
-- Manual review and processing errors get no name (owner decision): they keep failing the check.
-- The routable test repeats routableWorkabilityVerificationSql (src/pipeline/verificationRouting.ts); a test compares
-- them. This view reads v_current_user_actions (056, 057): roll it back before either.
--
-- waiting_since: the recorded start (job_rematch_waits), or the last restore from the archive if that is later, so
-- time spent in the archive does not count. NULL until the first pass or decider run has recorded the job.
CREATE OR REPLACE VIEW v_job_awaiting_rematch AS
SELECT
  job.workspace_id,
  job.id AS canonical_job_id,
  job.latest_job_version_id AS job_version_id,
  CASE WHEN recorded.waiting_since IS NOT NULL
       THEN GREATEST(recorded.waiting_since, restored.last_restored_at) END AS waiting_since,
  (job.archived_at IS NOT NULL) AS archived,
  CASE
    WHEN content.content_complete IS NOT TRUE THEN 'POSTING_CONTENT_INCOMPLETE'
    WHEN EXISTS (
        SELECT 1 FROM v_current_user_actions open_check
         WHERE open_check.workspace_id = job.workspace_id AND open_check.canonical_job_id = job.id
           AND open_check.job_version_id = job.latest_job_version_id)
      AND NOT COALESCE(
        job.gate_decision = 'NEEDS_VERIFICATION'
        AND regexp_split_to_array(COALESCE(job.rejection_reason, ''), E'\\s*,\\s*') <@ ARRAY['GATE_UNKNOWN_WORK_MODE', 'NEEDS_VERIFICATION', 'NEEDS_VERIFICATION_HIRING_TERRITORY', 'NEEDS_VERIFICATION_LOCATION_DETAIL', 'NEEDS_VERIFICATION_OFFICE_DAYS', 'NEEDS_VERIFICATION_TRAVEL']::text[]
        AND regexp_split_to_array(COALESCE(job.rejection_reason, ''), E'\\s*,\\s*') && ARRAY['GATE_UNKNOWN_WORK_MODE', 'NEEDS_VERIFICATION_HIRING_TERRITORY', 'NEEDS_VERIFICATION_LOCATION_DETAIL', 'NEEDS_VERIFICATION_OFFICE_DAYS', 'NEEDS_VERIFICATION_TRAVEL']::text[],
        FALSE)
    THEN 'AWAITING_OWNER_CHECK'
  END::text AS no_rematch_reason
FROM canonical_jobs job
LEFT JOIN job_versions version
  ON version.workspace_id = job.workspace_id
 AND version.id = job.latest_job_version_id
LEFT JOIN match_runs run
  ON run.workspace_id = job.workspace_id
 AND run.id = job.latest_match_run_id
LEFT JOIN LATERAL (
  SELECT profile_version.id
  FROM profile_versions profile_version
  WHERE profile_version.workspace_id = job.workspace_id
    AND profile_version.status = 'ACTIVE'
  ORDER BY profile_version.created_at DESC
  LIMIT 1
) active_profile ON TRUE
LEFT JOIN job_rematch_waits recorded
  ON recorded.workspace_id = job.workspace_id
 AND recorded.canonical_job_id = job.id
LEFT JOIN LATERAL (
  SELECT MAX(event.event_at) AS last_restored_at
  FROM job_archive_events event
  WHERE event.workspace_id = job.workspace_id
    AND event.canonical_job_id = job.id
    AND event.action IN ('RESTORED', 'REPOST_REACTIVATED')
) restored ON TRUE
LEFT JOIN v_job_content_state content
  ON content.workspace_id = job.workspace_id
 AND content.canonical_job_id = job.id
WHERE job.is_test_fixture IS NOT TRUE
  AND COALESCE(job.processing_state, job.processing_status) IS DISTINCT FROM 'MANUALLY_REMOVED'
  AND UPPER(COALESCE(job.archive_reason, '')) NOT LIKE 'MANUAL%'
  -- A confirmed closure of the current version.
  AND NOT EXISTS (
    SELECT 1 FROM v_job_availability_current availability
     WHERE availability.workspace_id = job.workspace_id
       AND availability.canonical_job_id = job.id
       AND availability.job_version_id::text = job.latest_job_version_id::text
       AND availability.availability_confirmed_closed)
  AND (
    -- 1. A stored score and no current profile match.
    (
      (job.recommendation_requirement_score IS NOT NULL OR job.recommendation_coverage_score IS NOT NULL)
      AND (job.archived_at IS NULL OR recorded.waiting_since <= job.archived_at)
      AND job.routing_disposition IS DISTINCT FROM 'POLICY_NO_MATCH'
      AND job.gate_decision IS DISTINCT FROM 'HARD_REJECT'
      AND COALESCE(job.processing_state, job.processing_status) IS DISTINCT FROM 'HARD_REJECTED'
      AND (
        job.recommendation_eligibility IS DISTINCT FROM 'INELIGIBLE'
        -- Lowered to ineligible by a blocked availability alone, with no match since: not a verdict.
        OR EXISTS (
          SELECT 1 FROM deterministic_decisions lowered
           WHERE lowered.workspace_id = job.workspace_id AND lowered.canonical_job_id = job.id
             AND lowered.job_version_id = job.latest_job_version_id
             AND lowered.decision_json->'trace'->'notes' ? 'kept_outcome_override:readiness_blocked'
             AND NOT (lowered.decision_json->'trace'->'notes' ?| ARRAY['kept_outcome_override:hard_reject', 'kept_outcome_override:pay_below_floor'])
             AND NOT EXISTS (
               SELECT 1 FROM jsonb_array_elements(COALESCE(lowered.readiness_json->'checks', '[]'::jsonb)) AS item(check_result)
                WHERE item.check_result->>'status' = 'BLOCKED' AND item.check_result->>'key' <> 'AVAILABILITY')
             AND NOT EXISTS (
               SELECT 1 FROM match_runs later
                WHERE later.workspace_id = job.workspace_id AND later.canonical_job_id = job.id
                  AND later.status = 'COMPLETED' AND later.started_at > lowered.created_at))
      )
      AND NOT COALESCE(
        run.status = 'COMPLETED'
        AND run.canonical_job_id = job.id
        AND run.job_version_id = job.latest_job_version_id
        AND run.profile_version_id = active_profile.id
        AND run.requirement_set_id = version.active_requirement_set_id
        AND run.job_content_hash = version.content_hash
        AND run.context_fingerprint IS NOT NULL,
        FALSE)
    )
    -- 2. Restored from the archive with a result, and nothing has replaced it since.
    OR (
      (job.recommendation_outcome IS NOT NULL OR job.recommendation_eligibility IS NOT NULL
        OR job.recommendation_requirement_score IS NOT NULL)
      AND EXISTS (
        SELECT 1 FROM job_archive_events restore_event
         WHERE restore_event.workspace_id = job.workspace_id AND restore_event.canonical_job_id = job.id
           AND restore_event.action IN ('RESTORED', 'REPOST_REACTIVATED')
           AND restore_event.details->>'rematch_required' = 'true'
           AND (job.archived_at IS NULL OR restore_event.event_at <= job.archived_at)
           -- A new match.
           AND NOT EXISTS (
             SELECT 1 FROM match_runs rematch
              WHERE rematch.workspace_id = job.workspace_id AND rematch.canonical_job_id = job.id
                AND rematch.status = 'COMPLETED' AND rematch.started_at > restore_event.event_at)
           -- A hard reject.
           AND NOT EXISTS (
             SELECT 1 FROM gate_decisions rejected
              WHERE rejected.workspace_id = job.workspace_id AND rejected.canonical_job_id = job.id
                AND rejected.decision = 'HARD_REJECT' AND rejected.created_at > restore_event.event_at)
           -- A no-match verdict: the job was routed since and no lane takes it.
           AND NOT (
             job.routing_disposition IS NOT DISTINCT FROM 'POLICY_NO_MATCH'
             AND EXISTS (
               SELECT 1 FROM pipeline_tasks routed
                WHERE routed.workspace_id = job.workspace_id AND routed.task_type = 'ROUTE_LANE'
                  AND routed.status = 'COMPLETED' AND routed.repair_action IS DISTINCT FROM 'SKIPPED_ARCHIVED_JOB'
                  AND routed.payload->>'job_version_id' = job.latest_job_version_id::text
                  AND routed.completed_at > restore_event.event_at))
           -- An ineligible verdict.
           AND NOT EXISTS (
             SELECT 1 FROM deterministic_decisions verdict
              WHERE verdict.workspace_id = job.workspace_id AND verdict.canonical_job_id = job.id
                AND verdict.created_at > restore_event.event_at
                AND verdict.recommendation_eligibility = 'INELIGIBLE'
                AND (
                  verdict.decision_json->'trace'->'notes' ?| ARRAY['kept_outcome_override:hard_reject', 'kept_outcome_override:pay_below_floor']
                  OR (verdict.decision_json->'trace'->'notes' ? 'kept_outcome_override:readiness_blocked'
                      AND EXISTS (
                        SELECT 1 FROM jsonb_array_elements(COALESCE(verdict.readiness_json->'checks', '[]'::jsonb)) AS item(check_result)
                         WHERE item.check_result->>'status' = 'BLOCKED' AND item.check_result->>'key' <> 'AVAILABILITY'))
                )))
    )
    -- 3. Lifted out of rejection by a re-gate (gate_decisions) with a result, and nothing has replaced it since.
    OR (
      (job.recommendation_outcome IS NOT NULL OR job.recommendation_eligibility IS NOT NULL
        OR job.recommendation_requirement_score IS NOT NULL)
      AND job.gate_decision IS DISTINCT FROM 'HARD_REJECT'
      AND COALESCE(job.processing_state, job.processing_status) IS DISTINCT FROM 'HARD_REJECTED'
      AND NOT COALESCE(COALESCE(job.processing_state, job.processing_status) = 'UNMATCHED'
                       AND job.routing_disposition = 'POLICY_NO_MATCH', FALSE)
      AND EXISTS (
        SELECT 1 FROM gate_decisions lifted
         WHERE lifted.workspace_id = job.workspace_id AND lifted.canonical_job_id = job.id AND lifted.decision <> 'HARD_REJECT'
           AND (job.archived_at IS NULL OR lifted.created_at <= job.archived_at)
           AND (SELECT earlier.decision FROM gate_decisions earlier
                 WHERE earlier.workspace_id = lifted.workspace_id AND earlier.canonical_job_id = lifted.canonical_job_id
                   AND (earlier.created_at, earlier.id) < (lifted.created_at, lifted.id)
                 ORDER BY earlier.created_at DESC, earlier.id DESC LIMIT 1) = 'HARD_REJECT'
           AND NOT EXISTS (
             SELECT 1 FROM gate_decisions again
              WHERE again.workspace_id = lifted.workspace_id AND again.canonical_job_id = lifted.canonical_job_id
                AND again.decision = 'HARD_REJECT' AND (again.created_at, again.id) > (lifted.created_at, lifted.id))
           AND NOT EXISTS (
             SELECT 1 FROM match_runs rematch
              WHERE rematch.workspace_id = lifted.workspace_id AND rematch.canonical_job_id = lifted.canonical_job_id
                AND rematch.status = 'COMPLETED' AND rematch.started_at > lifted.created_at)
           -- An ineligible verdict.
           AND NOT EXISTS (
             SELECT 1 FROM deterministic_decisions verdict
              WHERE verdict.workspace_id = job.workspace_id AND verdict.canonical_job_id = job.id
                AND verdict.created_at > lifted.created_at
                AND verdict.recommendation_eligibility = 'INELIGIBLE'
                AND (
                  verdict.decision_json->'trace'->'notes' ?| ARRAY['kept_outcome_override:hard_reject', 'kept_outcome_override:pay_below_floor']
                  OR (verdict.decision_json->'trace'->'notes' ? 'kept_outcome_override:readiness_blocked'
                      AND EXISTS (
                        SELECT 1 FROM jsonb_array_elements(COALESCE(verdict.readiness_json->'checks', '[]'::jsonb)) AS item(check_result)
                         WHERE item.check_result->>'status' = 'BLOCKED' AND item.check_result->>'key' <> 'AVAILABILITY'))
                )))
    )
  );

COMMENT ON VIEW v_job_awaiting_rematch IS
  'Jobs keeping a stored result until a re-match, since when, whether archived (outside the 7-day count) and, in no_rematch_reason, why nothing can re-match one as it stands. Cleared only by a new match, a hard reject, a confirmed closure, the owner''s removal, or an ineligible or no-match verdict. Read by the lists and by the zero check awaiting_rematch_over_limit.';

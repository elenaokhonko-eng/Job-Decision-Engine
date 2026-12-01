-- Migration 129: the link the availability re-check would read, and whether it is a LinkedIn link.
--
-- LinkedIn is never requested, so a job whose re-check link is on LinkedIn is never re-read: once lapsed it stays
-- hidden, and the app counts those jobs. That count must use the same link as the re-check, which is not always
-- canonical_jobs.canonical_url (set from the first sighting).
--
--   link          : of the current version's observations, the retrieved posting before the alert card, newest first
--                   (then by id): its source_url, else its canonical_apply_url, else the job's canonical_url. The
--                   statement of seedAvailabilityRechecks and findRecheckCandidate (src/tasks/availabilityRecheck.ts);
--                   a test fails if they differ.
--   linkedin_link : that link is on a LinkedIn host, or carries a LinkedIn URL inside it (a tracking wrapper), as the
--                   re-check's link rule reads it. The pattern is LINKEDIN_LINK_SQL_PATTERN of
--                   src/platform/security/linkedInRequests.ts; a test fails if the two differ.
--
-- Additive: a new view only. No table, row or existing view changes.
--
-- Rollback, in this order:
--   1. Revert the code that reads the view (the Streamlit LinkedIn count).
--   2. DROP VIEW IF EXISTS v_job_recheck_link;
--   3. DELETE FROM schema_migrations WHERE version = '129_job_recheck_link_view.sql';

CREATE OR REPLACE VIEW v_job_recheck_link AS
SELECT
  job.workspace_id,
  job.id AS canonical_job_id,
  job.latest_job_version_id AS job_version_id,
  chosen.link,
  COALESCE(chosen.link ~* '^[[:space:]]*https?://([^/?#]*[.@])?(linkedin[.]com|linkedin[.]cn|lnkd[.]in|licdn[.]com)[.]*(:[0-9]*)?([/?#]|$)|([=?&#/]|%2f|%3d|%3f|%26)([a-z0-9-]+([.]|%2e))*(linkedin([.]|%2e)(com|cn)|lnkd([.]|%2e)in|licdn([.]|%2e)com)[.]*(:[0-9]+)?(/|%2f)', FALSE) AS linkedin_link
FROM canonical_jobs AS job
LEFT JOIN LATERAL (
  SELECT seen.source_url, seen.canonical_apply_url
    FROM raw_job_observations AS seen
   WHERE seen.workspace_id = job.workspace_id
     AND seen.job_version_id = job.latest_job_version_id
   ORDER BY (seen.source_name = 'GMAIL_ALERT') ASC, seen.retrieved_at DESC, seen.id ASC
   LIMIT 1
) AS observation ON TRUE
CROSS JOIN LATERAL (
  SELECT COALESCE(observation.source_url, observation.canonical_apply_url, job.canonical_url) AS link
) AS chosen
WHERE job.latest_job_version_id IS NOT NULL;

COMMENT ON VIEW v_job_recheck_link IS
  'One row per job with a current version: the link the availability re-check would read and whether it is a LinkedIn link, which is never requested.';

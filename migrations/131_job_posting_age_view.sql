-- Migration 131: posting age on the list basis, computed at read time (ADR 0002 decision 12).
--
-- Age counts from the later of the posting date and the repost date, else from first seen, and the basis is
-- shown. A repost date counts only when the version's freshness basis marks it as a genuine repost (the rule of
-- isRepostFreshnessBasis). First seen is the earliest first_seen_at over every version of the job, so a new version
-- written by a re-import or a save never resets it. A date more than one day ahead of now() is not used.
--
--   posting_age_basis    : REPOSTED_AT, POSTED_AT, FIRST_SEEN or UNKNOWN
--   posting_age_basis_at : the date the age counts from (NULL when UNKNOWN)
--   posting_age_days     : whole days from that date to now(), at least 0 (NULL when UNKNOWN)
--
-- The list age limit is NOT in this view: it has no default and lives in the `lists` preference domain, which is
-- not published yet. The reader compares posting_age_days with the limit it is given. Posting age never rejects.
-- The rule is src/modules/decision/domain/postingAge.ts (resolvePostingAge); a test compares the two.
--
-- Additive: a new view only. No table, row or existing view changes.
--
-- Rollback, in this order:
--   1. Revert the code that reads the view (the Streamlit older-postings group).
--   2. DROP VIEW IF EXISTS v_job_posting_age;
--   3. DELETE FROM schema_migrations WHERE version = '131_job_posting_age_view.sql';

CREATE OR REPLACE VIEW v_job_posting_age AS
SELECT
  job.workspace_id,
  job.id AS canonical_job_id,
  job.latest_job_version_id AS job_version_id,
  dated.posting_age_basis,
  dated.posting_age_basis_at,
  CASE
    WHEN dated.posting_age_basis_at IS NULL THEN NULL
    ELSE GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (NOW() - dated.posting_age_basis_at)) / 86400))::integer
  END AS posting_age_days
FROM canonical_jobs AS job
JOIN job_versions AS version
  ON version.workspace_id = job.workspace_id
 AND version.canonical_job_id = job.id
 AND version.id = job.latest_job_version_id
CROSS JOIN LATERAL (
  SELECT
    CASE WHEN version.source_published_at <= NOW() + INTERVAL '1 day' THEN version.source_published_at END AS posted_at,
    CASE
      WHEN version.freshness_basis LIKE 'REPOSTED_AT%' AND version.reposted_at <= NOW() + INTERVAL '1 day'
        THEN version.reposted_at
    END AS reposted_at,
    (
      SELECT MIN(any_version.first_seen_at)
      FROM job_versions AS any_version
      WHERE any_version.workspace_id = job.workspace_id
        AND any_version.canonical_job_id = job.id
        AND any_version.first_seen_at <= NOW() + INTERVAL '1 day'
    ) AS first_seen_at
) AS candidate
CROSS JOIN LATERAL (
  SELECT
    CASE
      WHEN candidate.reposted_at IS NOT NULL
        AND (candidate.posted_at IS NULL OR candidate.reposted_at >= candidate.posted_at) THEN 'REPOSTED_AT'
      WHEN candidate.posted_at IS NOT NULL THEN 'POSTED_AT'
      WHEN candidate.first_seen_at IS NOT NULL THEN 'FIRST_SEEN'
      ELSE 'UNKNOWN'
    END AS posting_age_basis,
    CASE
      WHEN candidate.reposted_at IS NOT NULL
        AND (candidate.posted_at IS NULL OR candidate.reposted_at >= candidate.posted_at) THEN candidate.reposted_at
      ELSE COALESCE(candidate.posted_at, candidate.first_seen_at)
    END AS posting_age_basis_at
) AS dated
WHERE job.latest_job_version_id IS NOT NULL;

COMMENT ON VIEW v_job_posting_age IS
  'One row per job with a current version: posting age at read time on the list basis (later of posting and repost date, else first seen over all versions) with the basis shown. No limit is applied here; posting age never rejects.';

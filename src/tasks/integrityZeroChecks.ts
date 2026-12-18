/**
 * Must-be-zero checks for the rehearsal and for every reconcile run. Each check returns a count and a
 * short sample of ids (never titles or employers); any count above zero is an error. Read only.
 * Wired into scripts/reconcile_pipeline.ts and scripts/check_integrity.ts, so the scripts hold no SQL.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { findReturnedLeadsNotQueued } from "../ingestion/nonterminalRecovery.js";
import type pg from "pg";

import { OWNER_SAVED_SOURCE_NAMES } from "../services/jobArchiveHardRejectedPolicy.js";
import { GATE_VERSION } from "../contracts/version.js";
import { leadReadModelAvailable } from "../modules/catalog/index.js";
import { listClosingDatePassedJobIds } from "../modules/catalog/index.js";
import { DECIDER_VERSION, deciderVersionRefreshSql } from "../pipeline/deciderVersion.js";
import { sourceContentEvidencePredicate } from "../pipeline/descriptionQuality.js";
import { AWAITING_REMATCH_LIMIT_DAYS } from "../modules/decision/index.js";
import { LANE_ROUTER_RULE_VERSION } from "../pipeline/laneRouter.js";
import { DETERMINISTIC_EXTRACTOR_VERSION } from "../requirements/deterministicExtractors.js";
import { routableWorkabilityVerificationSql } from "../pipeline/verificationRouting.js";
import { OUTCOME_CONFLICT_REPAIR_ACTION, deciderReachableSql, deciderSeedableSql } from "./seedQueryScope.js";
import {
  ROUTABLE_VERIFICATION_SQL,
  currentMatchForVersionSql,
  decisionRequiresMatchSql,
  rematchBlockedOnIncompleteContentSql,
  type RematchBlockedContentPart,
  supersededProfileMatchSql,
} from "./stageTaskWorker.js";
import { ROUTABLE_WORKABILITY_VERIFICATION_CODES, STATES_PAST_GATE } from "../pipeline/verificationRouting.js";
import { decidableJobVersionSql, findTasksCompletedWithoutResult } from "./completedWithoutResult.js";

type Queryable = Pick<pg.PoolClient, "query">;

export interface ZeroCheckResult {
  readonly name: string;
  readonly total: number;
  readonly sample: readonly string[];
  readonly detail?: Record<string, number>;
  /** Cases the check leaves out on purpose, by name, so they are still seen. */
  readonly reportedNotCounted?: Record<string, number>;
  /** Up to SAMPLE ids per reportedNotCounted key (printed as 8-character prefixes). */
  readonly reportedNotCountedSample?: Record<string, readonly string[]>;
  /** Set when the check could not run. Its total of 0 is then not a pass. */
  readonly notEvaluated?: string;
}

const SAMPLE = 10;

function result(name: string, ids: readonly string[], detail?: Record<string, number>): ZeroCheckResult {
  return { name, total: ids.length, sample: ids.slice(0, SAMPLE), ...(detail ? { detail } : {}) };
}

/** A job whose latest gate result is HARD_REJECT still carries a recommendation. */
export async function rejectedJobsWithRecommendation(db: Queryable, workspaceId: string): Promise<ZeroCheckResult> {
  const { rows } = await db.query<{ id: string }>(
    `WITH latest AS (
       SELECT DISTINCT ON (canonical_job_id) canonical_job_id, decision
         FROM gate_decisions WHERE workspace_id = $1::uuid
        ORDER BY canonical_job_id, created_at DESC, id DESC)
     SELECT c.id::text AS id
       FROM canonical_jobs c JOIN latest l ON l.canonical_job_id = c.id
      WHERE c.workspace_id = $1::uuid AND l.decision = 'HARD_REJECT' AND c.archived_at IS NULL AND NOT c.is_test_fixture
        AND (c.recommendation_outcome IN ('PRIORITY', 'REVIEW', 'TRACK') OR c.recommendation_eligibility IN ('ELIGIBLE', 'VERIFY'))
      ORDER BY c.id`,
    [workspaceId],
  );
  return result("rejected_job_with_recommendation", rows.map((row) => row.id));
}

/** A job in the Apply Now or Top 10 list whose current version is not confirmed open (v_job_availability_current). */
export const LISTED_JOB_VIEWS: Readonly<Record<string, string>> = {
  apply_now: "v_apply_now_jobs_stage3_scoped",
  top_10: "v_top_ten_ready_jobs_stage3_scoped",
};

export async function listedJobsNotCurrentlyOpen(
  db: Queryable,
  workspaceId: string,
  lists: Readonly<Record<string, string>> = LISTED_JOB_VIEWS,
): Promise<ZeroCheckResult> {
  for (const view of Object.values(lists)) {
    if (!/^[a-z_][a-z0-9_]*$/.test(view)) throw new Error("A listed-job view name must be a plain identifier.");
  }
  const ids: string[] = [];
  const detail: Record<string, number> = {};
  for (const [label, view] of Object.entries(lists)) {
    const { rows } = await db.query<{ id: string }>(
      `SELECT DISTINCT listed.canonical_job_id::text AS id
         FROM ${view} listed
         LEFT JOIN v_job_availability_current availability
           ON availability.workspace_id = listed.workspace_id
          AND availability.canonical_job_id = listed.canonical_job_id
          AND availability.job_version_id::text = listed.job_version_id::text
        WHERE listed.workspace_id = $1::uuid
          AND NOT COALESCE(availability.availability_current, FALSE)
        ORDER BY 1`,
      [workspaceId],
    );
    detail[label] = rows.length;
    ids.push(...rows.map((row) => `${label}:${row.id}`));
  }
  return result("listed_job_not_currently_open", ids, detail);
}

/** The lists the owner reads. Each query is taken from the app's own source, so the check sees what the app shows. */
export const CLOSING_DATE_STREAMLIT_LISTS: readonly string[] = [
  "TOP_TEN_READY_QUERY", "APPLY_NOW_JOBS_QUERY", "VERIFY_THEN_APPLY_JOBS_QUERY", "REVIEW_JOBS_QUERY", "TRACK_JOBS_QUERY",
];

/**
 * A job hidden by a passed closing date (availability_closing_date_passed) that is still in one of the app's lists, or
 * got an AI queue row at or after that date. A row queued before the date is allowed: it waits and is not claimed.
 */
export async function closingDateJobsInListOrQueue(
  db: Queryable,
  workspaceId: string,
  appSource: string = readFileSync(path.resolve(process.cwd(), "streamlit_app.py"), "utf8"),
): Promise<ZeroCheckResult> {
  const hidden = new Set(await listClosingDatePassedJobIds(db as never, workspaceId));
  const ids: string[] = [];
  const detail: Record<string, number> = {};
  for (const name of CLOSING_DATE_STREAMLIT_LISTS) {
    const query = new RegExp(`\\b${name}\\s*=\\s*"""([\\s\\S]*?)"""`).exec(appSource)?.[1];
    if (!query || query.split("%s").length !== 2) throw new Error(`The list query ${name} was not found with one parameter.`);
    const { rows } = await db.query<{ id: string }>(
      `SELECT DISTINCT listed.canonical_job_id::text AS id FROM (${query.replace("%s", "$1")}) listed ORDER BY 1`,
      [workspaceId],
    );
    const found = rows.filter((row) => hidden.has(row.id));
    detail[name] = found.length;
    ids.push(...found.map((row) => `${name}:${row.id}`));
  }
  const queued = await db.query<{ id: string }>(
    `SELECT DISTINCT queue.canonical_job_id::text AS id
       FROM evaluation_queue queue
       JOIN v_job_availability_current availability
         ON availability.workspace_id = queue.workspace_id AND availability.canonical_job_id = queue.canonical_job_id
      WHERE queue.workspace_id = $1::uuid AND queue.status IN ('PENDING', 'RETRY_WAIT', 'EVALUATING')
        AND availability.availability_closing_date_passed AND queue.enqueued_at >= availability.source_expires_at
      ORDER BY 1`,
    [workspaceId],
  );
  detail.evaluation_queue = queued.rows.length;
  ids.push(...queued.rows.map((row) => `evaluation_queue:${row.id}`));
  return result("closing_date_job_in_list_or_queue", ids, detail);
}

/** A task COMPLETED with no result row, including RECHECK_AVAILABILITY. */
export async function completedTasksWithoutResult(db: Queryable, workspaceId: string): Promise<ZeroCheckResult> {
  const report = await findTasksCompletedWithoutResult(db, workspaceId, { sampleLimit: SAMPLE });
  return { name: "task_completed_without_result", total: report.total, sample: report.sample.map((row) => row.taskId), detail: report.byTaskType };
}

/** A routable NEEDS_VERIFICATION job with no active task and no match run: nothing will carry it on. */
export async function routableVerificationJobsStranded(db: Queryable, workspaceId: string): Promise<ZeroCheckResult> {
  // Active task targets are collected once; each job is then matched by equality (two hashed semi-joins),
  // not by an OR over JSON keys inside a per-job scan.
  const { rows } = await db.query<{ id: string }>(
    `WITH active AS (
       SELECT task.payload->>'canonical_job_id' AS canonical_job_id, task.payload->>'job_version_id' AS job_version_id
         FROM pipeline_tasks task
        WHERE task.workspace_id = $1::uuid AND task.status IN ('PENDING', 'RUNNING', 'RETRY_WAIT', 'BLOCKED_DEPENDENCY'))
     SELECT c.id::text AS id
       FROM canonical_jobs c
      WHERE c.workspace_id = $1::uuid AND c.archived_at IS NULL AND NOT c.is_test_fixture
        AND ${routableWorkabilityVerificationSql("c")}
        AND c.latest_match_run_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM active a WHERE a.canonical_job_id = c.id::text)
        AND NOT EXISTS (SELECT 1 FROM active a WHERE a.job_version_id = c.latest_job_version_id::text)
      ORDER BY c.id`,
    [workspaceId],
  );
  return result("routable_verification_job_stranded", rows.map((row) => row.id));
}

/**
 * A job the owner saved, applied to or held BEFORE any automatic archive rule archived it (age rule, hard-reject
 * rule, snippet expiry, availability re-check, link repair). Any archive whose reason is not a manual one counts,
 * and the protection must predate the archive and have been in force at that moment (a hold counts only if not
 * released and not expired then). A job saved or held after a legitimate archive is not a violation. The detail
 * counts violations per archive reason (POSTING_NOT_CONFIRMABLE is always present).
 */
export async function protectedJobsAutoArchived(db: Queryable, workspaceId: string): Promise<ZeroCheckResult> {
  const { rows } = await db.query<{ id: string; archive_reason: string | null }>(
    `SELECT c.id::text AS id, c.archive_reason
       FROM canonical_jobs c
      WHERE c.workspace_id = $1::uuid AND c.archived_at IS NOT NULL
        AND UPPER(COALESCE(c.archive_reason, '')) NOT LIKE 'MANUAL%'
        AND (
          EXISTS (SELECT 1 FROM job_versions v JOIN raw_job_observations o
                    ON o.workspace_id = v.workspace_id AND o.job_version_id = v.id
                   WHERE v.workspace_id = c.workspace_id AND v.canonical_job_id = c.id
                     AND UPPER(o.source_name) = ANY($2::text[]) AND o.retrieved_at < c.archived_at)
          OR EXISTS (SELECT 1 FROM application_records a
                      WHERE a.workspace_id = c.workspace_id AND a.canonical_job_id = c.id
                        AND a.created_at < c.archived_at AND a.status NOT IN ('REJECTED', 'WITHDRAWN', 'CLOSED'))
          OR EXISTS (SELECT 1 FROM job_archive_holds h
                      WHERE h.workspace_id = c.workspace_id AND h.canonical_job_id = c.id
                        AND h.hold_type = 'USER_PRESERVE' AND h.created_at < c.archived_at
                        AND h.expires_at > c.archived_at AND (h.released_at IS NULL OR h.released_at > c.archived_at))
        )
      ORDER BY c.id`,
    [workspaceId, [...OWNER_SAVED_SOURCE_NAMES]],
  );
  const detail: Record<string, number> = { POSTING_NOT_CONFIRMABLE: 0 };
  for (const row of rows) detail[row.archive_reason ?? "UNKNOWN"] = (detail[row.archive_reason ?? "UNKNOWN"] ?? 0) + 1;
  return result("protected_job_auto_archived", rows.map((row) => row.id), detail);
}

/**
 * A terminal (HARD_REJECTED / UNMATCHED) job whose decider-version reassessment would have changed its stored outcome: the task
 * was closed with repair_action OUTCOME_CONFLICT_ON_TERMINAL_JOB, the job was left untouched, and its latest decision is still
 * stale. It stays red until an operator resolves it (fixes the stored outcome or the rule). Excluded from the decider stage
 * (deciderSeedableSql), so a conflicted job is counted once, here, and not also as a stale decision.
 */
export async function terminalOutcomeConflicts(db: Queryable, workspaceId: string): Promise<ZeroCheckResult> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT DISTINCT c.id::text AS id
       FROM pipeline_tasks t
       JOIN canonical_jobs c ON c.workspace_id = t.workspace_id AND c.latest_job_version_id::text = t.payload->>'job_version_id'
      WHERE t.workspace_id = $1::uuid AND t.task_type = 'DECIDE_RECOMMENDATION' AND t.status = 'COMPLETED'
        AND t.repair_action = '${OUTCOME_CONFLICT_REPAIR_ACTION}'
        AND t.payload->'outcome_conflict'->>'decider_version' = $2
        AND c.archived_at IS NULL AND NOT c.is_test_fixture
        AND COALESCE(c.processing_state, c.processing_status) IN ('HARD_REJECTED', 'UNMATCHED')
        AND c.recommendation_outcome IS NOT NULL
        -- Still unresolved: no decision stamped under the current decider version exists for this version (also true when
        -- the job never had a decision, which the stale-decision arm cannot see).
        AND NOT EXISTS (
          SELECT 1 FROM deterministic_decisions d
           WHERE d.workspace_id = c.workspace_id AND d.job_version_id = c.latest_job_version_id AND d.decider_version = $2)
      ORDER BY 1`,
    [workspaceId, DECIDER_VERSION],
  );
  return result("terminal_outcome_conflict", rows.map((row) => row.id));
}

/**
 * A live job whose stored state is past the gate (lane routed, matched, queued or evaluated) while the latest gate decision of its
 * CURRENT version is HARD_REJECT, or NEEDS_VERIFICATION with a result that is not routable. Routable verification (an open work
 * mode, territory, location, office-day or travel fact) is not counted: it continues through routing and matching by design, so
 * MATCHED with that gate result is correct. A job whose gate row is a posting/availability flag (facts_conflict) keeps its state by
 * design and is not counted. The next gate version refresh of the job (stamp) brings the state back; nothing is cleared.
 */
export async function jobsPastGateWithParkedOrRejectedResult(db: Queryable, workspaceId: string): Promise<ZeroCheckResult> {
  const routable = ROUTABLE_WORKABILITY_VERIFICATION_CODES.map((code) => `'${code}'`).join(", ");
  const required = ["GATE_UNKNOWN_WORK_MODE", "NEEDS_VERIFICATION_HIRING_TERRITORY", "NEEDS_VERIFICATION_LOCATION_DETAIL",
    "NEEDS_VERIFICATION_OFFICE_DAYS", "NEEDS_VERIFICATION_TRAVEL"].map((code) => `'${code}'`).join(", ");
  const { rows } = await db.query<{ id: string; decision: string }>(
    `SELECT c.id::text AS id, g.decision
       FROM canonical_jobs c
       JOIN LATERAL (
         SELECT decision,
                ARRAY(SELECT jsonb_array_elements_text(CASE WHEN jsonb_typeof(rejection_codes) = 'array' THEN rejection_codes ELSE '[]'::jsonb END)) AS codes
           FROM gate_decisions
          WHERE workspace_id = c.workspace_id AND job_version_id = c.latest_job_version_id
          ORDER BY created_at DESC, id DESC LIMIT 1) g ON TRUE
      WHERE c.workspace_id = $1::uuid AND c.archived_at IS NULL AND NOT c.is_test_fixture
        AND COALESCE(c.processing_state, c.processing_status) = ANY($2::text[])
        AND COALESCE(c.workability_facts->'facts_conflict', 'null'::jsonb) = 'null'::jsonb
        AND (g.decision = 'HARD_REJECT'
             OR (g.decision = 'NEEDS_VERIFICATION'
                 AND NOT (g.codes <@ ARRAY[${routable}]::text[]
                          AND g.codes && ARRAY[${required}]::text[])))
      ORDER BY c.id`,
    [workspaceId, [...STATES_PAST_GATE]],
  );
  const detail: Record<string, number> = {};
  for (const row of rows) detail[row.decision] = (detail[row.decision] ?? 0) + 1;
  return result("job_past_gate_with_parked_or_rejected_result", rows.map((row) => row.id), detail);
}

export interface ReportedDecisionCounts {
  /** Live jobs with an outcome and a stale or unstamped latest decision that no seed reaches, by state. Never an error. */
  readonly unseeded_stale_decisions: Record<string, number>;
  /** Live jobs with an outcome but no latest decision at all, by state. The decider-version seed needs a decision to compare. Never an error. */
  readonly outcome_without_latest_decision: Record<string, number>;
}

/** Visibility only: states the decider-version seed cannot reach must not stay invisible, and must not fail a reconcile. */
export async function reportedDecisionCounts(db: Queryable, workspaceId: string): Promise<ReportedDecisionCounts> {
  const count = async (extra: string): Promise<Record<string, number>> => {
    const { rows } = await db.query<{ state: string; n: number }>(
      `SELECT COALESCE(c.processing_state, c.processing_status) AS state, COUNT(*)::int AS n
         FROM canonical_jobs c
        WHERE c.workspace_id = $1::uuid AND c.archived_at IS NULL AND NOT c.is_test_fixture
          AND COALESCE(c.processing_state, c.processing_status) <> 'MANUALLY_REMOVED'
          AND c.recommendation_outcome IS NOT NULL
          ${extra}
        GROUP BY 1 ORDER BY 1`,
      [workspaceId],
    );
    return Object.fromEntries(rows.map((row) => [row.state, row.n]));
  };
  return {
    unseeded_stale_decisions: await count(`AND ${deciderVersionRefreshSql("c")} AND NOT (${deciderReachableSql("c")})`),
    outcome_without_latest_decision: await count("AND c.latest_deterministic_decision_id IS NULL"),
  };
}

/** The two disjoint reasons a re-match waits on content: each a named line of the matcher arm (reported, never a stop). */
const REMATCH_BLOCKED_KEYS: Readonly<Record<string, RematchBlockedContentPart>> = {
  rematch_blocked_on_incomplete_content: "DESCRIPTION_NOT_COMPLETE",
  rematch_blocked_complete_description_no_source_evidence: "COMPLETE_DESCRIPTION_NO_SOURCE_EVIDENCE",
};

/** The matcher arm of the stale-stage check; `filter` is the one clause that differs between the counted and the named set. */
const matcherArmSql = (filter: string): string => `SELECT c.id::text AS id
              FROM canonical_jobs c
              JOIN match_runs mr ON mr.workspace_id = c.workspace_id AND mr.id = c.latest_match_run_id
             WHERE c.workspace_id = $1::uuid AND NOT c.is_test_fixture
               AND ${supersededProfileMatchSql()}
               ${filter}`;

/**
 * A stage result the version-reopen seeds in stageTaskWorker.ts would reopen, per stage: narrower than "any
 * older version", it equals the seed conditions (the matcher check reuses supersededProfileMatchSql, the lane
 * router check lists only the states a rule-version bump reopens, the extractor check leaves out versions
 * blocked on JOB_CONTENT). A job no seed reopens is never counted, so the strict post-drain reconcile cannot
 * stay red on it. After the seeds have drained it must be zero. */
export async function staleStageResults(db: Queryable, workspaceId: string): Promise<ZeroCheckResult> {
  const stages: Record<string, { sql: string; params: unknown[] }> = {
    extractor: {
      sql: `SELECT c.id::text AS id
              FROM canonical_jobs c
              JOIN job_versions jv ON jv.workspace_id = c.workspace_id AND jv.id = c.latest_job_version_id
              JOIN requirement_sets rs ON rs.workspace_id = jv.workspace_id AND rs.id = jv.active_requirement_set_id
              JOIN requirement_set_identities ri ON ri.workspace_id = rs.workspace_id AND ri.id = rs.requirement_identity_id
             WHERE c.workspace_id = $1::uuid AND c.archived_at IS NULL AND NOT c.is_test_fixture
               AND COALESCE(c.processing_state, c.processing_status) IN
                   ('RAW_STAGED', 'PREQUALIFIED', 'LANE_ROUTED', 'ROUTING_DEFERRED', 'MATCHED', 'QUEUED_FOR_AI', 'EVALUATING', 'AI_EVALUATED', 'EVALUATED')
               AND ri.deterministic_extractor_version IS DISTINCT FROM $2
               -- The seed leaves a version blocked on missing posting content alone: it resumes when the content arrives.
               AND NOT EXISTS (
                 SELECT 1 FROM pipeline_tasks blocked
                  WHERE blocked.workspace_id = c.workspace_id AND blocked.task_type = 'EXTRACT_DETERMINISTIC_REQUIREMENTS'
                    AND blocked.status = 'BLOCKED_DEPENDENCY' AND blocked.blocked_on = 'JOB_CONTENT'
                    AND blocked.payload->>'job_version_id' = jv.id::text)`,
      params: [DETERMINISTIC_EXTRACTOR_VERSION],
    },
    // Exactly the jobs the MATCH_PROFILE_EVIDENCE re-match seed selects: the seed's own predicates
    // (eligible, routed, PRIORITY/REVIEW/TRACK, unique active profile, latest match under another profile
    // or policy version). The one thing the seed leaves alone besides is a re-match blocked on JOB_CONTENT
    // while the content is still incomplete (rematchBlockedOnIncompleteContentSql, like the extractor arm);
    // once the content is complete the seed reopens that re-match, so it is counted and must drain to zero.
    matcher: { sql: matcherArmSql(`AND NOT ${rematchBlockedOnIncompleteContentSql()}`), params: [] },
    // Only what a router RULE-version bump reopens in the ROUTE_LANE seed: PREQUALIFIED, routable
    // verification, ROUTING_DEFERRED (technical) and UNMATCHED with POLICY_NO_MATCH, each with a published
    // job-version embedding and not blocked on missing content. LANE_ROUTED, MATCHED and DEFERRED_BUDGET are
    // reopened only when the lane routing CONTENT changes (SUPERSEDED_LANE_ROUTING_SQL), never by rule version.
    lane_router: {
      sql: `SELECT c.id::text AS id
              FROM canonical_jobs c
              JOIN job_versions jv ON jv.workspace_id = c.workspace_id AND jv.id = c.latest_job_version_id
              JOIN lane_decisions ld ON ld.workspace_id = c.workspace_id AND ld.id = c.latest_lane_decision_id
             WHERE c.workspace_id = $1::uuid AND c.archived_at IS NULL AND NOT c.is_test_fixture
               AND (
                 COALESCE(c.processing_state, c.processing_status) = 'PREQUALIFIED'
                 OR ${ROUTABLE_VERIFICATION_SQL}
                 OR (COALESCE(c.processing_state, c.processing_status) = 'ROUTING_DEFERRED'
                     AND COALESCE(c.routing_disposition, 'TECHNICAL_DEFERRED') = 'TECHNICAL_DEFERRED')
                 OR (COALESCE(c.processing_state, c.processing_status) = 'UNMATCHED' AND c.routing_disposition = 'POLICY_NO_MATCH')
               )
               AND EXISTS (
                 SELECT 1 FROM embedding_inputs ei
                   JOIN v_published_semantic_embeddings se ON se.workspace_id = ei.workspace_id AND se.embedding_input_id = ei.id
                  WHERE ei.workspace_id = c.workspace_id AND ei.source_type = 'JOB_VERSION' AND ei.source_id = jv.id)
               AND NOT EXISTS (
                 SELECT 1 FROM pipeline_tasks blocked
                  WHERE blocked.workspace_id = c.workspace_id AND blocked.task_type = 'ROUTE_LANE'
                    AND blocked.status = 'BLOCKED_DEPENDENCY' AND blocked.blocked_on = 'JOB_CONTENT'
                    AND blocked.payload->>'job_version_id' = jv.id::text)
               AND LEFT(ld.model_version, LENGTH($2)) IS DISTINCT FROM $2`,
      params: [LANE_ROUTER_RULE_VERSION],
    },
  };
  // Seed-equal, like the stages above. decider: the DECIDE seed's decider-version arm (a live job whose latest decision
  // has another or no decider_version), limited to what the decider itself processes (complete description with source
  // content). gate: the gate version seed (latest gate decision older than the running version, no gate task in flight).
  stages.decider = {
    sql: `SELECT c.id::text AS id
            FROM canonical_jobs c
           WHERE c.workspace_id = $1::uuid AND c.archived_at IS NULL AND NOT c.is_test_fixture
             AND ${deciderReachableSql("c")}
             AND ${deciderVersionRefreshSql("c")}`,
    params: [],
  };
  stages.gate = {
    sql: `SELECT c.id::text AS id
            FROM canonical_jobs c
            JOIN job_versions jv ON jv.workspace_id = c.workspace_id AND jv.id = c.latest_job_version_id
            JOIN LATERAL (
              SELECT gate.gate_version FROM gate_decisions gate
               WHERE gate.workspace_id = c.workspace_id AND gate.job_version_id = jv.id
               ORDER BY gate.created_at DESC, gate.id DESC LIMIT 1
            ) latest_gate ON TRUE
           WHERE c.workspace_id = $1::uuid AND c.archived_at IS NULL AND NOT c.is_test_fixture
             AND COALESCE(c.processing_state, c.processing_status) NOT IN ('RAW_STAGED', 'MANUALLY_REMOVED')
             AND c.description_quality_status = 'COMPLETE'
             AND ${sourceContentEvidencePredicate("c.workspace_id", "jv.id")}
             AND CASE WHEN latest_gate.gate_version ~ '^(gate-)?[0-9]{1,17}([-.][0-9]{1,17})*$'
                 THEN regexp_split_to_array(regexp_replace(latest_gate.gate_version, '^gate-', ''), '[-.]')::bigint[]
                      < regexp_split_to_array(regexp_replace($2::text, '^gate-', ''), '[-.]')::bigint[]
                 ELSE TRUE END
             AND NOT EXISTS (
               SELECT 1 FROM pipeline_tasks inflight
                WHERE inflight.workspace_id = c.workspace_id AND inflight.task_type = 'APPLY_HARD_GATES'
                  AND inflight.status IN ('PENDING', 'RUNNING', 'RETRY_WAIT', 'BLOCKED_DEPENDENCY')
                  AND inflight.payload->>'job_version_id' = jv.id::text)`,
    params: [GATE_VERSION],
  };
  const ids: string[] = [];
  const detail: Record<string, number> = {};
  for (const [stage, query] of Object.entries(stages)) {
    const { rows } = await db.query<{ id: string }>(query.sql, [workspaceId, ...query.params]);
    detail[stage] = rows.length;
    ids.push(...rows.map((row) => `${stage}:${row.id}`));
  }
  // The named line for the matcher exclusion: the matcher arm's SQL with the exclusion as the filter, once per reason (the
  // reasons are disjoint and together are exactly the excluded set), so no job is left out without being listed.
  const reportedNotCounted: Record<string, number> = {};
  const reportedNotCountedSample: Record<string, string[]> = {};
  for (const [key, part] of Object.entries(REMATCH_BLOCKED_KEYS)) {
    const { rows } = await db.query<{ id: string }>(matcherArmSql(`AND ${rematchBlockedOnIncompleteContentSql(part)}`), [workspaceId]);
    reportedNotCounted[key] = rows.length;
    reportedNotCountedSample[key] = rows.slice(0, SAMPLE).map((row) => row.id);
  }
  return { ...result("stage_result_older_than_rule_version", ids, detail), reportedNotCounted, reportedNotCountedSample };
}

/** Every list and queue a job can be ranked, shortlisted or evaluated from. A lead must be in none of them. */
export const LEAD_FREE_MEMBERSHIPS: Readonly<Record<string, string>> = {
  shortlist: "SELECT canonical_job_id FROM v_canonical_shortlist_scoped WHERE workspace_id = $1::uuid",
  apply_now: "SELECT canonical_job_id FROM v_apply_now_jobs_stage3_scoped WHERE workspace_id = $1::uuid",
  top_10: "SELECT canonical_job_id FROM v_top_ten_ready_jobs_stage3_scoped WHERE workspace_id = $1::uuid",
  track: "SELECT canonical_job_id FROM v_track_jobs_scoped WHERE workspace_id = $1::uuid",
  // The REJECTED and REMOVED buckets are the audit list, not a ranking: a rejected lead stays there.
  status_buckets: `SELECT canonical_job_id FROM v_job_status_buckets_scoped
                    WHERE workspace_id = $1::uuid AND status_bucket NOT IN ('REJECTED', 'REMOVED')`,
  evaluation_queue: `SELECT canonical_job_id FROM evaluation_queue
                      WHERE workspace_id = $1::uuid AND status IN ('PENDING', 'RETRY_WAIT', 'EVALUATING')`,
};

/**
 * A job-board or aggregator lead (v_job_lead_state) that is in a list or the AI queue. Without migration 123 there
 * is no definition to check: the result says it was not evaluated instead of reading as a clean pass.
 */
export async function leadsInListsOrQueue(db: Queryable, workspaceId: string): Promise<ZeroCheckResult> {
  const name = "lead_in_list_or_queue";
  if (!(await leadReadModelAvailable(db))) {
    return { ...result(name, [], { not_evaluated_migration_123_missing: 1 }), notEvaluated: "migration 123 is not applied" };
  }
  const ids = new Set<string>();
  const detail: Record<string, number> = {};
  for (const [label, members] of Object.entries(LEAD_FREE_MEMBERSHIPS)) {
    const { rows } = await db.query<{ id: string }>(
      `SELECT lead.canonical_job_id::text AS id
         FROM v_job_lead_state lead
        WHERE lead.workspace_id = $1::uuid AND lead.is_lead
          AND lead.canonical_job_id IN (${members})
        ORDER BY 1`,
      [workspaceId],
    );
    detail[label] = rows.length;
    for (const row of rows) ids.add(row.id);
  }
  return result(name, [...ids], detail);
}

/**
 * A job parked in QUEUED_FOR_AI because it was a lead, which is not one any more and was not queued again. Zero while
 * it legitimately waits (the owner's switch or cut-off, or the AI budget).
 */
export async function returnedLeadsNotQueued(db: Queryable, workspaceId: string): Promise<ZeroCheckResult> {
  return result("returned_lead_not_queued", await findReturnedLeadsNotQueued(db as never, workspaceId), {});
}

/**
 * "No route to content" in SQL, for a row aliased `c` (canonical_jobs): no FETCH_JOB_CONTENT task of any status for the
 * job, matched by canonical_job_id, by the job_version_id of any version of the job, or by an observation of the job.
 */
const NO_FETCH_JOB_CONTENT_TASK_SQL = `NOT EXISTS (
    SELECT 1 FROM pipeline_tasks ftask
     WHERE ftask.workspace_id = c.workspace_id AND ftask.task_type = 'FETCH_JOB_CONTENT'
       AND (ftask.payload->>'canonical_job_id' = c.id::text
         OR EXISTS (SELECT 1 FROM job_versions fv
                     WHERE fv.workspace_id = c.workspace_id AND fv.canonical_job_id = c.id
                       AND fv.id::text = ftask.payload->>'job_version_id')
         OR EXISTS (SELECT 1 FROM raw_job_observations fo
                      JOIN job_versions fov ON fov.workspace_id = fo.workspace_id AND fov.id = fo.job_version_id
                     WHERE fo.workspace_id = c.workspace_id AND fov.canonical_job_id = c.id
                       AND fo.id::text = ftask.payload->>'observation_id')))`;

/**
 * The two named lines of awaiting_rematch_over_limit: reported, not counted. Both are a known condition, a job with no
 * route to content (no FETCH_JOB_CONTENT task of any status for it, and description quality not COMPLETE, which includes NULL and UNKNOWN), whose
 * re-match cannot run until content arrives. Group A: the latest version's latest MATCH_PROFILE_EVIDENCE task is
 * BLOCKED_DEPENDENCY on JOB_CONTENT, and the job is not in a failure or support state (PROCESSING_ERROR,
 * NEEDS_MANUAL_REVIEW, RETRY_WAIT, MANUALLY_REMOVED). Group B: the latest version has no MATCH_PROFILE_EVIDENCE task and the job is
 * PREQUALIFIED. A job without a latest version fits neither. A job that fits neither (a complete description with a match
 * blocked on content, a job in a failure or support state, and so on) stays counted. If a fetch task is enqueued, or the description becomes complete, the job leaves the line.
 */
export const REMATCH_WAIT_NO_ROUTE_A = "rematch_wait_match_blocked_on_content_no_route";
export const REMATCH_WAIT_NO_ROUTE_B = "rematch_wait_prequalified_no_match_task_no_route";

const LATEST_MATCH_TASK_SQL = `(SELECT t.status || '|' || split_part(COALESCE(t.blocked_on, ''), ':', 1)
          FROM pipeline_tasks t
         WHERE t.workspace_id = c.workspace_id AND t.task_type = 'MATCH_PROFILE_EVIDENCE'
           AND t.payload->>'job_version_id' = a.job_version_id::text
         ORDER BY t.updated_at DESC, t.id DESC LIMIT 1)`; // newest by updated_at: a task is reopened or re-blocked in place, so its created_at is not the latest word

/** A job without a latest version has no match task to judge: it fits neither group and stays counted. */
const NO_ROUTE_TO_CONTENT_SQL = `a.job_version_id IS NOT NULL AND c.description_quality_status IS DISTINCT FROM 'COMPLETE' AND ${NO_FETCH_JOB_CONTENT_TASK_SQL}`;

/** Group A: no route to content, the latest match task of the latest version waits on JOB_CONTENT, and the job is not in a failure or support state. */
const REMATCH_WAIT_A_SQL = `(${NO_ROUTE_TO_CONTENT_SQL} AND ${LATEST_MATCH_TASK_SQL} = 'BLOCKED_DEPENDENCY|JOB_CONTENT'
    AND COALESCE(c.processing_state, c.processing_status) NOT IN ('PROCESSING_ERROR', 'NEEDS_MANUAL_REVIEW', 'RETRY_WAIT', 'MANUALLY_REMOVED'))`;
/** Group B: no route to content, the latest version has no match task, and the job is PREQUALIFIED. */
const REMATCH_WAIT_B_SQL = `(${NO_ROUTE_TO_CONTENT_SQL} AND ${LATEST_MATCH_TASK_SQL} IS NULL
    AND COALESCE(c.processing_state, c.processing_status) = 'PREQUALIFIED')`;

/** A job that has waited for a re-match longer than the limit, counted from when it began to wait. */
export async function jobsAwaitingRematchOverLimit(
  db: Queryable,
  workspaceId: string,
  limitDays: number = AWAITING_REMATCH_LIMIT_DAYS,
): Promise<ZeroCheckResult> {
  const { rows } = await db.query<{ id: string; group_a: boolean; group_b: boolean }>(
    `SELECT a.canonical_job_id::text AS id, ${REMATCH_WAIT_A_SQL} AS group_a, ${REMATCH_WAIT_B_SQL} AS group_b
       FROM v_job_awaiting_rematch a
       JOIN canonical_jobs c ON c.workspace_id = a.workspace_id AND c.id = a.canonical_job_id
      WHERE a.workspace_id = $1::uuid AND a.waiting_since < NOW() - make_interval(days => $2::int)
      ORDER BY a.canonical_job_id`,
    [workspaceId, limitDays],
  );
  const groupA = rows.filter((row) => row.group_a).map((row) => row.id);
  const groupB = rows.filter((row) => !row.group_a && row.group_b).map((row) => row.id);
  const counted = rows.filter((row) => !row.group_a && !row.group_b).map((row) => row.id);
  return {
    ...result("awaiting_rematch_over_limit", counted),
    reportedNotCounted: { [REMATCH_WAIT_NO_ROUTE_A]: groupA.length, [REMATCH_WAIT_NO_ROUTE_B]: groupB.length },
    reportedNotCountedSample: { [REMATCH_WAIT_NO_ROUTE_A]: groupA.slice(0, SAMPLE), [REMATCH_WAIT_NO_ROUTE_B]: groupB.slice(0, SAMPLE) },
  };
}

/** The one deliberate wait on a decided job: an AI enqueue holds for the owner's score cut-off approval. */
const AI_CUTOFF_WAIT_SQL = "task.task_type = 'ENQUEUE_EXPLANATION' AND starts_with(COALESCE(task.blocked_on, ''), 'AI_SCORE_CUTOFF:')";

/**
 * The named line `lane_routing_waiting_on_content`: reported, not counted. A ROUTE_LANE task blocked on JOB_CONTENT with
 * repair_action FETCH_OR_PROVIDE_FULL_POSTING, on a job that is neither MANUALLY_REMOVED nor HARD_REJECTED (the only two
 * states left out; the check itself has no other terminal-state filter), with no FETCH_JOB_CONTENT task of any status for
 * the job (matched by canonical_job_id, by the job version of any version of the job, or by an observation of the job).
 * Nothing can release such a task until the owner approves a fetch, and closing it would raise
 * stage_result_older_than_rule_version, so it is shown by count and ids instead of failing the check.
 */
const LANE_ROUTING_WAITING_ON_CONTENT_SQL = `
  task.task_type = 'ROUTE_LANE' AND task.status = 'BLOCKED_DEPENDENCY' AND task.blocked_on = 'JOB_CONTENT'
  AND task.repair_action = 'FETCH_OR_PROVIDE_FULL_POSTING'
  AND COALESCE(c.processing_state, c.processing_status) NOT IN ('MANUALLY_REMOVED', 'HARD_REJECTED')
  AND ${NO_FETCH_JOB_CONTENT_TASK_SQL}`;

/** How a blocked task belongs to a job: by its job version, its canonical job id or its observation. */
export type BlockedTaskOwnership = "VERSION" | "JOB" | "OBSERVATION";

/** One (task, job, path) row the check looks at. A task can belong to a job by more than one path, hence more than one row. */
export interface BlockedTaskOnDecidedJobRow {
  readonly taskId: string;
  readonly taskType: string;
  /** The part of blocked_on before the first colon, or UNKNOWN when it is empty. */
  readonly waitsOn: string;
  /** blocked_on is NULL or empty (the task names no wait). */
  readonly blockedOnEmpty: boolean;
  /** The one deliberate wait: an AI enqueue holding for the owner's score cut-off approval. */
  readonly cutoffWait: boolean;
  readonly canonicalJobId: string;
  readonly ownership: BlockedTaskOwnership;
  /** payload.job_version_id, or null when the payload has none. */
  readonly taskJobVersionId: string | null;
  /** payload.observation_id, or null when the payload has none. */
  readonly observationId: string | null;
  readonly latestJobVersionId: string;
  /** The job's decision needs a current match (decisionRequiresMatchSql). */
  readonly decisionNeedsMatch: boolean;
  /** The job's processing state (processing_state, else processing_status). */
  readonly processingState: string | null;
  /** The latest version has complete content: decidableJobVersionSql (description COMPLETE and source content evidence). */
  readonly contentComplete: boolean;
  /**
   * Lane routing that waits on content nothing in the pipeline can fetch (see LANE_ROUTING_WAITING_ON_CONTENT_SQL). A task
   * is on the named line only when every row of it (every job it belongs to) has this set.
   */
  readonly laneRoutingWaitingOnContent: boolean;
}

/**
 * The rows of blocked_task_on_decided_job before the AI cut-off wait is set aside. The check and the closure plan
 * (src/tasks/blockedTaskClosure.ts) both read them from here, so the plan cannot drift from what the check counts.
 */
export async function listBlockedTasksOnDecidedJobs(db: Queryable, workspaceId: string): Promise<BlockedTaskOnDecidedJobRow[]> {
  const { rows } = await db.query<{
    id: string; task_type: string; waits_on: string; blocked_on_empty: boolean; cutoff_wait: boolean; canonical_job_id: string;
    ownership: BlockedTaskOwnership; task_job_version_id: string | null; observation_id: string | null;
    latest_job_version_id: string; decision_needs_match: boolean; processing_state: string | null; content_complete: boolean;
    lane_routing_waiting_on_content: boolean;
  }>(
    `WITH blocked AS (
       SELECT id, workspace_id, task_type, status, blocked_on, repair_action, payload
         FROM pipeline_tasks WHERE workspace_id = $1::uuid AND status = 'BLOCKED_DEPENDENCY'
     ), owned AS (
       SELECT b.id, v.canonical_job_id, 'VERSION' AS ownership FROM blocked b
         JOIN job_versions v ON v.workspace_id = b.workspace_id AND v.id::text = b.payload->>'job_version_id'
       UNION
       SELECT b.id, j.id, 'JOB' FROM blocked b
         JOIN canonical_jobs j ON j.workspace_id = b.workspace_id AND j.id::text = b.payload->>'canonical_job_id'
       UNION
       SELECT b.id, v.canonical_job_id, 'OBSERVATION' FROM blocked b
         JOIN raw_job_observations o ON o.workspace_id = b.workspace_id AND o.id::text = b.payload->>'observation_id'
         JOIN job_versions v ON v.workspace_id = o.workspace_id AND v.id = o.job_version_id
     )
     SELECT DISTINCT task.id::text AS id, task.task_type,
            split_part(COALESCE(task.blocked_on, 'UNKNOWN'), ':', 1) AS waits_on,
            (COALESCE(task.blocked_on, '') = '') AS blocked_on_empty,
            (${AI_CUTOFF_WAIT_SQL}) AS cutoff_wait,
            c.id::text AS canonical_job_id, owned.ownership,
            task.payload->>'job_version_id' AS task_job_version_id,
            task.payload->>'observation_id' AS observation_id,
            c.latest_job_version_id::text AS latest_job_version_id,
            (${decisionRequiresMatchSql("c")}) AS decision_needs_match,
            COALESCE(c.processing_state, c.processing_status) AS processing_state,
            (${decidableJobVersionSql("c", "latest_version")}) AS content_complete,
            (${LANE_ROUTING_WAITING_ON_CONTENT_SQL}) AS lane_routing_waiting_on_content
       FROM owned
       JOIN blocked task ON task.id = owned.id
       JOIN canonical_jobs c ON c.workspace_id = task.workspace_id AND c.id = owned.canonical_job_id
       JOIN job_versions latest_version ON latest_version.workspace_id = c.workspace_id AND latest_version.id = c.latest_job_version_id
       JOIN deterministic_decisions d
         ON d.workspace_id = c.workspace_id AND d.id = c.latest_deterministic_decision_id
        AND d.job_version_id = c.latest_job_version_id
      WHERE c.archived_at IS NULL AND NOT c.is_test_fixture
        AND (
          NOT ${decisionRequiresMatchSql("c")}
          OR (d.match_run_id = c.latest_match_run_id AND ${currentMatchForVersionSql("c", "c.latest_job_version_id")})
        )
      ORDER BY 1, 6, 7`,
    [workspaceId],
  );
  return rows.map((row) => ({
    taskId: row.id,
    taskType: row.task_type,
    waitsOn: row.waits_on,
    blockedOnEmpty: row.blocked_on_empty,
    cutoffWait: row.cutoff_wait,
    canonicalJobId: row.canonical_job_id,
    ownership: row.ownership,
    taskJobVersionId: row.task_job_version_id,
    observationId: row.observation_id,
    latestJobVersionId: row.latest_job_version_id,
    decisionNeedsMatch: row.decision_needs_match,
    processingState: row.processing_state,
    contentComplete: row.content_complete,
    laneRoutingWaitingOnContent: row.lane_routing_waiting_on_content,
  }));
}

/**
 * A task of any type still blocked on a job that already has a current decision. Current means the latest decision is for
 * the latest job version and, where the job needs a match, was made from its current latest match. A task belongs to a
 * job by its job, job version or observation. The AI score cut-off wait is reported by name and count, not counted.
 */
export async function blockedTasksOnDecidedJobs(db: Queryable, workspaceId: string): Promise<ZeroCheckResult> {
  const rows = await listBlockedTasksOnDecidedJobs(db, workspaceId);
  const rowsOfTask = new Map<string, BlockedTaskOnDecidedJobRow[]>();
  for (const row of rows) rowsOfTask.set(row.taskId, [...(rowsOfTask.get(row.taskId) ?? []), row]);
  const cutoff: string[] = [];
  const laneWaiting: string[] = [];
  const counted: BlockedTaskOnDecidedJobRow[] = [];
  for (const taskRows of rowsOfTask.values()) {
    const first = taskRows[0]!;
    if (first.cutoffWait) cutoff.push(first.taskId);
    else if (taskRows.every((row) => row.laneRoutingWaitingOnContent)) laneWaiting.push(first.taskId);
    else counted.push(first);
  }
  const detail: Record<string, number> = {};
  for (const row of counted) {
    const key = `${row.taskType}:${row.waitsOn}`;
    detail[key] = (detail[key] ?? 0) + 1;
  }
  return {
    ...result("blocked_task_on_decided_job", counted.map((row) => row.taskId), detail),
    reportedNotCounted: { ai_score_cutoff_wait: cutoff.length, lane_routing_waiting_on_content: laneWaiting.length },
    reportedNotCountedSample: { lane_routing_waiting_on_content: laneWaiting.slice(0, SAMPLE) },
  };
}

/**
 * `phase` "pre" is for a run BEFORE a drain: it leaves out the stale-stage check, which is non-zero by design
 * right after a rule-version change until the reopen seeds have drained. The default, "post", is strict
 * and runs every check.
 */
export async function runZeroChecks(
  db: Queryable,
  workspaceId: string,
  options: { phase?: "pre" | "post" } = {},
): Promise<ZeroCheckResult[]> {
  // Post phase only, like the stale-stage check: a job-local policy disagreement that processing cannot fix must stay visible and
  // failing, but must not stop the drain that runs after the pre-drain reconcile.
  const postOnly = options.phase === "pre" ? [] : [
    await terminalOutcomeConflicts(db, workspaceId),
    await staleStageResults(db, workspaceId),
    await leadsInListsOrQueue(db, workspaceId),
    await returnedLeadsNotQueued(db, workspaceId),
    await jobsAwaitingRematchOverLimit(db, workspaceId),
    // Post phase: the drain's own pass reopens the rows a run before it would report.
    await blockedTasksOnDecidedJobs(db, workspaceId),
    await closingDateJobsInListOrQueue(db, workspaceId),
  ];
  return [
    await rejectedJobsWithRecommendation(db, workspaceId),
    await listedJobsNotCurrentlyOpen(db, workspaceId),
    await completedTasksWithoutResult(db, workspaceId),
    await routableVerificationJobsStranded(db, workspaceId),
    await protectedJobsAutoArchived(db, workspaceId),
    await jobsPastGateWithParkedOrRejectedResult(db, workspaceId),
    ...postOnly,
  ];
}

/** The line scripts/check_integrity.ts prints for one check: OK only for a check that ran and found nothing. */
export function describeZeroCheck(check: ZeroCheckResult): { status: "OK" | "FAILED" | "NOT_EVALUATED"; line: string } {
  const left = reportedNotCountedLine(check);
  const note = left ? ` ${left}` : "";
  if (check.total > 0) {
    return { status: "FAILED", line: `Found ${check.total} for ${check.name}; first ids: ${check.sample.join(", ")}${note}` };
  }
  if (check.notEvaluated) {
    return { status: "NOT_EVALUATED", line: `NOT EVALUATED: ${check.name} (${check.notEvaluated}).${note}` };
  }
  return { status: "OK", line: `OK: ${check.name} is zero.${note}` };
}

/** What a check left out on purpose and found, or an empty string. */
export function reportedNotCountedLine(check: Pick<ZeroCheckResult, "name" | "reportedNotCounted" | "reportedNotCountedSample">): string {
  const found = Object.entries(check.reportedNotCounted ?? {}).filter(([, count]) => count > 0);
  if (found.length === 0) return "";
  const text = found.map(([key, count]) => {
    const ids = (check.reportedNotCountedSample?.[key] ?? []).map((id) => id.slice(0, 8));
    return `${key}=${count}${ids.length ? ` (first ids: ${ids.join(", ")})` : ""}`;
  }).join(", ");
  return `Reported, not counted by ${check.name}: ${text}.`;
}

export function zeroChecksExitCode(results: readonly Pick<ZeroCheckResult, "total">[]): 0 | 1 {
  return results.some((check) => check.total > 0) ? 1 : 0;
}

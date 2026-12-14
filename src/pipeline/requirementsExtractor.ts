import pg from 'pg';
import dotenv from 'dotenv';
import crypto from 'crypto';
import { pgPoolConfig } from '../db/pgSsl.js';
import { shouldRequestAiFallback } from '../requirements/requirementKinds.js';
import {
  DETERMINISTIC_EXTRACTOR_VERSION,
  extractDeterministicRequirements,
} from '../requirements/deterministicExtractors.js';
import { validateQuotedRequirements } from '../requirements/quotedRequirementExtractor.js';
import { JobRequirementSchema, REQUIREMENTS_SCHEMA_VERSION } from '../requirements/contracts.js';
import { resolveWorkspaceContext, type WorkspaceContext } from '../workspace/context.js';
import { sourceContentEvidencePredicate } from './descriptionQuality.js';
import { publicErrorSummary } from '../security/publicErrorSummary.js';
import { isRateLimitedFailure } from '../services/modelCallResilience.js';

dotenv.config();
dotenv.config({ path: '.env.local' });

const defaultPool = new pg.Pool(pgPoolConfig(process.env.DATABASE_URL));

interface RequirementStageJob {
  workspace_id: string;
  canonical_job_id: string;
  job_version_id: string;
  content_hash: string;
  description_text: string;
}

export interface QuotedExtractorInvocation {
  canonicalJobId: string;
  jobVersionId: string;
  descriptionText: string;
  clientOrPool?: pg.Pool | pg.PoolClient;
  workspaceContext?: WorkspaceContext;
  workspaceId?: string;
  /** A user is waiting (manual flow): interactive deadline, no Flex PayGo. */
  interactive?: boolean;
}

export interface QuotedExtractorResult {
  payload: unknown;
  provider: string;
  model: string;
  extractorVersion?: string;
  attempts?: number;
  fallbackUsed?: boolean;
  errors?: Array<{ provider: string; model: string; error: string }>;
}

export interface RequirementExtractionStageOptions {
  quotedExtractor?: (input: QuotedExtractorInvocation) => Promise<QuotedExtractorResult | null>;
  context?: WorkspaceContext;
  failFastOnQuotedProviderFailure?: boolean;
  quotedProviderFailureLimit?: number;
  jobVersionIds?: string[];
  limit?: number;
  quotedMode?: 'env' | 'deterministic_only' | 'with_quoted';
  /** Explicitly rebuild the active requirement set for a targeted reassessment. */
  reprocess?: boolean;
  /** Durable task replay owns retry timing; do not let an old stage lease hide the target. */
  ignoreRetryWindow?: boolean;
  /** A user is waiting for this extraction (manual application flow). */
  interactive?: boolean;
}

export interface RequirementExtractionSummary {
  discovered: number;
  processed: number;
  deterministicInserted: number;
  quotedInserted: number;
  quotedFailed: number;
  errors: number;
  metrics: {
    quotedAttempted: number;
    quotedSucceeded: number;
    quotedValidationFailures: number;
    quotedProviderFailures: number;
    /** Quoted provider failures caused only by rate limiting (429); the task reschedules them. */
    quotedRateLimited?: number;
    retryWaitTransitions: number;
    quotedPassRate: number;
    byProviderModel: Record<
      string,
      {
        attempts: number;
        successes: number;
        validationFailures: number;
        providerFailures: number;
        retries: number;
      }
    >;
  };
  details: Array<{
    canonicalJobId: string;
    jobVersionId: string;
    deterministicInserted: number;
    quotedInserted: number;
    warning?: string;
    error?: string;
  }>;
}

const DETERMINISTIC_VERSION = DETERMINISTIC_EXTRACTOR_VERSION;
const QUOTED_VERSION = 'quoted_v1';
const NORMALIZER_HASH = crypto
  .createHash('sha256')
  .update('requirements_normalizer_v1')
  .digest('hex');
const QUOTED_PROMPT_HASH = crypto
  .createHash('sha256')
  .update(`quoted_prompt_v1|schema_version:${REQUIREMENTS_SCHEMA_VERSION}`)
  .digest('hex');

function shouldRunQuotedExtractor(): boolean {
  return process.env.REQUIREMENTS_ENABLE_QUOTED === 'true';
}

async function runDefaultQuotedRequirementProvider(
  input: QuotedExtractorInvocation
): Promise<QuotedExtractorResult> {
  const { runQuotedRequirementProvider } = await import('../requirements/quotedProvider.js');
  return runQuotedRequirementProvider(input);
}

function providerModelKey(provider: string, model: string): string {
  return `${provider || 'unknown'}:${model || 'unknown'}`;
}

function ensureMetricBucket(
  summary: RequirementExtractionSummary,
  provider: string,
  model: string
): {
  attempts: number;
  successes: number;
  validationFailures: number;
  providerFailures: number;
  retries: number;
} {
  const key = providerModelKey(provider, model);
  if (!summary.metrics.byProviderModel[key]) {
    summary.metrics.byProviderModel[key] = {
      attempts: 0,
      successes: 0,
      validationFailures: 0,
      providerFailures: 0,
      retries: 0,
    };
  }
  return summary.metrics.byProviderModel[key];
}

function parseProviderFailuresFromError(errorMessage: string): Array<{ provider: string; model: string }> {
  const marker = 'All model providers failed:';
  const idx = errorMessage.indexOf(marker);
  if (idx < 0) {
    return [];
  }

  const jsonPart = errorMessage.slice(idx + marker.length).trim();
  try {
    const parsed = JSON.parse(jsonPart) as Array<{ provider?: string; model?: string }>;
    return parsed.map((item) => ({
      provider: item.provider || 'unknown',
      model: item.model || 'unknown',
    }));
  } catch {
    return [];
  }
}

async function upsertPipelineState(
  client: { query: pg.PoolClient['query'] },
  job: RequirementStageJob,
  stageStatus: 'IN_PROGRESS' | 'COMPLETED' | 'RETRY_WAIT',
  lastError: string | null = null
): Promise<void> {
  await client.query(
    `INSERT INTO job_version_pipeline_state (
       workspace_id,
       canonical_job_id,
       job_version_id,
       current_stage,
       stage_status,
       attempt_count,
       last_error,
       next_retry_at,
       updated_at
     )
     VALUES (
       $1,
       $2,
       $3,
       'REQUIREMENTS_EXTRACTED',
       $4,
       CASE WHEN $4 = 'RETRY_WAIT' THEN 1 ELSE 0 END,
       $5,
       CASE WHEN $4 = 'RETRY_WAIT' THEN NOW() + INTERVAL '5 minutes' ELSE NULL END,
       NOW()
     )
     ON CONFLICT (job_version_id)
     DO UPDATE SET
       current_stage = EXCLUDED.current_stage,
       stage_status = EXCLUDED.stage_status,
       attempt_count = CASE
         WHEN EXCLUDED.stage_status = 'RETRY_WAIT' THEN job_version_pipeline_state.attempt_count + 1
         ELSE job_version_pipeline_state.attempt_count
       END,
       last_error = EXCLUDED.last_error,
       next_retry_at = EXCLUDED.next_retry_at,
       updated_at = NOW()`,
    [job.workspace_id, job.canonical_job_id, job.job_version_id, stageStatus, lastError]
  );
}

function parsePositiveInt(value: unknown, fallback: number, max: number): number {
  const parsed = Number.parseInt(String(value || ''), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(max, parsed));
}

function truncateLogValue(value: string, maxLength = 500): string {
  if (value.length <= maxLength) return value;
  return `${value.slice(0, maxLength - 3)}...`;
}

async function insertStageEvent(
  client: { query: pg.PoolClient['query'] },
  job: RequirementStageJob,
  transitionTo: 'IN_PROGRESS' | 'COMPLETED' | 'RETRY_WAIT',
  eventType: 'STAGE_ENTERED' | 'STAGE_COMPLETED' | 'STAGE_FAILED' | 'RETRY_SCHEDULED',
  errorMessage: string | null,
  payload: Record<string, unknown> | null = null
): Promise<void> {
  await client.query(
    `INSERT INTO pipeline_stage_events (
       workspace_id,
       canonical_job_id,
       job_version_id,
       stage,
       transition_from,
       transition_to,
       event_type,
       error_message,
       payload
     )
     VALUES ($1, $2, $3, 'REQUIREMENTS_EXTRACTED', NULL, $4, $5, $6, $7)`,
    [job.workspace_id, job.canonical_job_id, job.job_version_id, transitionTo, eventType, errorMessage, payload]
  );
}

async function persistRequirements(
  client: { query: pg.PoolClient['query'] },
  workspaceId: string,
  requirementSetId: string,
  requirements: Array<ReturnType<typeof JobRequirementSchema.parse>>
): Promise<number> {
  let inserted = 0;
  for (const req of requirements) {
    const res = await client.query(
      `INSERT INTO job_requirements (
         workspace_id,
         canonical_job_id,
         job_version_id,
         requirement_set_id,
         requirement_key,
         requirement_type,
         importance,
         requirement_text,
         quote_text,
         quote_start_offset,
         quote_end_offset,
         structured_value,
         extractor_type,
         extractor_version,
         confidence,
         status
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, 'VALIDATED')
       ON CONFLICT (requirement_set_id, requirement_key)
       DO NOTHING`,
      [
        workspaceId,
        req.canonical_job_id,
        req.job_version_id,
        requirementSetId,
        req.requirement_key,
        req.requirement_type,
        req.importance,
        req.requirement_text,
        req.quote_text ?? null,
        req.quote_start_offset ?? null,
        req.quote_end_offset ?? null,
        req.structured_value ?? null,
        req.extractor_type,
        req.extractor_version,
        req.confidence,
      ]
    );
    inserted += res.rowCount ?? 0;
  }

  return inserted;
}

function nextRequirementKey(index: number): string {
  return `R-${String(index).padStart(3, '0')}`;
}

export async function runRequirementsExtraction(
  clientOrPool?: pg.Pool | pg.PoolClient,
  options: RequirementExtractionStageOptions = {}
): Promise<RequirementExtractionSummary> {
  const pool = clientOrPool || defaultPool;
  const isPool = (value: pg.Pool | pg.PoolClient): value is pg.Pool =>
    typeof (value as pg.Pool).connect === 'function' && !('release' in value);

  const ownsClient = isPool(pool);
  console.log('[requirementsExtractor] acquiring database client');
  const client = ownsClient ? await pool.connect() : pool;
  console.log('[requirementsExtractor] database client acquired');

  const dbStatementTimeoutMs = parsePositiveInt(
    process.env.REQUIREMENTS_DB_STATEMENT_TIMEOUT_MS,
    60000,
    300000
  );
  await client.query(`SELECT set_config('statement_timeout', $1, false)`, [`${dbStatementTimeoutMs}ms`]);
  console.log(`[requirementsExtractor] statement_timeout=${dbStatementTimeoutMs}ms`);

  console.log('[requirementsExtractor] resolving workspace context');
  const ctx = options.context ?? (await resolveWorkspaceContext(client as any));
  console.log(`[requirementsExtractor] workspace_id=${ctx.workspaceId}; loading target job versions`);

  // NOTE: requirements extraction is a *job-version* stage, but canonical job processing_state
  // can advance (e.g. RAW_STAGED -> PREQUALIFIED -> LANE_ROUTED) even when this stage fails.
  // If we only target early states, retries become impossible and jobs that advanced before
  // this stage completed can get stuck forever without a durable requirement-stage audit.
  // Those late-state records are repaired before profile matching is allowed to run.
  const params: unknown[] = [ctx.workspaceId];
  const jobVersionIds = options.jobVersionIds?.filter(Boolean) ?? [];
  const jobVersionFilter = jobVersionIds.length > 0
    ? `AND jv.id = ANY($${params.push(jobVersionIds)}::uuid[])`
    : "";
  const mode = options.quotedMode ?? 'env';
  const quotedEnabledForSelection = mode === 'with_quoted'
    ? true
    : mode === 'deterministic_only'
      ? false
      : Boolean(options.quotedExtractor) || shouldRunQuotedExtractor();
  // A requirement stage is complete only when its audit run is COMPLETED for
  // the active requirement set. A zero-row deterministic run is valid: it
  // means the extractor found no deterministic patterns, not that the stage
  // failed. Row presence alone cannot prove that the stage committed.
  const deterministicCompleteClause = `AND (
        ps.stage_status IS DISTINCT FROM 'COMPLETED'
        OR NOT EXISTS (
          SELECT 1
          FROM requirement_extraction_runs deterministic_rer
          WHERE deterministic_rer.workspace_id = c.workspace_id
            AND deterministic_rer.job_version_id = jv.id
            AND deterministic_rer.run_type = 'DETERMINISTIC'
            AND deterministic_rer.status = 'COMPLETED'
            AND jv.active_requirement_set_id IS NOT NULL
            AND deterministic_rer.requirement_set_id = jv.active_requirement_set_id
        )
        OR NOT EXISTS (
          SELECT 1
          FROM requirement_sets active_rs
          JOIN requirement_set_identities active_rsi
            ON active_rsi.id = active_rs.requirement_identity_id
           AND active_rsi.workspace_id = active_rs.workspace_id
          WHERE active_rs.workspace_id = c.workspace_id
            AND active_rs.id = jv.active_requirement_set_id
            AND active_rsi.deterministic_extractor_version = '${DETERMINISTIC_VERSION}'
        )
      )`;
  const completedRequirementClause = options.reprocess
    ? ''
    : quotedEnabledForSelection
    ? `AND (
        ps.stage_status IS DISTINCT FROM 'COMPLETED'
        OR NOT EXISTS (
          SELECT 1
          FROM requirement_extraction_runs quoted_rer
          WHERE quoted_rer.workspace_id = c.workspace_id
            AND quoted_rer.job_version_id = jv.id
            AND quoted_rer.run_type = 'LLM_QUOTED'
            AND quoted_rer.status = 'COMPLETED'
            AND jv.active_requirement_set_id IS NOT NULL
            AND quoted_rer.requirement_set_id = jv.active_requirement_set_id
        )
        OR NOT EXISTS (
          SELECT 1
          FROM requirement_sets active_rs
          JOIN requirement_set_identities active_rsi
            ON active_rsi.id = active_rs.requirement_identity_id
           AND active_rsi.workspace_id = active_rs.workspace_id
          WHERE active_rs.workspace_id = c.workspace_id
            AND active_rs.id = jv.active_requirement_set_id
            AND active_rsi.deterministic_extractor_version = '${DETERMINISTIC_VERSION}'
        )
      )`
    : deterministicCompleteClause;
  const limit = Number.isInteger(options.limit) && Number(options.limit) > 0
    ? Number(options.limit)
    : 200;
  const limitPlaceholder = params.push(limit);
  const queryTargetJobs = `
    SELECT
      c.workspace_id,
      c.id AS canonical_job_id,
      jv.id AS job_version_id,
      jv.content_hash,
      jv.description_text
    FROM canonical_jobs c
    JOIN job_versions jv
      ON jv.id = COALESCE(
        c.latest_job_version_id,
        (
          SELECT jv2.id
          FROM job_versions jv2
          WHERE jv2.workspace_id = c.workspace_id
            AND jv2.canonical_job_id = c.id
          ORDER BY jv2.observed_at DESC
          LIMIT 1
        )
      )
     AND jv.workspace_id = c.workspace_id
    LEFT JOIN job_version_pipeline_state ps
      ON ps.workspace_id = c.workspace_id
     AND ps.job_version_id = jv.id
     AND ps.current_stage = 'REQUIREMENTS_EXTRACTED'
    WHERE c.workspace_id = $1
      AND c.archived_at IS NULL
      AND COALESCE(c.processing_state, c.processing_status) <> 'MANUALLY_REMOVED'
      AND (
        COALESCE(c.processing_state, c.processing_status) IN ('RAW_STAGED', 'PREQUALIFIED')
        OR (
          COALESCE(c.processing_state, c.processing_status) IN (
            'NEEDS_VERIFICATION', 'LANE_ROUTED', 'ROUTING_DEFERRED', 'MATCHED', 'QUEUED_FOR_AI', 'EVALUATING', 'AI_EVALUATED', 'EVALUATED'
          )
        )
        -- A job the matcher parked UNMATCHED can be re-matched later and the re-match reads its requirement set, so the set must
        -- be current. A POLICY_NO_MATCH job belongs to the lane router and never matches.
        OR (
          COALESCE(c.processing_state, c.processing_status) = 'UNMATCHED'
          AND c.routing_disposition IS DISTINCT FROM 'POLICY_NO_MATCH'
        )
      )
      ${jobVersionFilter}
      ${completedRequirementClause}
      AND c.description_quality_status = 'COMPLETE'
      AND ${sourceContentEvidencePredicate("c.workspace_id", "jv.id")}
      AND (
        ps.stage_status IS NULL
        OR ps.stage_status <> 'RETRY_WAIT'
        OR ps.next_retry_at IS NULL
        OR ps.next_retry_at <= NOW()
      )
    ORDER BY jv.observed_at ASC
    LIMIT $${limitPlaceholder}
  `;

  const retryWindowClause = options.ignoreRetryWindow
    ? ""
    : `AND (\n        ps.stage_status IS NULL\n        OR ps.stage_status <> 'RETRY_WAIT'\n        OR ps.next_retry_at IS NULL\n        OR ps.next_retry_at <= NOW()\n      )`;
  const targetQuery = queryTargetJobs.replace(
    `      AND (\n        ps.stage_status IS NULL\n        OR ps.stage_status <> 'RETRY_WAIT'\n        OR ps.next_retry_at IS NULL\n        OR ps.next_retry_at <= NOW()\n      )`,
    retryWindowClause
  );
  const { rows } = await client.query(targetQuery, params);
  const jobs = rows as RequirementStageJob[];
  console.log(`[requirementsExtractor] loaded target job versions count=${jobs.length}`);

  const summary: RequirementExtractionSummary = {
    discovered: jobs.length,
    processed: 0,
    deterministicInserted: 0,
    quotedInserted: 0,
    quotedFailed: 0,
    errors: 0,
    metrics: {
      quotedAttempted: 0,
      quotedSucceeded: 0,
      quotedValidationFailures: 0,
      quotedProviderFailures: 0,
      quotedRateLimited: 0,
      retryWaitTransitions: 0,
      quotedPassRate: 0,
      byProviderModel: {},
    },
    details: [],
  };
  const quotedExtractor = mode === 'deterministic_only'
    ? undefined
    : options.quotedExtractor
      ? options.quotedExtractor
      : (mode === 'with_quoted' || shouldRunQuotedExtractor())
      ? runDefaultQuotedRequirementProvider
      : undefined;
  // Quoted extraction is an enrichment stage. A valid deterministic run is
  // sufficient for the requirements stage to complete; provider/validation
  // failures are persisted as warnings and must never roll back deterministic
  // requirements or turn into a manual career decision.
  const requestedFailFastOnQuotedProviderFailure =
    options.failFastOnQuotedProviderFailure ?? Boolean(quotedExtractor);
  const quotedProviderFailureLimit =
    options.quotedProviderFailureLimit ??
    parsePositiveInt(process.env.REQUIREMENTS_PROVIDER_FAILURE_LIMIT, 1, 10);
  let quotedProviderFailures = 0;

  const quotedExtractorIdentityVersion = quotedExtractor
    ? `quoted_provider_${REQUIREMENTS_SCHEMA_VERSION}`
    : 'none';

  console.log(
    `[requirementsExtractor] discovered=${jobs.length} quoted_enabled=${Boolean(quotedExtractor)} quoted_failure_policy=NON_BLOCKING requested_fail_fast=${requestedFailFastOnQuotedProviderFailure} provider_failure_limit=${quotedProviderFailureLimit}`
  );

  try {
    for (let jobIndex = 0; jobIndex < jobs.length; jobIndex += 1) {
      const job = jobs[jobIndex] as RequirementStageJob;
      const progress = `[requirementsExtractor] ${jobIndex + 1}/${jobs.length} canonical_job_id=${job.canonical_job_id} job_version_id=${job.job_version_id}`;
      const jobStartedAt = Date.now();
      console.log(`${progress} starting`);

      await client.query('BEGIN');
      try {
        await upsertPipelineState(client, job, 'IN_PROGRESS');
        await insertStageEvent(client, job, 'IN_PROGRESS', 'STAGE_ENTERED', null, {
          run_type: 'DETERMINISTIC',
        });

        const quotedEnabled = Boolean(quotedExtractor);
        const identityHash = crypto
          .createHash('sha256')
          .update(
            [
              job.content_hash || '',
              DETERMINISTIC_VERSION,
              quotedExtractorIdentityVersion,
              QUOTED_PROMPT_HASH,
              NORMALIZER_HASH,
              quotedEnabled ? '1' : '0',
            ].join('|')
          )
          .digest('hex');

        const identityRes = await client.query<{ id: string }>(
          `INSERT INTO requirement_set_identities (
             workspace_id,
             canonical_job_id,
             identity_hash,
             job_content_hash,
             deterministic_extractor_version,
             quoted_extractor_version,
             quoted_prompt_hash,
             normalizer_hash,
             quoted_enabled
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (workspace_id, canonical_job_id, identity_hash)
           DO UPDATE SET identity_hash = EXCLUDED.identity_hash
           RETURNING id`,
          [
            ctx.workspaceId,
            job.canonical_job_id,
            identityHash,
            job.content_hash || '',
            DETERMINISTIC_VERSION,
            quotedExtractorIdentityVersion,
            QUOTED_PROMPT_HASH,
            NORMALIZER_HASH,
            quotedEnabled,
          ]
        );
        const requirementIdentityId = identityRes.rows[0].id;

        // If there's already an active set with the same identity, do nothing.
        const activeSetRes = await client.query<{ active_requirement_set_id: string | null }>(
          `SELECT active_requirement_set_id
           FROM job_versions
           WHERE workspace_id = $1 AND id = $2
           LIMIT 1`,
          [ctx.workspaceId, job.job_version_id]
        );
        const activeSetId = activeSetRes.rows[0]?.active_requirement_set_id ?? null;
        if (activeSetId) {
          const activeOk = await client.query(
            `SELECT 1
             FROM requirement_sets rs
             WHERE rs.workspace_id = $1
               AND rs.id = $2
               AND rs.requirement_identity_id = $3
             LIMIT 1`,
            [ctx.workspaceId, activeSetId, requirementIdentityId]
          );
          let activeSetIsComplete = false;
          if (activeOk.rows.length > 0) {
            const activeDeterministicRun = await client.query(
              `SELECT 1
               FROM requirement_extraction_runs rer
               WHERE rer.workspace_id = $1
                 AND rer.requirement_set_id = $2
                 AND rer.job_version_id = $3
                 AND rer.run_type = 'DETERMINISTIC'
                 AND rer.status = 'COMPLETED'
               LIMIT 1`,
              [ctx.workspaceId, activeSetId, job.job_version_id]
            );
            activeSetIsComplete = activeDeterministicRun.rows.length > 0;

            if (activeSetIsComplete && quotedExtractor) {
              const activeQuotedRun = await client.query(
                `SELECT 1
                 FROM requirement_extraction_runs rer
                 WHERE rer.workspace_id = $1
                   AND rer.requirement_set_id = $2
                   AND rer.job_version_id = $3
                   AND rer.run_type = 'LLM_QUOTED'
                   AND rer.status = 'COMPLETED'
                 LIMIT 1`,
                [ctx.workspaceId, activeSetId, job.job_version_id]
              );
              activeSetIsComplete = activeQuotedRun.rows.length > 0;
            }

            if (!activeSetIsComplete) {
              console.warn(
                `${progress} active requirement set ${activeSetId} has no completed requirement extraction run for the requested mode; rebuilding`
              );
            }
          }

          if (activeSetIsComplete && !options.reprocess) {
            await upsertPipelineState(client, job, 'COMPLETED', null);
            await insertStageEvent(client, job, 'COMPLETED', 'STAGE_COMPLETED', null, {
              cached: true,
              requirement_set_id: activeSetId,
            });
            await client.query('COMMIT');
            console.log(
              `${progress} completed cached=true requirement_set_id=${activeSetId} elapsed_ms=${Date.now() - jobStartedAt}`
            );
            summary.processed += 1;
            summary.details.push({
              canonicalJobId: job.canonical_job_id,
              jobVersionId: job.job_version_id,
              deterministicInserted: 0,
              quotedInserted: 0,
              warning: 'requirements already active for this job_version (no-op)',
            });
            continue;
          }
        }

        const templateSetRes = await client.query<{ id: string }>(
          `SELECT rs.id
           FROM requirement_sets rs
           WHERE rs.workspace_id = $1
             AND rs.canonical_job_id = $2
             AND rs.requirement_identity_id = $3
             AND rs.job_version_id <> $4
           ORDER BY rs.created_at DESC
           LIMIT 1`,
          [ctx.workspaceId, job.canonical_job_id, requirementIdentityId, job.job_version_id]
        );
        const templateSetId = templateSetRes.rows[0]?.id ?? null;

        const nextRevisionRes = await client.query<{ next_revision: number }>(
          `SELECT (COALESCE(MAX(revision_number), 0) + 1)::int AS next_revision
           FROM requirement_sets
           WHERE workspace_id = $1 AND job_version_id = $2`,
          [ctx.workspaceId, job.job_version_id]
        );
        const revisionNumber = nextRevisionRes.rows[0]?.next_revision ?? 1;

        const setRes = await client.query<{ id: string }>(
          `INSERT INTO requirement_sets (
             workspace_id,
             requirement_identity_id,
             canonical_job_id,
             job_version_id,
             revision_number,
             source_type,
             base_requirement_set_id,
             created_by_user_id
           )
           VALUES ($1, $2, $3, $4, $5, 'EXTRACTED', NULL, NULL)
           RETURNING id`,
          [
            ctx.workspaceId,
            requirementIdentityId,
            job.canonical_job_id,
            job.job_version_id,
            revisionNumber,
          ]
        );
        const requirementSetId = setRes.rows[0].id;

        await client.query(
          `UPDATE job_versions
           SET active_requirement_set_id = $3
           WHERE workspace_id = $1 AND id = $2`,
          [ctx.workspaceId, job.job_version_id, requirementSetId]
        );

        const detRunStart = await client.query<{ id: string }>(
          `INSERT INTO requirement_extraction_runs (
             workspace_id,
             canonical_job_id,
             job_version_id,
             requirement_set_id,
             run_type,
             provider,
             model,
             status,
             started_at
           )
           VALUES ($1, $2, $3, $4, 'DETERMINISTIC', NULL, NULL, 'STARTED', NOW())
           RETURNING id`,
          [ctx.workspaceId, job.canonical_job_id, job.job_version_id, requirementSetId]
        );

        let detInserted = 0;
        let quotedInserted = 0;
        let warning: string | undefined;
        let extractionAudit: Record<string, unknown> = {};

        if (templateSetId && templateSetId !== requirementSetId) {
          const countsRes = await client.query<{ extractor_type: string; n: number }>(
            `SELECT extractor_type, COUNT(*)::int AS n
             FROM job_requirements
             WHERE workspace_id = $1
               AND requirement_set_id = $2
               AND status = 'VALIDATED'
             GROUP BY extractor_type`,
            [ctx.workspaceId, templateSetId]
          );
          const counts = new Map<string, number>();
          for (const row of countsRes.rows) {
            counts.set(row.extractor_type, row.n);
          }

          await client.query(
            `INSERT INTO job_requirements (
               workspace_id,
               canonical_job_id,
               job_version_id,
               requirement_set_id,
               requirement_key,
               requirement_type,
               importance,
               requirement_text,
               quote_text,
               quote_start_offset,
               quote_end_offset,
               structured_value,
               extractor_type,
               extractor_version,
               confidence,
               status
             )
             SELECT
               $1,
               $2,
               $3,
               $4,
               jr.requirement_key,
               jr.requirement_type,
               jr.importance,
               jr.requirement_text,
               jr.quote_text,
               jr.quote_start_offset,
               jr.quote_end_offset,
               jr.structured_value,
               jr.extractor_type,
               jr.extractor_version,
               jr.confidence,
               jr.status
             FROM job_requirements jr
             WHERE jr.workspace_id = $1
               AND jr.requirement_set_id = $5
             ON CONFLICT (requirement_set_id, requirement_key) DO NOTHING`,
            [
              ctx.workspaceId,
              job.canonical_job_id,
              job.job_version_id,
              requirementSetId,
              templateSetId,
            ]
          );

          detInserted = counts.get('DETERMINISTIC') || 0;
          quotedInserted = counts.get('LLM_QUOTED') || 0;
          warning = `cached_from_requirement_set:${templateSetId}`;
          console.log(
            `${progress} copied cached requirements deterministic_inserted=${detInserted} quoted_inserted=${quotedInserted} source_requirement_set_id=${templateSetId}`
          );

          if (quotedExtractor && quotedInserted > 0) {
            const quotedRunStart = await client.query<{ id: string }>(
              `INSERT INTO requirement_extraction_runs (
                 workspace_id,
                 canonical_job_id,
                 job_version_id,
                 requirement_set_id,
                 run_type,
                 provider,
                 model,
                 status,
                 started_at
               )
               VALUES ($1, $2, $3, $4, 'LLM_QUOTED', 'CACHE', 'CACHE', 'COMPLETED', NOW())
               RETURNING id`,
              [ctx.workspaceId, job.canonical_job_id, job.job_version_id, requirementSetId]
            );

            await client.query(
              `UPDATE requirement_extraction_runs
               SET requirements_extracted = $2,
                   response_payload = $3,
                   completed_at = NOW()
               WHERE id = $1`,
              [
                quotedRunStart.rows[0].id,
                quotedInserted,
                { cached_from_requirement_set_id: templateSetId },
              ]
            );
          }
        } else {
          const deterministic = extractDeterministicRequirements({
            canonical_job_id: job.canonical_job_id,
            job_version_id: job.job_version_id,
            description_text: job.description_text,
          });

          const deterministicRequirements = deterministic.requirements.map((req) =>
            JobRequirementSchema.parse({
              ...req,
              extractor_type: 'DETERMINISTIC',
              extractor_version: DETERMINISTIC_VERSION,
            })
          );

          detInserted = await persistRequirements(
            client,
            ctx.workspaceId,
            requirementSetId,
            deterministicRequirements
          );
          extractionAudit = {
            needs_description: deterministic.needsDescription,
            confirmed_requirement_count: deterministic.confirmedRequirementCount,
            has_requirements_section: deterministic.hasRequirementsSection,
            posting_item_count: deterministic.postingItemCount,
          };
          console.log(`${progress} deterministic_inserted=${detInserted}`);

          // The rules go first. The AI is asked only when they found too few items in the posting.
          // A skipped AI step still leaves a completed audit row so the stage is not re-queued.
          const aiFallbackWanted = shouldRequestAiFallback({ postingItemCount: deterministic.postingItemCount });
          if (quotedExtractor && !aiFallbackWanted) {
            await client.query(
              `INSERT INTO requirement_extraction_runs (
                 workspace_id, canonical_job_id, job_version_id, requirement_set_id,
                 run_type, provider, model, status, requirements_extracted,
                 response_payload, started_at, completed_at
               )
               VALUES ($1, $2, $3, $4, 'LLM_QUOTED', 'RULES', 'AI_NOT_NEEDED', 'COMPLETED', 0, $5, NOW(), NOW())`,
              [
                ctx.workspaceId,
                job.canonical_job_id,
                job.job_version_id,
                requirementSetId,
                { skipped: 'rules_found_enough_items', posting_item_count: deterministic.postingItemCount },
              ]
            );
          }
          if (quotedExtractor && aiFallbackWanted) {
            summary.metrics.quotedAttempted += 1;
            const quotedRunStart = await client.query<{ id: string }>(
              `INSERT INTO requirement_extraction_runs (
                 workspace_id,
                 canonical_job_id,
                 job_version_id,
                 requirement_set_id,
                 run_type,
                 provider,
                 model,
                 status,
                 started_at
               )
               VALUES ($1, $2, $3, $4, 'LLM_QUOTED', NULL, NULL, 'STARTED', NOW())
               RETURNING id`,
              [ctx.workspaceId, job.canonical_job_id, job.job_version_id, requirementSetId]
            );

            try {
              console.log(`${progress} quoted provider starting`);
              const quotedResult = await quotedExtractor({
                canonicalJobId: job.canonical_job_id,
                jobVersionId: job.job_version_id,
                descriptionText: job.description_text,
                clientOrPool: client,
                workspaceContext: ctx,
                workspaceId: ctx.workspaceId,
                ...(options.interactive === true ? { interactive: true } : {}),
              });

              if (quotedResult?.payload) {
                const bucket = ensureMetricBucket(
                  summary,
                  quotedResult.provider,
                  quotedResult.model
                );
                bucket.attempts += 1;

                const retriesFromAttempts = Math.max(0, (quotedResult.attempts || 1) - 1);
                const retriesFromErrors = quotedResult.errors?.length || 0;
                bucket.retries += Math.max(retriesFromAttempts, retriesFromErrors);

                const validated = validateQuotedRequirements(job.description_text, quotedResult.payload);

                if (!validated.valid && validated.requirements.length === 0) {
                  summary.quotedFailed += 1;
                  summary.metrics.quotedValidationFailures += 1;
                  bucket.validationFailures += 1;
                  warning = validated.issues.map((issue) => `${issue.requirement_key}: ${issue.message}`).join("; ");
                  console.warn(
                    `${progress} quoted validation failed issues=${validated.issues.length} provider=${quotedResult.provider} model=${quotedResult.model}`
                  );

                  await client.query(
                    `UPDATE requirement_extraction_runs
                     SET status = 'FAILED',
                         provider = $2,
                         model = $3,
                         error_message = $4,
                         response_payload = $5,
                         completed_at = NOW()
                     WHERE id = $1`,
                    [
                      quotedRunStart.rows[0].id,
                      quotedResult.provider,
                      quotedResult.model,
                      warning,
                      quotedResult.payload,
                    ]
                  );

                  // Keep the deterministic requirement set usable. The failed
                  // quoted run is retained above for audit/replay and the
                  // warning is attached to the completed deterministic stage.
                } else {
                  if (!validated.valid) {
                    // Some quotes were not found in the posting and were dropped; the verified ones are kept.
                    warning = `dropped_unverified_quotes: ${validated.issues.length}`;
                  }
                  const startIndex = deterministicRequirements.length + 1;
                  const quotedRequirements = validated.requirements.map((req, idx) =>
                    JobRequirementSchema.parse({
                      canonical_job_id: job.canonical_job_id,
                      job_version_id: job.job_version_id,
                      requirement_key: nextRequirementKey(startIndex + idx),
                      requirement_type: req.requirement_type,
                      importance: req.importance,
                      requirement_text: req.requirement_text,
                      quote_text: req.quote_text,
                      quote_start_offset: req.quote_start_offset,
                      quote_end_offset: req.quote_end_offset,
                      structured_value: req.structured_value ?? null,
                      extractor_type: 'LLM_QUOTED',
                      extractor_version: quotedResult.extractorVersion || QUOTED_VERSION,
                      confidence: req.confidence,
                    })
                  );

                  quotedInserted = await persistRequirements(
                    client,
                    ctx.workspaceId,
                    requirementSetId,
                    quotedRequirements
                  );
                  summary.metrics.quotedSucceeded += 1;
                  bucket.successes += 1;
                  console.log(
                    `${progress} quoted provider completed provider=${quotedResult.provider} model=${quotedResult.model} inserted=${quotedInserted}`
                  );

                  await client.query(
                    `UPDATE requirement_extraction_runs
                     SET status = 'COMPLETED',
                         provider = $2,
                         model = $3,
                         requirements_extracted = $4,
                         response_payload = $5,
                         completed_at = NOW()
                     WHERE id = $1`,
                    [
                      quotedRunStart.rows[0].id,
                      quotedResult.provider,
                      quotedResult.model,
                      quotedInserted,
                      quotedResult.payload,
                    ]
                  );
                }
              } else {
                console.log(`${progress} quoted provider returned no payload`);
                await client.query(
                  `UPDATE requirement_extraction_runs
                   SET status = 'COMPLETED',
                       requirements_extracted = 0,
                       completed_at = NOW()
                   WHERE id = $1`,
                  [quotedRunStart.rows[0].id]
                );
              }
            } catch (quotedError) {
              summary.quotedFailed += 1;
              summary.metrics.quotedProviderFailures += 1;
              if (isRateLimitedFailure(quotedError)) summary.metrics.quotedRateLimited = (summary.metrics.quotedRateLimited ?? 0) + 1;
              const rawWarning = quotedError instanceof Error ? quotedError.message : String(quotedError);
              warning = publicErrorSummary(quotedError, "evaluation");

              const parsedFailures = parseProviderFailuresFromError(rawWarning);
              if (parsedFailures.length > 0) {
                for (const fail of parsedFailures) {
                  const bucket = ensureMetricBucket(summary, fail.provider, fail.model);
                  bucket.providerFailures += 1;
                  bucket.retries += 1;
                }
              } else {
                const bucket = ensureMetricBucket(summary, 'unknown', 'unknown');
                bucket.providerFailures += 1;
                bucket.retries += 1;
              }

              await client.query(
                `UPDATE requirement_extraction_runs
                 SET status = 'FAILED',
                     error_message = $2,
                     completed_at = NOW()
                 WHERE id = $1`,
                [quotedRunStart.rows[0].id, warning]
              );

              quotedProviderFailures += 1;
              console.warn(
                `${progress} quoted provider failed failures=${quotedProviderFailures}/${quotedProviderFailureLimit} error=${truncateLogValue(warning)}`
              );
              // Provider failure is non-blocking once deterministic extraction
              // has succeeded. Keep counting failures so operations can replay
              // this optional enrichment independently.
            }
          }

          // Keep both: a deterministic notice (for example NEEDS_DESCRIPTION) must not hide a quoted failure.
          const combinedWarnings = [...deterministic.warnings, ...(warning ? [warning] : [])];
          warning = combinedWarnings.length > 0 ? combinedWarnings.join('; ') : undefined;
        }

        summary.deterministicInserted += detInserted;
        summary.quotedInserted += quotedInserted;

        await client.query(
          `UPDATE requirement_extraction_runs
           SET status = 'COMPLETED',
               requirements_extracted = $2,
               response_payload = $3,
               completed_at = NOW()
           WHERE id = $1`,
          [
            detRunStart.rows[0].id,
            detInserted,
            {
              warning,
              ...extractionAudit,
            },
          ]
        );

        await upsertPipelineState(client, job, 'COMPLETED', null);
        await insertStageEvent(client, job, 'COMPLETED', 'STAGE_COMPLETED', null, {
          deterministic_inserted: detInserted,
          quoted_inserted: quotedInserted,
          warning,
          requirement_set_id: requirementSetId,
        });

        await client.query('COMMIT');
        console.log(
          `${progress} completed deterministic_inserted=${detInserted} quoted_inserted=${quotedInserted} elapsed_ms=${Date.now() - jobStartedAt}`
        );

        summary.processed += 1;
        summary.details.push({
          canonicalJobId: job.canonical_job_id,
          jobVersionId: job.job_version_id,
          deterministicInserted: detInserted,
          quotedInserted,
          warning,
        });
      } catch (error) {
        await client.query('ROLLBACK');
        summary.errors += 1;
        summary.metrics.retryWaitTransitions += 1;

        const errorMessage = publicErrorSummary(error, "pipeline");
        console.warn(
          `${progress} failed elapsed_ms=${Date.now() - jobStartedAt} error=${truncateLogValue(errorMessage)}`
        );
        // Emit a small amount of context so CI logs show the true root-cause (missing columns,
        // drifted migrations, constraint violations, etc.) instead of only a summary count.
        if (summary.errors <= 5) {
          console.warn(
            `[requirementsExtractor] failed for canonical_job_id=${job.canonical_job_id} job_version_id=${job.job_version_id}: ${errorMessage}`
          );
        }
        summary.details.push({
          canonicalJobId: job.canonical_job_id,
          jobVersionId: job.job_version_id,
          deterministicInserted: 0,
          quotedInserted: 0,
          error: errorMessage,
        });

        // Best effort state update outside failed transaction.
        await upsertPipelineState(client, job, 'RETRY_WAIT', errorMessage);
        await insertStageEvent(client, job, 'RETRY_WAIT', 'RETRY_SCHEDULED', errorMessage, null);

      }
    }
  } finally {
    if (ownsClient && typeof client.release === 'function') {
      client.release();
    }
  }

  summary.metrics.quotedPassRate = summary.metrics.quotedAttempted
    ? Number((summary.metrics.quotedSucceeded / summary.metrics.quotedAttempted).toFixed(4))
    : 0;

  if (summary.errors > 0) {
    const sample = summary.details.filter((d) => d.error).slice(0, 5);
    console.warn(
      `[requirementsExtractor] errors=${summary.errors}. Sample failures: ${JSON.stringify(sample)}`
    );
  }

  console.log('Requirements extraction quoted metrics:', {
    quotedPassRate: summary.metrics.quotedPassRate,
    quotedAttempted: summary.metrics.quotedAttempted,
    quotedSucceeded: summary.metrics.quotedSucceeded,
    quotedValidationFailures: summary.metrics.quotedValidationFailures,
    quotedProviderFailures: summary.metrics.quotedProviderFailures,
    retryWaitTransitions: summary.metrics.retryWaitTransitions,
    byProviderModel: summary.metrics.byProviderModel,
  });

  return summary;
}

// ---------------------------------------------------------------------------------------------
// Manual comparison: AI quoted extraction on top of a rules-only active set, without activating it
// ---------------------------------------------------------------------------------------------

/**
 * Identity marker of a requirement set the manual comparison built. It differs from the pipeline's
 * quoted identity, so a manual set is never mistaken for, or reused as, the pipeline's own set.
 */
export const MANUAL_QUOTED_EXTRACTOR_VERSION = `manual_quoted_provider_${REQUIREMENTS_SCHEMA_VERSION}`;

export interface ManualRequirementSetResolution {
  /** The set the manual comparison reads, pairs and fingerprints. */
  requirementSetId: string;
  /**
   * ACTIVE_QUOTED: the pipeline's active set already has a completed AI run.
   * MANUAL_QUOTED: a set built for the manual comparison carries the latest AI run (any status).
   * ACTIVE_RULES_ONLY: neither; the active set built by rules only.
   */
  source: 'ACTIVE_QUOTED' | 'MANUAL_QUOTED' | 'ACTIVE_RULES_ONLY';
  /** Status of the latest LLM_QUOTED run on the resolved set, if any. */
  quotedRunStatus: string | null;
}

/**
 * Which requirement set the manual comparison binds to for one job version. Read-only and derived from
 * stored rows alone, so compare, approve and generate resolve the same set. The pipeline's
 * `active_requirement_set_id` is never changed: when the active set is rules-only and a manual
 * AI run exists for this version and content hash, the comparison reads that set instead.
 */
export async function resolveManualRequirementSet(
  client: { query: pg.PoolClient['query'] },
  workspaceId: string,
  jobVersionId: string,
  activeRequirementSetId: string,
): Promise<ManualRequirementSetResolution> {
  const latestQuotedRun = async (setId: string) => (await client.query<{ status: string }>(
    `SELECT status FROM requirement_extraction_runs
     WHERE workspace_id = $1 AND job_version_id = $2 AND requirement_set_id = $3 AND run_type = 'LLM_QUOTED'
     ORDER BY started_at DESC, id DESC LIMIT 1`,
    [workspaceId, jobVersionId, setId],
  )).rows[0]?.status ?? null;
  const activeCompleted = await client.query(
    `SELECT 1 FROM requirement_extraction_runs
     WHERE workspace_id = $1 AND job_version_id = $2 AND requirement_set_id = $3
       AND run_type = 'LLM_QUOTED' AND status = 'COMPLETED' LIMIT 1`,
    [workspaceId, jobVersionId, activeRequirementSetId],
  );
  if (activeCompleted.rows.length > 0) {
    return { requirementSetId: activeRequirementSetId, source: 'ACTIVE_QUOTED', quotedRunStatus: 'COMPLETED' };
  }
  const manual = await client.query<{ id: string }>(
    `SELECT rs.id
     FROM requirement_sets rs
     JOIN requirement_set_identities ri ON ri.workspace_id = rs.workspace_id AND ri.id = rs.requirement_identity_id
     JOIN job_versions jv ON jv.workspace_id = rs.workspace_id AND jv.id = rs.job_version_id
     WHERE rs.workspace_id = $1 AND rs.job_version_id = $2
       AND ri.quoted_extractor_version = $3
       AND ri.job_content_hash = jv.content_hash
       AND EXISTS (
         SELECT 1 FROM requirement_extraction_runs rer
         WHERE rer.workspace_id = rs.workspace_id AND rer.requirement_set_id = rs.id AND rer.run_type = 'LLM_QUOTED'
       )
     ORDER BY rs.revision_number DESC LIMIT 1`,
    [workspaceId, jobVersionId, MANUAL_QUOTED_EXTRACTOR_VERSION],
  );
  const manualSetId = manual.rows[0]?.id;
  if (manualSetId) {
    return { requirementSetId: manualSetId, source: 'MANUAL_QUOTED', quotedRunStatus: await latestQuotedRun(manualSetId) };
  }
  return { requirementSetId: activeRequirementSetId, source: 'ACTIVE_RULES_ONLY', quotedRunStatus: await latestQuotedRun(activeRequirementSetId) };
}

/** A requirement row as the comparison's document rules read it (a structural subset of `StoredRequirementRow`). */
export interface ManualUsableRequirementRow {
  requirement_key: string; requirement_type: string; importance: string; requirement_text: string;
  extractor_type: string; quote_text: string | null;
}

export interface ManualQuotedRequirementOptions {
  context: WorkspaceContext;
  jobVersionId: string;
  /**
   * The requirements the comparison's documents can use for these rows and this posting (the router passes
   * `documentRequirements`; injected because `src/documents` already depends on `src/pipeline`). The AI step is
   * requested unless this reaches `AI_FALLBACK_BELOW_ITEMS`.
   */
  documentRequirements: (rows: ManualUsableRequirementRow[], descriptionText: string | null) => unknown[];
  /** Test seam; defaults to the quoted requirement provider. */
  quotedExtractor?: RequirementExtractionStageOptions['quotedExtractor'];
}

export interface ManualQuotedRequirementResult {
  /**
   * COMPLETED: a manual set now carries a completed AI run (including "enough usable requirements without AI").
   * FAILED: the provider or the quote validation failed; the failure is an audit row, never a rejection.
   * SKIPPED: nothing to do (the version already has a completed AI run, or has no active set).
   */
  status: 'COMPLETED' | 'FAILED' | 'SKIPPED';
  reason: string;
  requirementSetId: string | null;
  quotedInserted: number;
}

/**
 * Runs the AI quoted extraction for a job version whose active requirement set was built by rules only
 * (no COMPLETED LLM_QUOTED run on it), for the manual comparison.
 *
 * It writes a NEW requirement set (identity `MANUAL_QUOTED_EXTRACTOR_VERSION`, next revision number) with
 * the deterministic requirements and the validated quoted ones, plus its own audit rows. It does not
 * touch `job_versions.active_requirement_set_id`, the pipeline's stage state or events, or any row of
 * the active set: every pipeline currentness check (match, decision, profile-match currency, document
 * currentness, stale-stage zero checks) compares against the active set and so sees no change.
 *
 * Idempotent: a version that already has a completed AI run (on its active set, or on a manual set for
 * its content hash) is skipped. A FAILED attempt is retried on the same manual set, adding a run row.
 * Quote validation is the pipeline's (`validateQuotedRequirements`); the AI never sets a gate or score.
 */
export async function runManualQuotedRequirementExtraction(
  pool: pg.Pool,
  options: ManualQuotedRequirementOptions,
): Promise<ManualQuotedRequirementResult> {
  const { context: ctx, jobVersionId } = options;
  const quotedExtractor = options.quotedExtractor ?? runDefaultQuotedRequirementProvider;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // One manual extraction per version at a time: a concurrent compare waits, then sees the finished run.
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`manual_quoted_requirements:${ctx.workspaceId}:${jobVersionId}`]);
    const versionRes = await client.query<{
      canonical_job_id: string; content_hash: string; description_text: string | null; active_requirement_set_id: string | null;
    }>(
      `SELECT canonical_job_id, content_hash, description_text, active_requirement_set_id
       FROM job_versions WHERE workspace_id = $1 AND id = $2`,
      [ctx.workspaceId, jobVersionId],
    );
    const version = versionRes.rows[0];
    if (!version || !version.active_requirement_set_id || !version.description_text) {
      await client.query('COMMIT');
      return { status: 'SKIPPED', reason: 'NO_ACTIVE_REQUIREMENT_SET', requirementSetId: version?.active_requirement_set_id ?? null, quotedInserted: 0 };
    }
    const resolution = await resolveManualRequirementSet(client, ctx.workspaceId, jobVersionId, version.active_requirement_set_id);
    const deterministic = extractDeterministicRequirements({
      canonical_job_id: version.canonical_job_id,
      job_version_id: jobVersionId,
      description_text: version.description_text,
    });
    const deterministicRequirements = deterministic.requirements.map((req) =>
      JobRequirementSchema.parse({ ...req, extractor_type: 'DETERMINISTIC', extractor_version: DETERMINISTIC_VERSION }),
    );
    // What the comparison can use without AI: the document requirements the rules and the posting lines give.
    // Deterministic rows are fixed gating labels that documents never use, so in practice this counts posting lines.
    const usableWithoutAi = options.documentRequirements(
      deterministicRequirements.map((req) => ({
        requirement_key: req.requirement_key, requirement_type: req.requirement_type, importance: req.importance,
        requirement_text: req.requirement_text, extractor_type: 'DETERMINISTIC', quote_text: null,
      })),
      version.description_text,
    ).length;

    if (resolution.source === 'ACTIVE_QUOTED') {
      await client.query('COMMIT');
      return { status: 'SKIPPED', reason: 'ALREADY_EXTRACTED', requirementSetId: resolution.requirementSetId, quotedInserted: 0 };
    }
    if (resolution.source === 'MANUAL_QUOTED' && resolution.quotedRunStatus === 'COMPLETED') {
      // A run recorded as "AI not needed" under the earlier posting-item rule is not done when the set
      // gives the comparison too few usable requirements; a real COMPLETED AI run always is.
      const latestModel = (await client.query<{ model: string | null }>(
        `SELECT model FROM requirement_extraction_runs
         WHERE workspace_id = $1 AND job_version_id = $2 AND requirement_set_id = $3 AND run_type = 'LLM_QUOTED'
         ORDER BY started_at DESC, id DESC LIMIT 1`,
        [ctx.workspaceId, jobVersionId, resolution.requirementSetId],
      )).rows[0]?.model ?? null;
      const staleNotNeeded = latestModel === 'AI_NOT_NEEDED' && shouldRequestAiFallback({ postingItemCount: usableWithoutAi });
      if (!staleNotNeeded) {
        await client.query('COMMIT');
        return { status: 'SKIPPED', reason: 'ALREADY_EXTRACTED', requirementSetId: resolution.requirementSetId, quotedInserted: 0 };
      }
    }

    let requirementSetId: string;
    if (resolution.source === 'MANUAL_QUOTED') {
      // An earlier attempt failed: retry on the same manual set.
      requirementSetId = resolution.requirementSetId;
    } else {
      const identityHash = crypto.createHash('sha256').update([
        version.content_hash || '', DETERMINISTIC_VERSION, MANUAL_QUOTED_EXTRACTOR_VERSION, QUOTED_PROMPT_HASH, NORMALIZER_HASH, '1',
      ].join('|')).digest('hex');
      const identityRes = await client.query<{ id: string }>(
        `INSERT INTO requirement_set_identities (
           workspace_id, canonical_job_id, identity_hash, job_content_hash, deterministic_extractor_version,
           quoted_extractor_version, quoted_prompt_hash, normalizer_hash, quoted_enabled
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, TRUE)
         ON CONFLICT (workspace_id, canonical_job_id, identity_hash) DO UPDATE SET identity_hash = EXCLUDED.identity_hash
         RETURNING id`,
        [ctx.workspaceId, version.canonical_job_id, identityHash, version.content_hash || '', DETERMINISTIC_VERSION,
          MANUAL_QUOTED_EXTRACTOR_VERSION, QUOTED_PROMPT_HASH, NORMALIZER_HASH],
      );
      const revision = (await client.query<{ next_revision: number }>(
        `SELECT (COALESCE(MAX(revision_number), 0) + 1)::int AS next_revision
         FROM requirement_sets WHERE workspace_id = $1 AND job_version_id = $2`,
        [ctx.workspaceId, jobVersionId],
      )).rows[0]?.next_revision ?? 1;
      const setRes = await client.query<{ id: string }>(
        `INSERT INTO requirement_sets (
           workspace_id, requirement_identity_id, canonical_job_id, job_version_id, revision_number, source_type,
           base_requirement_set_id, created_by_user_id
         ) VALUES ($1, $2, $3, $4, $5, 'EXTRACTED', NULL, NULL)
         RETURNING id`,
        [ctx.workspaceId, identityRes.rows[0].id, version.canonical_job_id, jobVersionId, revision],
      );
      requirementSetId = setRes.rows[0].id;
      // NOTE: job_versions.active_requirement_set_id is deliberately not updated.
      const detInserted = await persistRequirements(client, ctx.workspaceId, requirementSetId, deterministicRequirements);
      await client.query(
        `INSERT INTO requirement_extraction_runs (
           workspace_id, canonical_job_id, job_version_id, requirement_set_id, run_type, provider, model, status,
           requirements_extracted, response_payload, started_at, completed_at
         ) VALUES ($1, $2, $3, $4, 'DETERMINISTIC', NULL, NULL, 'COMPLETED', $5, $6, NOW(), NOW())`,
        [ctx.workspaceId, version.canonical_job_id, jobVersionId, requirementSetId, detInserted,
          { manual_comparison: true, built_beside_requirement_set_id: version.active_requirement_set_id,
            posting_item_count: deterministic.postingItemCount }],
      );
    }

    const insertRun = async (status: 'STARTED' | 'COMPLETED', provider: string | null, model: string | null, payload: unknown) => (await client.query<{ id: string }>(
      `INSERT INTO requirement_extraction_runs (
         workspace_id, canonical_job_id, job_version_id, requirement_set_id, run_type, provider, model, status,
         requirements_extracted, response_payload, started_at, completed_at
       ) VALUES ($1, $2, $3, $4, 'LLM_QUOTED', $5, $6, $7, $8, $9, NOW(), $10)
       RETURNING id`,
      [ctx.workspaceId, version.canonical_job_id, jobVersionId, requirementSetId, provider, model, status,
        0, payload ?? null, status === 'COMPLETED' ? new Date() : null],
    )).rows[0].id;

    // The AI is asked unless the comparison can already use enough requirements without it. This counts
    // document requirements, not the posting's bullets (the pipeline's own test): documents ignore the
    // rules' rows, so a posting the rules read as rich can still give them nothing to match.
    if (!shouldRequestAiFallback({ postingItemCount: usableWithoutAi })) {
      await insertRun('COMPLETED', 'RULES', 'AI_NOT_NEEDED', {
        skipped: 'enough_usable_requirements', usable_requirement_count: usableWithoutAi, posting_item_count: deterministic.postingItemCount,
      });
      await client.query('COMMIT');
      return { status: 'COMPLETED', reason: 'AI_NOT_NEEDED', requirementSetId, quotedInserted: 0 };
    }

    const runId = await insertRun('STARTED', null, null, null);
    const fail = async (message: string, provider: string | null, model: string | null, payload: unknown): Promise<ManualQuotedRequirementResult> => {
      await client.query(
        `UPDATE requirement_extraction_runs
         SET status = 'FAILED', provider = COALESCE($2, provider), model = COALESCE($3, model),
             error_message = $4, response_payload = $5, completed_at = NOW()
         WHERE id = $1`,
        [runId, provider, model, message, payload ?? null],
      );
      await client.query('COMMIT');
      return { status: 'FAILED', reason: message, requirementSetId, quotedInserted: 0 };
    };
    let quotedResult: QuotedExtractorResult | null = null;
    let validated: ReturnType<typeof validateQuotedRequirements> | null = null;
    let quotedRequirements: Array<ReturnType<typeof JobRequirementSchema.parse>> = [];
    try {
      quotedResult = await quotedExtractor({
        canonicalJobId: version.canonical_job_id,
        jobVersionId,
        descriptionText: version.description_text,
        clientOrPool: client,
        workspaceContext: ctx,
        workspaceId: ctx.workspaceId,
        interactive: true,
      });
      if (quotedResult?.payload) {
        // Strict schema and quote validation: only quotes found in the posting are kept.
        validated = validateQuotedRequirements(version.description_text, quotedResult.payload);
        const startIndex = deterministicRequirements.length + 1;
        quotedRequirements = validated.requirements.map((req, idx) =>
          JobRequirementSchema.parse({
            canonical_job_id: version.canonical_job_id,
            job_version_id: jobVersionId,
            requirement_key: nextRequirementKey(startIndex + idx),
            requirement_type: req.requirement_type,
            importance: req.importance,
            requirement_text: req.requirement_text,
            quote_text: req.quote_text,
            quote_start_offset: req.quote_start_offset,
            quote_end_offset: req.quote_end_offset,
            structured_value: req.structured_value ?? null,
            extractor_type: 'LLM_QUOTED',
            extractor_version: quotedResult?.extractorVersion || QUOTED_VERSION,
            confidence: req.confidence,
          }),
        );
      }
    } catch (error) {
      // A provider, schema or validation failure is non-blocking: it is recorded and shown as a warning,
      // never as a rejection of the job.
      return fail(publicErrorSummary(error, 'evaluation'), quotedResult?.provider ?? null, quotedResult?.model ?? null, quotedResult?.payload ?? null);
    }
    if (!quotedResult?.payload || !validated) {
      await client.query(
        `UPDATE requirement_extraction_runs SET status = 'COMPLETED', requirements_extracted = 0, completed_at = NOW() WHERE id = $1`,
        [runId],
      );
      await client.query('COMMIT');
      return { status: 'COMPLETED', reason: 'NO_PAYLOAD', requirementSetId, quotedInserted: 0 };
    }
    const provider = quotedResult.provider;
    const model = quotedResult.model;
    if (!validated.valid && validated.requirements.length === 0) {
      return fail(
        validated.issues.map((issue) => `${issue.requirement_key}: ${issue.message}`).join('; ') || 'quote validation failed',
        provider, model, quotedResult.payload,
      );
    }
    const quotedInserted = await persistRequirements(client, ctx.workspaceId, requirementSetId, quotedRequirements);
    await client.query(
      `UPDATE requirement_extraction_runs
       SET status = 'COMPLETED', provider = $2, model = $3, requirements_extracted = $4, response_payload = $5, completed_at = NOW()
       WHERE id = $1`,
      [runId, provider, model, quotedInserted, quotedResult.payload],
    );
    await client.query('COMMIT');
    return {
      status: 'COMPLETED',
      reason: validated.valid ? 'EXTRACTED' : `dropped_unverified_quotes: ${validated.issues.length}`,
      requirementSetId,
      quotedInserted,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

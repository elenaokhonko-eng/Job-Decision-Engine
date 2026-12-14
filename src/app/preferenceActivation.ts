/**
 * Guarded, operator-approved activation of workspace preference revisions
 * (`stage3`, `lane_intent`) in any database, including production.
 *
 * It is separate from `scripts/seed_workspace_preferences.ts`, which stays a
 * staging-only seeder. This path:
 *  - is a dry run by default and runs it inside a READ ONLY transaction;
 *  - prints field names and list counts, never preference values unless
 *    `--show-values` is passed;
 *  - refuses any field the current schema does not know (Zod would otherwise
 *    strip it silently);
 *  - applies only with `--apply`, `--confirm-workspace=<uuid>`,
 *    `--expect-diff-hash=<hash from the dry run>`, `--operator`, `--reason`
 *    and `PREFERENCES_PROD_ACTIVATION_ALLOWED=true`;
 *  - creates (or reuses an identical) revision, activates it and writes an
 *    audit row in one transaction; it never updates or deletes a revision;
 *  - re-activates an earlier revision with `--rollback-to=<revision id>` under
 *    the same guards.
 *
 * This is a composition function (src/app/): it reads files and the environment and calls the profile module and its
 * repository. It is kept out of the module so that nothing that imports the module also imports `dotenv`.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import dotenv from 'dotenv';

import { resolveWorkspaceContext, type WorkspaceContext } from '../workspace/context.js';
import {
  auditTableExists,
  beginActivationTransaction,
  commitTransaction,
  lockPreferenceActivation,
  readDatabaseIdentity as readStoredDatabaseIdentity,
  rollbackTransaction,
  selectRevisionById,
  selectRevisionIdByHash,
  type ProfileClient,
} from '../platform/persistence/profile/index.js';
import {
  DOMAINS,
  PREFERENCE_ACTIVATION_ENV_FLAG,
  PREFERENCE_CHANGE_AUDIT_TABLE,
  PreferenceActivationRefusal,
  assertApplyGuards,
  buildProposedDomainValues,
  computePreferenceDiffHash,
  defaultPreferenceSelectors,
  describePreferenceFollowUps,
  diffPreferenceValues,
  parsePreferenceActivationArgs,
  parsePreferenceSelector,
  preferenceValueHash,
  validatePreferenceDomainValue,
  type PreferenceActivationArgs,
  type PreferenceDiffEntry,
  type PreferenceDomain,
  type PreferenceFollowUp,
  type PreferenceSelector,
  type TargetDatabaseIdentity,
} from '../modules/profile/index.js';
import {
  activateStoredRevision,
  insertChangeAudit,
  latestActivationEventId,
  readActivePreferenceRevisions,
  saveWorkspacePreferenceRevision,
  type ActivePreferenceRevision,
} from '../modules/profile/index.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function jsonObject(value: unknown, label: string): Record<string, unknown> {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  if (!isPlainObject(parsed)) throw new Error(`${label} is not a JSON object.`);
  return parsed;
}

// ============================================================================
// Target database
// ============================================================================

export interface TargetDatabaseReport extends TargetDatabaseIdentity {
  /** Name of the variable the URL came from; never its value. */
  readonly urlVariable: 'DATABASE_URL_UNPOOLED' | 'DATABASE_URL';
  readonly source: 'ENV_FILE' | 'PROCESS_ENVIRONMENT';
}

export interface ResolvedTargetDatabase {
  readonly databaseUrl: string;
  readonly urlVariable: TargetDatabaseReport['urlVariable'];
  readonly source: TargetDatabaseReport['source'];
  readonly host: string;
  readonly port: string;
  readonly urlDatabase: string;
}

/** Host, port and database name of a connection string. Credentials are never returned. */
export function describeConnectionTarget(databaseUrl: string): { host: string; port: string; database: string } {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    // The message must not repeat the string: it may hold a password.
    throw new PreferenceActivationRefusal('TARGET_DATABASE_MISSING', 'The target database URL is not a valid postgres:// URL.');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new PreferenceActivationRefusal('TARGET_DATABASE_MISSING', 'The target database URL is not a postgres:// URL.');
  }
  return {
    host: url.hostname.toLowerCase(),
    port: url.port || '5432',
    database: decodeURIComponent(url.pathname.replace(/^\//, '')) || '(default)',
  };
}

/**
 * Pick the target database URL. With --env=<file>, only that file is read
 * (parsed, not loaded into process.env), so no other env file and no shell
 * variable can redirect the command. Without --env, only the process
 * environment is used, as set by the caller (for example
 * `npx tsx --env-file=<file>`); .env and .env.local are never loaded.
 * DATABASE_URL_UNPOOLED wins over DATABASE_URL within the chosen source.
 */
export async function resolveTargetDatabase(
  args: Pick<PreferenceActivationArgs, 'envFile'>,
  processEnv: Readonly<Record<string, string | undefined>>,
  readFile: (filePath: string) => Promise<string>,
): Promise<ResolvedTargetDatabase> {
  let source: ResolvedTargetDatabase['source'] = 'PROCESS_ENVIRONMENT';
  let env: Readonly<Record<string, string | undefined>> = processEnv;
  if (args.envFile) {
    let text: string;
    try {
      text = await readFile(args.envFile);
    } catch {
      throw new PreferenceActivationRefusal('ENV_FILE_UNREADABLE', 'The --env file could not be read.');
    }
    env = dotenv.parse(text);
    source = 'ENV_FILE';
  }
  const urlVariable = env.DATABASE_URL_UNPOOLED?.trim() ? 'DATABASE_URL_UNPOOLED' : env.DATABASE_URL?.trim() ? 'DATABASE_URL' : null;
  if (!urlVariable) {
    throw new PreferenceActivationRefusal(
      'TARGET_DATABASE_MISSING',
      source === 'ENV_FILE'
        ? 'The --env file defines neither DATABASE_URL_UNPOOLED nor DATABASE_URL.'
        : 'Neither DATABASE_URL_UNPOOLED nor DATABASE_URL is set; pass --env=<file>.',
    );
  }
  const databaseUrl = (env[urlVariable] as string).trim();
  const endpoint = describeConnectionTarget(databaseUrl);
  return { databaseUrl, urlVariable, source, host: endpoint.host, port: endpoint.port, urlDatabase: endpoint.database };
}

async function readDatabaseIdentity(client: ProfileClient, target: ResolvedTargetDatabase): Promise<TargetDatabaseIdentity> {
  const stored = await readStoredDatabaseIdentity(client);
  return { host: target.host, port: target.port, database: stored.database ?? target.urlDatabase, systemIdentifier: stored.systemIdentifier };
}

// ============================================================================
// Command
// ============================================================================

export interface PreferenceActivationDomainReport {
  readonly domain: PreferenceDomain;
  readonly activeRevisionId: string | null;
  readonly activeRevisionNumber: number | null;
  readonly activePreferenceHash: string | null;
  readonly proposedPreferenceHash: string;
  readonly changed: boolean;
  readonly targetRevisionId?: string;
  readonly newRevisionId?: string;
  readonly newRevisionNumber?: number;
  readonly revisionReused?: boolean;
  readonly auditId?: string;
}

export interface PreferenceActivationReport {
  readonly mode: 'DRY_RUN' | 'APPLIED';
  readonly action: 'APPLY' | 'ROLLBACK';
  readonly workspaceId: string;
  readonly selectors: readonly string[];
  readonly valuesShown: boolean;
  readonly domains: readonly PreferenceActivationDomainReport[];
  readonly changes: readonly PreferenceDiffEntry[];
  readonly diffHash: string;
  readonly followUps: readonly PreferenceFollowUp[];
  readonly workabilityPolicyHashNote?: string;
  readonly auditTableReady: boolean;
  readonly targetDatabase: TargetDatabaseReport;
  readonly nextStep: string;
}

/** The caller opens the connection to the URL resolved by resolveTargetDatabase. */
export interface PreferenceActivationConnection {
  readonly client: ProfileClient;
  close(): Promise<void>;
}

export interface RunPreferenceActivationInput {
  readonly argv: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly connect: (target: { readonly databaseUrl: string }) => Promise<PreferenceActivationConnection>;
  readonly readFile?: (filePath: string) => Promise<string>;
  readonly defaultFile?: string;
}

export function defaultPreferencesFile(env: Readonly<Record<string, string | undefined>>): string {
  // Same directory resolution as src/profile/loader.ts.
  return path.join(env.PROFILE_DIR || 'private/profile', 'work_preferences.json');
}

async function readPreferencesFile(filePath: string, readFile: (filePath: string) => Promise<string>): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(filePath);
  } catch {
    throw new PreferenceActivationRefusal('PREFERENCES_FILE_UNREADABLE', 'The preferences file could not be read; check --file.');
  }
  let parsed: unknown;
  try {
    // A leading byte-order mark (code point 0xFEFF) is not JSON; drop it.
    parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    // JSON.parse messages can quote file content, so they are not repeated.
    throw new PreferenceActivationRefusal('PREFERENCES_FILE_INVALID_JSON', 'The preferences file is not valid JSON.');
  }
  if (!isPlainObject(parsed)) throw new PreferenceActivationRefusal('PREFERENCES_FILE_INVALID_JSON', 'The preferences file must contain a JSON object.');
  return parsed;
}

interface Plan {
  readonly action: 'APPLY' | 'ROLLBACK';
  readonly selectors: readonly string[];
  readonly domains: Array<{
    domain: PreferenceDomain;
    active: ActivePreferenceRevision | null;
    proposed: Record<string, unknown>;
    proposedHash: string;
    targetRevisionId?: string;
    changed: boolean;
    entries: PreferenceDiffEntry[];
  }>;
  readonly diffHash: string;
}

async function planApply(
  client: ProfileClient,
  context: WorkspaceContext,
  file: Record<string, unknown>,
  selectors: readonly PreferenceSelector[],
  showValues: boolean,
  forUpdate: boolean,
  database: TargetDatabaseIdentity,
): Promise<Plan> {
  const active = await readActivePreferenceRevisions(client, context, { forUpdate });
  const activeValues: Partial<Record<PreferenceDomain, Record<string, unknown>>> = {};
  for (const domain of DOMAINS) {
    const row = active[domain];
    if (row) activeValues[domain] = row.value;
  }
  const proposals = buildProposedDomainValues(file, selectors, activeValues);
  const domains: Plan['domains'] = [];
  for (const domain of DOMAINS) {
    const raw = proposals[domain];
    if (!raw) continue;
    const proposed = validatePreferenceDomainValue(domain, raw);
    const proposedHash = preferenceValueHash(proposed);
    const current = active[domain] ?? null;
    domains.push({
      domain,
      active: current,
      proposed,
      proposedHash,
      changed: current?.preferenceHash !== proposedHash,
      entries: diffPreferenceValues(domain, current?.value ?? null, proposed, { showValues }),
    });
  }
  return {
    action: 'APPLY',
    selectors: selectors.map((selector) => selector.label),
    domains,
    diffHash: computePreferenceDiffHash({
      action: 'APPLY',
      workspaceId: context.workspaceId,
      userId: context.userId,
      database,
      domains: domains.filter((entry) => entry.changed).map((entry) => ({
        domain: entry.domain,
        fromRevisionId: entry.active?.revisionId ?? null,
        fromPreferenceHash: entry.active?.preferenceHash ?? null,
        toPreferenceHash: entry.proposedHash,
      })),
    }),
  };
}

async function planRollback(
  client: ProfileClient,
  context: WorkspaceContext,
  revisionId: string,
  showValues: boolean,
  forUpdate: boolean,
  database: TargetDatabaseIdentity,
): Promise<Plan> {
  const target = await selectRevisionById(client, context, revisionId, DOMAINS);
  if (!target) throw new PreferenceActivationRefusal('ROLLBACK_REVISION_NOT_FOUND', 'No stage3 or lane_intent revision with that id exists for this workspace user.');
  const domain = target.preference_domain as PreferenceDomain;
  const active = (await readActivePreferenceRevisions(client, context, { forUpdate }))[domain] ?? null;
  if (active?.revisionId === revisionId) {
    throw new PreferenceActivationRefusal('ROLLBACK_REVISION_ALREADY_ACTIVE', `That revision is already the active ${domain} revision.`);
  }
  const value = jsonObject(target.preference_value, `${domain} revision`);
  // An old revision must still satisfy today's schema; otherwise the pipeline could not read it.
  validatePreferenceDomainValue(domain, value);
  const entries = diffPreferenceValues(domain, active?.value ?? null, value, { showValues });
  return {
    action: 'ROLLBACK',
    selectors: [domain],
    domains: [{ domain, active, proposed: value, proposedHash: target.preference_hash, targetRevisionId: revisionId, changed: true, entries }],
    diffHash: computePreferenceDiffHash({
      action: 'ROLLBACK',
      workspaceId: context.workspaceId,
      userId: context.userId,
      database,
      domains: [{
        domain,
        fromRevisionId: active?.revisionId ?? null,
        fromPreferenceHash: active?.preferenceHash ?? null,
        toPreferenceHash: target.preference_hash,
        toRevisionId: revisionId,
      }],
    }),
  };
}

function reportFor(
  plan: Plan,
  context: WorkspaceContext,
  options: { mode: 'DRY_RUN' | 'APPLIED'; showValues: boolean; auditTableReady: boolean; targetDatabase: TargetDatabaseReport; applied?: Map<PreferenceDomain, Partial<PreferenceActivationDomainReport>> },
): PreferenceActivationReport {
  const changes = plan.domains.flatMap((entry) => entry.entries);
  const touchesOnsiteList = changes.some((entry) => entry.path === 'stage3.mobility.onsite_exception_employers');
  const flag = plan.action === 'ROLLBACK' ? `--rollback-to=${plan.domains[0]?.targetRevisionId ?? '<revision id>'} ` : '';
  return {
    mode: options.mode,
    action: plan.action,
    workspaceId: context.workspaceId,
    targetDatabase: options.targetDatabase,
    selectors: plan.selectors,
    valuesShown: options.showValues,
    domains: plan.domains.map((entry) => ({
      domain: entry.domain,
      activeRevisionId: entry.active?.revisionId ?? null,
      activeRevisionNumber: entry.active?.revisionNumber ?? null,
      activePreferenceHash: entry.active?.preferenceHash ?? null,
      proposedPreferenceHash: entry.proposedHash,
      changed: entry.changed,
      ...(entry.targetRevisionId ? { targetRevisionId: entry.targetRevisionId } : {}),
      ...(options.applied?.get(entry.domain) ?? {}),
    })),
    changes,
    diffHash: plan.diffHash,
    followUps: describePreferenceFollowUps(changes),
    ...(touchesOnsiteList
      ? { workabilityPolicyHashNote: 'With PR #173 deployed, a non-empty mobility.onsite_exception_employers list is part of workability_policy_hash, so gate, decision and readiness rows written after activation carry a new hash.' }
      : {}),
    auditTableReady: options.auditTableReady,
    nextStep: options.mode === 'APPLIED'
      ? 'Activated. Run the follow-ups listed above; each has its own dry run.'
      : !plan.domains.some((entry) => entry.changed)
        ? 'Nothing to activate: the proposed values equal the active revisions.'
        : `Review the changes, then re-run with the same arguments plus: ${flag}--apply --confirm-workspace=${context.workspaceId} ` +
          `--expect-diff-hash=${plan.diffHash} --operator=<you> --reason=<why> and ${PREFERENCE_ACTIVATION_ENV_FLAG}=true, ` +
          `against the same database (${options.targetDatabase.host}/${options.targetDatabase.database})` +
          (options.auditTableReady ? '' : ' (migration 108 must be applied first)'),
  };
}

export async function runPreferenceActivation(input: RunPreferenceActivationInput): Promise<PreferenceActivationReport> {
  const args = parsePreferenceActivationArgs(input.argv);
  assertApplyGuards(args, input.env);
  const readFile = input.readFile ?? ((filePath: string) => fs.readFile(filePath, 'utf8'));

  let file: Record<string, unknown> | null = null;
  let selectors: PreferenceSelector[] = [];
  if (!args.rollbackTo) {
    selectors = args.only.map(parsePreferenceSelector);
    file = await readPreferencesFile(args.file ?? input.defaultFile ?? defaultPreferencesFile(input.env), readFile);
    if (selectors.length === 0) selectors = defaultPreferenceSelectors(file);
    if (selectors.length === 0) throw new PreferenceActivationRefusal('NO_CHANGE', 'The preferences file has no stage3 section and no lane_intent package.');
  }

  const target = await resolveTargetDatabase(args, input.env, readFile);
  const connection = await input.connect({ databaseUrl: target.databaseUrl });
  const { client } = connection;
  let open = false;
  try {
    await beginActivationTransaction(client, !args.apply);
    open = true;
    const context = await resolveWorkspaceContext(client);
    const auditTableReady = await auditTableExists(client, PREFERENCE_CHANGE_AUDIT_TABLE);
    const database = await readDatabaseIdentity(client, target);
    const targetDatabase: TargetDatabaseReport = { ...database, urlVariable: target.urlVariable, source: target.source };

    if (args.apply) {
      if (args.confirmWorkspace?.toLowerCase() !== context.workspaceId.toLowerCase()) {
        throw new PreferenceActivationRefusal('CONFIRM_WORKSPACE_MISMATCH', '--confirm-workspace does not match the workspace this connection resolves to.');
      }
      if (context.role !== 'OWNER') {
        // A target-membership check on WORKSPACE_KEY / WORKSPACE_USER_KEY, not authentication: whoever
        // holds the database credentials can act as any member. The credentials are the real control.
        throw new PreferenceActivationRefusal('NOT_WORKSPACE_OWNER', 'The resolved workspace membership is not OWNER; preferences are activated only for an OWNER membership.');
      }
      if (!auditTableReady) {
        throw new PreferenceActivationRefusal('AUDIT_TABLE_MISSING', `${PREFERENCE_CHANGE_AUDIT_TABLE} does not exist; apply migration 108 first.`);
      }
      await lockPreferenceActivation(client, context);
    }

    const plan = args.rollbackTo
      ? await planRollback(client, context, args.rollbackTo, args.showValues, args.apply, database)
      : await planApply(client, context, file as Record<string, unknown>, selectors, args.showValues, args.apply, database);

    if (!args.apply) {
      await rollbackTransaction(client);
      open = false;
      return reportFor(plan, context, { mode: 'DRY_RUN', showValues: args.showValues, auditTableReady, targetDatabase });
    }

    if (!plan.domains.some((entry) => entry.changed)) {
      throw new PreferenceActivationRefusal('NO_CHANGE', 'The proposed values equal the active revisions; nothing was written.');
    }
    if (plan.diffHash !== args.expectDiffHash) {
      throw new PreferenceActivationRefusal(
        'DIFF_HASH_MISMATCH',
        'The change differs from the reviewed dry run (the target database, the file, the selection or the active revision changed). Nothing was written; run the dry run again.',
      );
    }

    const operator = args.operator as string;
    const reason = args.reason as string;
    const applied = new Map<PreferenceDomain, Partial<PreferenceActivationDomainReport>>();
    for (const entry of plan.domains.filter((candidate) => candidate.changed)) {
      let activeRevisionId: string;
      let details: Partial<PreferenceActivationDomainReport>;
      if (plan.action === 'ROLLBACK') {
        activeRevisionId = entry.targetRevisionId as string;
        await activateStoredRevision(client, context, entry.domain, activeRevisionId);
        details = {};
      } else {
        const existing = await selectRevisionIdByHash(client, context, entry.domain, entry.proposedHash);
        const saved = await saveWorkspacePreferenceRevision(client, context, {
          preferenceDomain: entry.domain,
          schemaVersion: String(entry.proposed.schema_version ?? ''),
          preferenceValue: entry.proposed,
          activate: true,
        });
        if (saved.preferenceHash !== entry.proposedHash) {
          throw new Error(`Saved ${entry.domain} revision hash differs from the reviewed hash; the transaction is rolled back.`);
        }
        activeRevisionId = saved.revisionId;
        details = { newRevisionId: saved.revisionId, newRevisionNumber: saved.revisionNumber, revisionReused: existing !== null };
      }

      const now = (await readActivePreferenceRevisions(client, context))[entry.domain];
      if (now?.revisionId !== activeRevisionId || now.preferenceHash !== entry.proposedHash) {
        throw new Error(`The active ${entry.domain} revision is not the reviewed one after activation; the transaction is rolled back.`);
      }
      const activationEventId = await latestActivationEventId(client, context, entry.domain, activeRevisionId);
      const auditId = await insertChangeAudit(client, context, {
        domain: entry.domain,
        action: plan.action,
        previousRevisionId: entry.active?.revisionId ?? null,
        activeRevisionId,
        previousPreferenceHash: entry.active?.preferenceHash ?? null,
        activePreferenceHash: entry.proposedHash,
        activationEventId,
        diffHash: plan.diffHash,
        operator,
        reason,
        changedPaths: entry.entries.map((change) => change.path),
      });
      applied.set(entry.domain, { ...details, auditId });
    }

    await commitTransaction(client);
    open = false;
    return reportFor(plan, context, { mode: 'APPLIED', showValues: args.showValues, auditTableReady, targetDatabase, applied });
  } catch (error) {
    if (open) {
      try {
        await rollbackTransaction(client);
      } catch (rollbackError) {
        console.error('Preference activation rollback failed:', rollbackError instanceof Error ? rollbackError.message : String(rollbackError));
      }
    }
    throw error;
  } finally {
    await connection.close();
  }
}

/**
 * The preference store of the profile module: resolve a user's active revisions into a pinned context, save a
 * revision, read the active revisions, and write an activation with its audit row. SQL is in
 * `src/platform/persistence/profile/`; validation is in `domain/preferenceDomains.ts`.
 */
import { sha256Hex, stableStringify } from '../../config/structuredLoader.js';
import type { WorkspaceContext } from '../../workspace/context.js';
import {
  activateRevision,
  activateRevisionIfChanged,
  insertPreferenceChangeAudit,
  insertPreferenceContext,
  insertPreferenceRevision,
  selectActivePreferenceRows,
  selectActiveRevisionsOfDomains,
  selectContextRevisions,
  selectLatestActivationEventId,
  selectNewestRevisionByHash,
  selectNextRevisionNumber,
  withProfileClient,
  type PreferenceChangeAuditInput,
  type ProfileClient,
  type ProfileDb,
} from '../../platform/persistence/profile/index.js';
import { LaneIntentPreferencesSchema, type LaneIntentPreferences } from './domain/laneIntentContracts.js';
import {
  requirePreferenceDomainValidator,
  validatedPreferenceDomains,
  type PreferenceDomain,
} from './domain/preferenceDomains.js';
import { PREFERENCE_ACTIVATION_TOOL } from './domain/preferenceActivationPlan.js';
import { Stage3WorkPreferencesSchema, type Stage3WorkPreferences } from './domain/stage3Contracts.js';

export interface ResolvedWorkspacePreferenceContext {
  readonly workspaceId: string;
  readonly userId: string;
  readonly contextId: string | null;
  readonly contextHash: string | null;
  readonly revisionsByDomain: Readonly<Record<string, string>>;
  readonly laneIntent: LaneIntentPreferences | null;
  readonly stage3: Stage3WorkPreferences | null;
}

export interface SaveWorkspacePreferenceRevisionInput {
  readonly preferenceDomain: PreferenceDomain;
  readonly schemaVersion: string;
  readonly preferenceValue: unknown;
  readonly activate?: boolean;
}

export interface SavedWorkspacePreferenceRevision {
  readonly revisionId: string;
  readonly revisionNumber: number;
  readonly preferenceHash: string;
  readonly activated: boolean;
}

function asJsonObject(value: unknown, domain: string): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch (error) {
      throw new Error(`Preference revision ${domain} contains invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new Error(`Preference revision ${domain} must contain a JSON object.`);
}

/** The hash that names a set of active revisions. A context stored under it pins exactly those revisions. */
export function preferenceContextHash(context: WorkspaceContext, revisionsByDomain: Readonly<Record<string, string>>): string {
  return sha256Hex(stableStringify({
    schema_version: 'workspace_preference_context_v1',
    workspace_id: context.workspaceId,
    user_id: context.userId,
    revisions: revisionsByDomain,
  }));
}

/**
 * Pins the user's active revisions of `preferenceDomains` (all active domains when omitted) as a stored context.
 * A stage passes the domains it reads, so a revision of a domain it does not read never changes its context.
 */
export async function resolveWorkspacePreferenceContext(
  db: ProfileDb,
  context: WorkspaceContext,
  preferenceDomains?: readonly string[],
): Promise<ResolvedWorkspacePreferenceContext> {
  return withProfileClient(db, async (client) => {
    const activeRows = await selectActivePreferenceRows(client, context);
    const allowedDomains = preferenceDomains ? new Set(preferenceDomains) : null;
    const rows = allowedDomains
      ? activeRows.filter((row) => allowedDomains.has(row.preference_domain))
      : activeRows;

    if (rows.length === 0) {
      return {
        workspaceId: context.workspaceId,
        userId: context.userId,
        contextId: null,
        contextHash: null,
        revisionsByDomain: {},
        laneIntent: null,
        stage3: null,
      };
    }

    const revisionsByDomain: Record<string, string> = {};
    let laneIntent: LaneIntentPreferences | null = null;
    let stage3: Stage3WorkPreferences | null = null;
    for (const row of rows) {
      const preferenceValue = asJsonObject(row.preference_value, row.preference_domain);
      revisionsByDomain[row.preference_domain] = row.revision_id;
      if (row.preference_domain === 'lane_intent') {
        laneIntent = LaneIntentPreferencesSchema.parse(preferenceValue);
      } else if (row.preference_domain === 'stage3') {
        stage3 = Stage3WorkPreferencesSchema.parse(preferenceValue);
      }
    }

    const contextHash = preferenceContextHash(context, revisionsByDomain);
    const contextId = await insertPreferenceContext(client, context, contextHash, revisionsByDomain);
    return { workspaceId: context.workspaceId, userId: context.userId, contextId, contextHash, revisionsByDomain, laneIntent, stage3 };
  });
}

/** The revision each domain of a stored context pinned: what a result citing the context was computed from. */
export async function readContextRevisions(db: ProfileDb, context: WorkspaceContext, contextId: string): Promise<Record<string, string>> {
  return withProfileClient(db, (client) => selectContextRevisions(client, context, contextId));
}

export async function saveWorkspacePreferenceRevision(
  client: ProfileClient,
  context: WorkspaceContext,
  input: SaveWorkspacePreferenceRevisionInput,
): Promise<SavedWorkspacePreferenceRevision> {
  const preferenceValue = asJsonObject(input.preferenceValue, input.preferenceDomain);
  requirePreferenceDomainValidator(input.preferenceDomain).parse(preferenceValue);
  const preferenceHash = sha256Hex(stableStringify(preferenceValue));

  const prior = await selectNewestRevisionByHash(client, context, input.preferenceDomain, preferenceHash);
  let revisionId = prior?.id;
  let revisionNumber = prior?.revision_number;

  if (!revisionId || revisionNumber === undefined) {
    revisionNumber = await selectNextRevisionNumber(client, context, input.preferenceDomain);
    if (revisionNumber === undefined) throw new Error('Could not allocate a preference revision number.');
    revisionId = await insertPreferenceRevision(client, context, {
      domain: input.preferenceDomain,
      revisionNumber,
      schemaVersion: input.schemaVersion,
      value: preferenceValue,
      preferenceHash,
    });
    if (!revisionId) throw new Error('Preference revision insert returned no ID.');
  }

  const activate = input.activate === true;
  if (activate) await activateRevisionIfChanged(client, context, input.preferenceDomain, revisionId);

  return { revisionId, revisionNumber, preferenceHash, activated: activate };
}

export interface ActivePreferenceRevision {
  readonly domain: PreferenceDomain;
  readonly revisionId: string;
  readonly revisionNumber: number;
  readonly preferenceHash: string;
  readonly value: Record<string, unknown>;
}

function jsonObject(value: unknown, label: string): Record<string, unknown> {
  const parsed = typeof value === 'string' ? JSON.parse(value) : value;
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${label} is not a JSON object.`);
  return parsed as Record<string, unknown>;
}

/** The active revisions of the domains that can be saved today. */
export async function readActivePreferenceRevisions(
  client: ProfileClient,
  context: WorkspaceContext,
  options: { forUpdate?: boolean } = {},
): Promise<Partial<Record<PreferenceDomain, ActivePreferenceRevision>>> {
  const rows = await selectActiveRevisionsOfDomains(client, context, validatedPreferenceDomains(), options);
  const out: Partial<Record<PreferenceDomain, ActivePreferenceRevision>> = {};
  for (const row of rows) {
    const domain = row.preference_domain as PreferenceDomain;
    out[domain] = {
      domain,
      revisionId: row.revision_id,
      revisionNumber: Number(row.revision_number),
      preferenceHash: row.preference_hash,
      value: jsonObject(row.preference_value, `Active ${row.preference_domain} revision`),
    };
  }
  return out;
}

/** Activates a stored revision during a rollback: rewrites the active row of the domain. */
export async function activateStoredRevision(
  client: ProfileClient,
  context: WorkspaceContext,
  domain: PreferenceDomain,
  revisionId: string,
): Promise<void> {
  await activateRevision(client, context, domain, revisionId);
}

export async function latestActivationEventId(
  client: ProfileClient,
  context: WorkspaceContext,
  domain: PreferenceDomain,
  revisionId: string,
): Promise<string> {
  const id = await selectLatestActivationEventId(client, context, domain, revisionId);
  if (!id) throw new Error(`Activation of ${domain} wrote no activation event; the transaction is rolled back.`);
  return id;
}

export async function insertChangeAudit(
  client: ProfileClient,
  context: WorkspaceContext,
  input: Omit<PreferenceChangeAuditInput, 'domain' | 'tool'> & { domain: PreferenceDomain },
): Promise<string> {
  return insertPreferenceChangeAudit(client, context, { ...input, tool: PREFERENCE_ACTIVATION_TOOL });
}

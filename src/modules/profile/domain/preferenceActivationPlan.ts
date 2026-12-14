/**
 * The pure part of the guarded preference activation: arguments, guards, selectors, proposals, diff, hash and
 * follow-ups. It reads no database, clock or environment (the caller passes the environment in). The command that
 * connects and applies is `../preferenceActivation.ts`.
 */
import { z } from 'zod';

import { sha256Hex, stableStringify } from '../../../config/structuredLoader.js';
import { type PreferenceDomain, requirePreferenceDomainValidator, validatedPreferenceDomains } from './preferenceDomains.js';
import { LaneIntentPreferencesSchema } from './laneIntentContracts.js';
import { STAGE3_SCHEMA_VERSION, Stage3WorkPreferencesSchema } from './stage3Contracts.js';

export const PREFERENCE_ACTIVATION_ENV_FLAG = 'PREFERENCES_PROD_ACTIVATION_ALLOWED';
export const PREFERENCE_ACTIVATION_TOOL = 'scripts/activate_workspace_preferences.ts';
export const PREFERENCE_ACTIVATION_DIFF_SCHEMA = 'workspace_preference_activation_diff_v1';
export const PREFERENCE_CHANGE_AUDIT_TABLE = 'workspace_user_preference_change_audit';


export type { PreferenceDomain };
/** Domains the activation command can read, diff and activate: the ones with a validator. */
export const DOMAINS: readonly PreferenceDomain[] = validatedPreferenceDomains();

/**
 * Top-level sections of `work_preferences.json` that form the stage3 package.
 * Same list as `scripts/seed_workspace_preferences.ts`; other top-level keys of
 * the file belong to other preference sources and are ignored here.
 */
export const STAGE3_FILE_SECTIONS = [
  'mobility',
  'employment_structure',
  'compensation',
  'freshness',
  'application_priority_weights',
  'company_stage_preferences',
  'market_opportunities',
  'research_geographies',
  'watchlist',
  'culture_priorities',
] as const;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

export type PreferenceActivationRefusalCode =
  | 'UNKNOWN_FLAG'
  | 'FLAG_VALUE_REQUIRED'
  | 'CONFLICTING_FLAGS'
  | 'APPLY_ENV_FLAG_MISSING'
  | 'CONFIRM_WORKSPACE_MISSING'
  | 'CONFIRM_WORKSPACE_MISMATCH'
  | 'EXPECT_DIFF_HASH_MISSING'
  | 'DIFF_HASH_MISMATCH'
  | 'OPERATOR_MISSING'
  | 'REASON_MISSING'
  | 'NOT_WORKSPACE_OWNER'
  | 'AUDIT_TABLE_MISSING'
  | 'PREFERENCES_FILE_UNREADABLE'
  | 'PREFERENCES_FILE_INVALID_JSON'
  | 'UNKNOWN_SELECTOR'
  | 'UNKNOWN_FIELD'
  | 'SELECTED_FIELD_MISSING_IN_FILE'
  | 'SCHEMA_VALIDATION_FAILED'
  | 'NO_CHANGE'
  | 'ROLLBACK_REVISION_NOT_FOUND'
  | 'ROLLBACK_REVISION_ALREADY_ACTIVE'
  | 'ENV_FILE_UNREADABLE'
  | 'TARGET_DATABASE_MISSING';

/** A refusal is an expected, operator-facing stop. Its message never contains preference values. */
export class PreferenceActivationRefusal extends Error {
  constructor(readonly code: PreferenceActivationRefusalCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'PreferenceActivationRefusal';
  }
}

// ============================================================================
// Arguments
// ============================================================================

export interface PreferenceActivationArgs {
  readonly file: string | null;
  /** The only env file the target database URL may come from (see resolveTargetDatabase). */
  readonly envFile: string | null;
  readonly only: readonly string[];
  readonly showValues: boolean;
  readonly apply: boolean;
  readonly confirmWorkspace: string | null;
  readonly expectDiffHash: string | null;
  readonly rollbackTo: string | null;
  readonly operator: string | null;
  readonly reason: string | null;
}

const VALUE_FLAGS = ['--file', '--env', '--only', '--confirm-workspace', '--expect-diff-hash', '--rollback-to', '--operator', '--reason'] as const;
const BOOLEAN_FLAGS = ['--apply', '--show-values'] as const;

export function parsePreferenceActivationArgs(argv: readonly string[]): PreferenceActivationArgs {
  const values = new Map<string, string[]>();
  const booleans = new Set<string>();
  for (const arg of argv) {
    const eq = arg.indexOf('=');
    const name = eq === -1 ? arg : arg.slice(0, eq);
    if ((BOOLEAN_FLAGS as readonly string[]).includes(name)) {
      if (eq !== -1) throw new PreferenceActivationRefusal('UNKNOWN_FLAG', `${name} takes no value.`);
      booleans.add(name);
      continue;
    }
    if ((VALUE_FLAGS as readonly string[]).includes(name)) {
      const value = eq === -1 ? '' : arg.slice(eq + 1).trim();
      if (!value) throw new PreferenceActivationRefusal('FLAG_VALUE_REQUIRED', `${name} requires a value written as ${name}=<value>.`);
      values.set(name, [...(values.get(name) ?? []), value]);
      continue;
    }
    throw new PreferenceActivationRefusal('UNKNOWN_FLAG', `Unknown argument ${name.startsWith('--') ? name : '(positional)'}.`);
  }
  const single = (name: string): string | null => {
    const list = values.get(name);
    if (!list) return null;
    if (list.length > 1) throw new PreferenceActivationRefusal('CONFLICTING_FLAGS', `${name} may be given only once.`);
    return list[0] ?? null;
  };
  const only = (values.get('--only') ?? [])
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter((value) => value.length > 0);
  const args: PreferenceActivationArgs = {
    file: single('--file'),
    envFile: single('--env'),
    only,
    showValues: booleans.has('--show-values'),
    apply: booleans.has('--apply'),
    confirmWorkspace: single('--confirm-workspace'),
    expectDiffHash: single('--expect-diff-hash'),
    rollbackTo: single('--rollback-to'),
    operator: single('--operator'),
    reason: single('--reason'),
  };
  if (args.rollbackTo && (args.file || args.only.length > 0)) {
    throw new PreferenceActivationRefusal('CONFLICTING_FLAGS', '--rollback-to re-activates a stored revision; it cannot be combined with --file or --only.');
  }
  if (args.rollbackTo && !UUID_PATTERN.test(args.rollbackTo)) {
    throw new PreferenceActivationRefusal('ROLLBACK_REVISION_NOT_FOUND', '--rollback-to must be a revision UUID.');
  }
  return args;
}

/** Guards checked before any database connection when --apply is set. */
export function assertApplyGuards(args: PreferenceActivationArgs, env: Readonly<Record<string, string | undefined>>): void {
  if (!args.apply) return;
  if (env[PREFERENCE_ACTIVATION_ENV_FLAG] !== 'true') {
    throw new PreferenceActivationRefusal('APPLY_ENV_FLAG_MISSING', `--apply requires the environment flag ${PREFERENCE_ACTIVATION_ENV_FLAG}=true.`);
  }
  if (!args.confirmWorkspace || !UUID_PATTERN.test(args.confirmWorkspace)) {
    throw new PreferenceActivationRefusal('CONFIRM_WORKSPACE_MISSING', '--apply requires --confirm-workspace=<workspace uuid printed by the dry run>.');
  }
  if (!args.expectDiffHash || !HASH_PATTERN.test(args.expectDiffHash)) {
    throw new PreferenceActivationRefusal('EXPECT_DIFF_HASH_MISSING', '--apply requires --expect-diff-hash=<64-character diff hash printed by the dry run>.');
  }
  if (!args.operator || args.operator.length > 120 || /[\r\n]/.test(args.operator)) {
    throw new PreferenceActivationRefusal('OPERATOR_MISSING', '--apply requires --operator=<who is running this> (one line, at most 120 characters).');
  }
  if (!args.reason || args.reason.length > 1000) {
    throw new PreferenceActivationRefusal('REASON_MISSING', '--apply requires --reason=<why> (at most 1000 characters; describe the change, do not paste preference values).');
  }
}

// ============================================================================
// Schema introspection
// ============================================================================

function unwrapSchema(schema: z.ZodTypeAny): z.ZodTypeAny {
  let current: z.ZodTypeAny = schema;
  for (let depth = 0; depth < 20; depth += 1) {
    if (current instanceof z.ZodOptional || current instanceof z.ZodNullable) {
      current = current.unwrap();
    } else if (current instanceof z.ZodDefault) {
      current = current._def.innerType;
    } else if (current instanceof z.ZodEffects) {
      current = current.innerType();
    } else {
      return current;
    }
  }
  return current;
}

function objectShape(schema: z.ZodTypeAny): Record<string, z.ZodTypeAny> | null {
  const inner = unwrapSchema(schema);
  return inner instanceof z.ZodObject ? (inner.shape as Record<string, z.ZodTypeAny>) : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Paths of object keys the schema does not declare. Zod objects strip such
 * keys during parse, so without this check a field the deployed code does not
 * know would be dropped silently instead of refused.
 */
export function findUnknownKeys(schema: z.ZodTypeAny, value: unknown, prefix = ''): string[] {
  const inner = unwrapSchema(schema);
  const out: string[] = [];
  if (inner instanceof z.ZodObject && isPlainObject(value)) {
    const shape = inner.shape as Record<string, z.ZodTypeAny>;
    for (const key of Object.keys(value).sort()) {
      const childPath = prefix ? `${prefix}.${key}` : key;
      const child = shape[key];
      if (!child) {
        out.push(childPath);
        continue;
      }
      out.push(...findUnknownKeys(child, value[key], childPath));
    }
  } else if (inner instanceof z.ZodArray && Array.isArray(value)) {
    const seen = new Set<string>();
    for (const item of value) {
      for (const found of findUnknownKeys(inner.element as z.ZodTypeAny, item, `${prefix}[]`)) {
        if (!seen.has(found)) {
          seen.add(found);
          out.push(found);
        }
      }
    }
  } else if (inner instanceof z.ZodRecord && isPlainObject(value)) {
    for (const key of Object.keys(value).sort()) {
      out.push(...findUnknownKeys(inner.valueSchema as z.ZodTypeAny, value[key], prefix ? `${prefix}.${key}` : key));
    }
  }
  return out;
}

function domainSchema(domain: PreferenceDomain): z.ZodTypeAny {
  return requirePreferenceDomainValidator(domain);
}

/**
 * Validate a full domain value against the deployed schema. Unknown fields and
 * schema failures are refused; the messages carry paths and Zod issue codes
 * only, because Zod messages can quote the rejected value.
 */
export function validatePreferenceDomainValue(domain: PreferenceDomain, value: unknown): Record<string, unknown> {
  if (!isPlainObject(value)) {
    throw new PreferenceActivationRefusal('SCHEMA_VALIDATION_FAILED', `${domain} must be a JSON object.`);
  }
  const unknown = findUnknownKeys(domainSchema(domain), value);
  if (unknown.length > 0) {
    throw new PreferenceActivationRefusal(
      'UNKNOWN_FIELD',
      `${domain} contains fields the current schema does not accept: ${unknown.map((field) => `${domain}.${field}`).join(', ')}. ` +
        'Deploy the code that defines them first (for mobility.onsite_exception_employers: PR #173), or limit the change with --only.',
    );
  }
  const parsed = domainSchema(domain).safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${domain}.${issue.path.map(String).join('.') || '(root)'} (${issue.code})`)
      .join(', ');
    throw new PreferenceActivationRefusal('SCHEMA_VALIDATION_FAILED', `${domain} does not match its schema: ${issues}.`);
  }
  return parsed.data as Record<string, unknown>;
}

// ============================================================================
// Selectors and proposals
// ============================================================================

export interface PreferenceSelector {
  readonly domain: PreferenceDomain;
  /** stage3: [section] or [section, field]; lane_intent: [] (whole package) or [key]. */
  readonly path: readonly string[];
  readonly label: string;
}

export function parsePreferenceSelector(raw: string): PreferenceSelector {
  const parts = raw.trim().split('.').filter((part) => part.length > 0);
  if (parts[0] === 'stage3') parts.shift();
  if (parts.length === 0) throw new PreferenceActivationRefusal('UNKNOWN_SELECTOR', 'Empty --only selector.');

  if (parts[0] === 'lane_intent') {
    const rest = parts.slice(1);
    if (rest.length > 1) throw new PreferenceActivationRefusal('UNKNOWN_SELECTOR', `Selector ${raw} is too deep; use lane_intent or lane_intent.<key>.`);
    const shape = objectShape(LaneIntentPreferencesSchema);
    if (rest[0] && (rest[0] === 'schema_version' || !shape?.[rest[0]])) {
      throw new PreferenceActivationRefusal('UNKNOWN_FIELD', `lane_intent.${rest[0]} is not a field of the current lane_intent schema.`);
    }
    return { domain: 'lane_intent', path: rest, label: ['lane_intent', ...rest].join('.') };
  }

  const [section, field, ...extra] = parts;
  if (extra.length > 0) throw new PreferenceActivationRefusal('UNKNOWN_SELECTOR', `Selector ${raw} is too deep; use <section> or <section>.<field>.`);
  if (!section || !(STAGE3_FILE_SECTIONS as readonly string[]).includes(section)) {
    throw new PreferenceActivationRefusal(
      'UNKNOWN_SELECTOR',
      `Unknown selector ${raw}. Use lane_intent[.<key>] or one of the stage3 sections ${STAGE3_FILE_SECTIONS.join(', ')} (optionally .<field>).`,
    );
  }
  if (field) {
    const sectionShape = objectShape(Stage3WorkPreferencesSchema.shape[section as keyof typeof Stage3WorkPreferencesSchema.shape]);
    if (!sectionShape) throw new PreferenceActivationRefusal('UNKNOWN_SELECTOR', `stage3.${section} is not an object; select the whole section.`);
    if (!sectionShape[field]) {
      throw new PreferenceActivationRefusal(
        'UNKNOWN_FIELD',
        `stage3.${section}.${field} is not accepted by the current stage3 schema ${STAGE3_SCHEMA_VERSION}. ` +
          (section === 'mobility' && field === 'onsite_exception_employers'
            ? 'It is added by PR #173; merge and deploy that first.'
            : 'Deploy the code that defines it first.'),
      );
    }
  }
  return { domain: 'stage3', path: field ? [section, field] : [section], label: ['stage3', section, ...(field ? [field] : [])].join('.') };
}

/** Without --only: every stage3 section present in the file, plus lane_intent when present. */
export function defaultPreferenceSelectors(file: Record<string, unknown>): PreferenceSelector[] {
  const selectors: PreferenceSelector[] = [];
  if (file.lane_intent !== undefined) selectors.push({ domain: 'lane_intent', path: [], label: 'lane_intent' });
  for (const section of STAGE3_FILE_SECTIONS) {
    if (file[section] !== undefined) selectors.push({ domain: 'stage3', path: [section], label: `stage3.${section}` });
  }
  return selectors;
}

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function fileValueFor(file: Record<string, unknown>, selector: PreferenceSelector): unknown {
  const keys = selector.domain === 'lane_intent' ? ['lane_intent', ...selector.path] : [...selector.path];
  let current: unknown = file;
  for (const key of keys) {
    if (!isPlainObject(current) || current[key] === undefined) return undefined;
    current = current[key];
  }
  return current;
}

/**
 * Build the proposed value of each selected domain: the active value with only
 * the selected sections or fields replaced from the preferences file.
 */
export function buildProposedDomainValues(
  file: Record<string, unknown>,
  selectors: readonly PreferenceSelector[],
  activeValues: Readonly<Partial<Record<PreferenceDomain, Record<string, unknown>>>>,
): Partial<Record<PreferenceDomain, Record<string, unknown>>> {
  const proposals: Partial<Record<PreferenceDomain, Record<string, unknown>>> = {};
  for (const selector of selectors) {
    const fromFile = fileValueFor(file, selector);
    if (fromFile === undefined) {
      throw new PreferenceActivationRefusal(
        'SELECTED_FIELD_MISSING_IN_FILE',
        `${selector.label} is not present in the preferences file. This command does not remove fields.`,
      );
    }
    if (selector.domain === 'lane_intent' && selector.path.length === 0) {
      if (!isPlainObject(fromFile)) throw new PreferenceActivationRefusal('SCHEMA_VALIDATION_FAILED', 'lane_intent must be a JSON object.');
      proposals.lane_intent = clone(fromFile);
      continue;
    }
    const base = proposals[selector.domain]
      ?? clone(activeValues[selector.domain])
      ?? (selector.domain === 'stage3' ? { schema_version: STAGE3_SCHEMA_VERSION } : {});
    let target: Record<string, unknown> = base;
    for (const key of selector.path.slice(0, -1)) {
      const next = target[key];
      if (next === undefined) target[key] = {};
      else if (!isPlainObject(next)) throw new PreferenceActivationRefusal('SCHEMA_VALIDATION_FAILED', `${selector.domain}.${key} is not an object in the active revision.`);
      target = target[key] as Record<string, unknown>;
    }
    const leaf = selector.path[selector.path.length - 1];
    if (leaf === undefined) throw new PreferenceActivationRefusal('UNKNOWN_SELECTOR', `Selector ${selector.label} selects nothing.`);
    target[leaf] = clone(fromFile);
    proposals[selector.domain] = base;
  }
  return proposals;
}

// ============================================================================
// Diff, hash and follow-up
// ============================================================================

export interface PreferenceDiffEntry {
  readonly path: string;
  readonly change: 'ADDED' | 'REMOVED' | 'CHANGED';
  readonly valueKind: 'list' | 'value' | 'object';
  readonly itemsAdded?: number;
  readonly itemsRemoved?: number;
  readonly reordered?: boolean;
  /** Only with --show-values. */
  readonly before?: unknown;
  readonly after?: unknown;
  readonly addedItems?: readonly unknown[];
  readonly removedItems?: readonly unknown[];
}

function multisetDifference(left: readonly unknown[], right: readonly unknown[]): unknown[] {
  const remaining = new Map<string, number>();
  for (const item of right) {
    const key = stableStringify(item);
    remaining.set(key, (remaining.get(key) ?? 0) + 1);
  }
  const out: unknown[] = [];
  for (const item of left) {
    const key = stableStringify(item);
    const count = remaining.get(key) ?? 0;
    if (count > 0) remaining.set(key, count - 1);
    else out.push(item);
  }
  return out;
}

function diffInto(before: unknown, after: unknown, at: string, showValues: boolean, out: PreferenceDiffEntry[]): void {
  if (stableStringify(before) === stableStringify(after)) return;
  const change: PreferenceDiffEntry['change'] = before === undefined ? 'ADDED' : after === undefined ? 'REMOVED' : 'CHANGED';

  if ((isPlainObject(before) || before === undefined) && (isPlainObject(after) || after === undefined)) {
    const left = (before ?? {}) as Record<string, unknown>;
    const right = (after ?? {}) as Record<string, unknown>;
    const startLength = out.length;
    for (const key of [...new Set([...Object.keys(left), ...Object.keys(right)])].sort()) {
      diffInto(left[key], right[key], `${at}.${key}`, showValues, out);
    }
    if (out.length === startLength) out.push({ path: at, change, valueKind: 'object' });
    return;
  }

  if (Array.isArray(before) || Array.isArray(after)) {
    const left = Array.isArray(before) ? before : [];
    const right = Array.isArray(after) ? after : [];
    const added = multisetDifference(right, left);
    const removed = multisetDifference(left, right);
    out.push({
      path: at,
      change,
      valueKind: 'list',
      itemsAdded: added.length,
      itemsRemoved: removed.length,
      ...(added.length === 0 && removed.length === 0 ? { reordered: true } : {}),
      ...(showValues ? { addedItems: added, removedItems: removed } : {}),
    });
    return;
  }

  out.push({ path: at, change, valueKind: 'value', ...(showValues ? { before, after } : {}) });
}

export function diffPreferenceValues(
  domain: PreferenceDomain,
  before: Record<string, unknown> | null,
  after: Record<string, unknown>,
  options: { showValues?: boolean } = {},
): PreferenceDiffEntry[] {
  const out: PreferenceDiffEntry[] = [];
  diffInto(before ?? undefined, after, domain, options.showValues === true, out);
  return out;
}

export function preferenceValueHash(value: Record<string, unknown>): string {
  // Same hash as saveWorkspacePreferenceRevision stores in preference_hash.
  return sha256Hex(stableStringify(value));
}

export interface DiffHashDomain {
  readonly domain: PreferenceDomain;
  readonly fromRevisionId: string | null;
  readonly fromPreferenceHash: string | null;
  readonly toPreferenceHash: string;
  readonly toRevisionId?: string | null;
}

/**
 * The diff hash binds the action, the target database (host, port, database
 * name and cluster system identifier), the workspace and user, the exact active
 * revision each domain starts from and the exact content it moves to. A
 * different file, a different selection, or another activation in between
 * all produce a different hash, so --apply runs only what was reviewed.
 */
export function computePreferenceDiffHash(input: {
  action: 'APPLY' | 'ROLLBACK';
  workspaceId: string;
  userId: string;
  database: TargetDatabaseIdentity;
  domains: readonly DiffHashDomain[];
}): string {
  return sha256Hex(stableStringify({
    schema: PREFERENCE_ACTIVATION_DIFF_SCHEMA,
    action: input.action,
    database: {
      host: input.database.host,
      port: input.database.port,
      database: input.database.database,
      system_identifier: input.database.systemIdentifier,
    },
    workspace_id: input.workspaceId,
    user_id: input.userId,
    domains: [...input.domains]
      .sort((a, b) => a.domain.localeCompare(b.domain))
      .map((domain) => ({
        domain: domain.domain,
        from_revision_id: domain.fromRevisionId,
        from_preference_hash: domain.fromPreferenceHash,
        to_preference_hash: domain.toPreferenceHash,
        to_revision_id: domain.toRevisionId ?? null,
      })),
  }));
}

export type FollowUpStage = 'HARD_GATE' | 'RECOMMENDATION' | 'APPLICATION_RANKING' | 'LANE_ROUTING';

export interface PreferenceFollowUp {
  readonly stage: FollowUpStage;
  readonly triggeredBy: readonly string[];
  readonly required: string;
}

/** Which deterministic stages read each preference path on main. */
const FOLLOW_UP_RULES: ReadonlyArray<{ prefix: string; stages: readonly FollowUpStage[] }> = [
  { prefix: 'stage3.mobility', stages: ['HARD_GATE', 'APPLICATION_RANKING'] },
  { prefix: 'stage3.watchlist', stages: ['HARD_GATE'] },
  { prefix: 'stage3.compensation', stages: ['HARD_GATE', 'RECOMMENDATION'] },
  { prefix: 'stage3.freshness', stages: ['RECOMMENDATION', 'APPLICATION_RANKING'] },
  { prefix: 'stage3.culture_priorities', stages: ['APPLICATION_RANKING'] },
  { prefix: 'stage3.application_priority_weights', stages: ['APPLICATION_RANKING'] },
  { prefix: 'lane_intent', stages: ['LANE_ROUTING', 'RECOMMENDATION'] },
];

const FOLLOW_UP_TEXT: Record<FollowUpStage, string> = {
  HARD_GATE:
    'New gate runs read the new stage3 revision at once, but stored gate decisions are not re-gated automatically. ' +
    'Re-gate the affected jobs from a reviewed dry run (scripts/replay_hard_gate_policy_2026_11.ts, or scripts/regate_job_ids.ts --ids-file for an explicit list; both come with PR #173).',
  RECOMMENDATION:
    'Stored recommendation decisions keep their pinned preference revision. They change only when DECIDE_RECOMMENDATION runs again for a job (after a re-gate, re-route or re-match).',
  APPLICATION_RANKING:
    'Application rankings are a materialized read model. Re-materialize them with scripts/materialize_application_rankings.ts after any re-gate.',
  LANE_ROUTING:
    'Route currency follows the lanes\' routing_content_hash, not lane_intent, so stored routes are not marked stale. Queued ROUTE_LANE tasks see a new preference context; re-route already-routed jobs explicitly (scripts/reroute_all_gate_pass.ts).',
};

export function describePreferenceFollowUps(entries: readonly PreferenceDiffEntry[]): PreferenceFollowUp[] {
  const byStage = new Map<FollowUpStage, Set<string>>();
  for (const entry of entries) {
    for (const rule of FOLLOW_UP_RULES) {
      if (entry.path === rule.prefix || entry.path.startsWith(`${rule.prefix}.`)) {
        for (const stage of rule.stages) {
          const set = byStage.get(stage) ?? new Set<string>();
          set.add(entry.path);
          byStage.set(stage, set);
        }
      }
    }
  }
  const order: FollowUpStage[] = ['HARD_GATE', 'LANE_ROUTING', 'RECOMMENDATION', 'APPLICATION_RANKING'];
  return order
    .filter((stage) => byStage.has(stage))
    .map((stage) => ({ stage, triggeredBy: [...(byStage.get(stage) ?? [])].sort(), required: FOLLOW_UP_TEXT[stage] }));
}


/** Which database a diff hash was computed against, so a hash from a dry run cannot be applied elsewhere. */
export interface TargetDatabaseIdentity {
  readonly host: string;
  readonly port: string;
  /** current_database() as reported by the server. */
  readonly database: string;
  /** pg_control_system().system_identifier, or null when the role cannot read it. */
  readonly systemIdentifier: string | null;
}

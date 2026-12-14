/**
 * Public file of the profile module's preference store: the only file other code may import.
 *
 * The store keeps one immutable revision per change of a preference domain and one active revision per domain
 * (ADR 0002). Each pipeline stage names the domains it reads, so a revision of a domain it does not read never makes
 * its stored results stale.
 */
export * from './domain/laneIntentContracts.js';
export * from './domain/stage3Contracts.js';
export {
  PREFERENCE_DOMAIN_NAMES,
  isPreferenceDomain,
  preferenceDomainValidator,
  requirePreferenceDomainValidator,
  validatedPreferenceDomains,
  type PreferenceDomain,
} from './domain/preferenceDomains.js';
export {
  PREFERENCE_READING_STAGES,
  STAGE_PREFERENCE_DOMAINS,
  isStaleForStage,
  staleDomainsForStage,
  type PreferenceReadingStage,
  type RevisionsByDomain,
} from './domain/stagePreferenceDomains.js';
export * from './domain/preferenceActivationPlan.js'; // includes TargetDatabaseIdentity
export {
  activateStoredRevision,
  insertChangeAudit,
  latestActivationEventId,
  preferenceContextHash,
  readActivePreferenceRevisions,
  readContextRevisions,
  resolveWorkspacePreferenceContext,
  saveWorkspacePreferenceRevision,
  type ActivePreferenceRevision,
  type ResolvedWorkspacePreferenceContext,
  type SaveWorkspacePreferenceRevisionInput,
  type SavedWorkspacePreferenceRevision,
} from './preferenceStore.js';

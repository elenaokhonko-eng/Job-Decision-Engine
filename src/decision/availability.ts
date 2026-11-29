/**
 * The one rule that says whether a posting is currently open.
 *
 * Pure: evidence and a date in, a state out. Nothing else in the codebase may work this out.
 * The database view `v_job_availability_current` (migration 114) states the same rule in SQL;
 * `availabilityParity.integration.test.ts` runs the same cases through both and fails on any
 * difference. Change one, change both.
 *
 *   CLOSED  : the source says the posting is closed. Nothing else.
 *   OPEN    : status OPEN, verified, the verification window has not run out, and no passed closing date.
 *   UNKNOWN : everything else, including OPEN whose window has run out. Unknown stays unknown:
 *             it is never turned into CLOSED here.
 *
 * A passed closing date is not a closure (owner decision). It makes the posting not current until a
 * re-check reads it: a re-check that confirms it open at or after the date supersedes the date.
 * Which closures are confirmed is stated only by the view (availability_confirmed_closed, migration 125).
 */
export type AvailabilityStatus = "OPEN" | "CLOSED" | "UNKNOWN";
export type AvailabilityState = "OPEN" | "CLOSED" | "UNKNOWN";

export interface AvailabilityEvidence {
  status: AvailabilityStatus | null;
  verifiedAt: Date | string | null;
  /** End of the verification window (job_versions.availability_recheck_at). */
  expiresAt: Date | string | null;
  /** Authoritative posting expiry date from the source, when there is one. */
  sourceExpiresAt?: Date | string | null;
  /** Latest re-check of this job version that confirmed the posting open (decision MARK_OPEN). */
  openReadAt?: Date | string | null;
}

export interface AvailabilityAssessment {
  state: AvailabilityState;
  /** True only for state OPEN. */
  current: boolean;
  /** The source closing date has passed and no re-check has confirmed the posting open since. */
  closingDatePassed: boolean;
}

function timeOf(value: Date | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const time = value instanceof Date ? value.getTime() : new Date(value).getTime();
  return Number.isNaN(time) ? null : time;
}

export function assessAvailability(evidence: AvailabilityEvidence, now: Date): AvailabilityAssessment {
  const nowMs = now.getTime();
  const sourceExpiry = timeOf(evidence.sourceExpiresAt);
  const openReadAt = timeOf(evidence.openReadAt);
  const closingDatePassed = sourceExpiry !== null && sourceExpiry <= nowMs
    && !(openReadAt !== null && openReadAt >= sourceExpiry);
  const verifiedAt = timeOf(evidence.verifiedAt);
  const expiresAt = timeOf(evidence.expiresAt);
  const current = evidence.status === "OPEN"
    && verifiedAt !== null
    && expiresAt !== null
    && expiresAt > nowMs
    && !closingDatePassed;
  const state: AvailabilityState = evidence.status === "CLOSED" ? "CLOSED" : current ? "OPEN" : "UNKNOWN";
  return { state, current, closingDatePassed };
}

/**
 * Posting age for the lists (ADR 0002 decision 12). Pure: the clock is passed in.
 *
 * Age counts from the later of the posting date and the repost date, else from first seen, and the basis is
 * always returned with the number. A repost date counts only when the source marked the date as a genuine
 * repost (`repostConfirmed`), as the freshness rule does. First seen is the earliest sighting of the job in
 * any version, so saving a job or importing it again never resets it (the caller reads that minimum).
 *
 * Posting age never rejects, holds or expires anything. Past the list age limit a job only moves from the top
 * lists and the apply-now list to the older-postings group, and a repost brings it back. The limit has no
 * default: with no value nothing moves, and the answer says so.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

export type PostingAgeBasis = "REPOSTED_AT" | "POSTED_AT" | "FIRST_SEEN" | "UNKNOWN";

export interface PostingAgeInput {
  readonly postedAt?: Date | string | null;
  readonly repostedAt?: Date | string | null;
  /** True when the source marked `repostedAt` as a genuine repost. */
  readonly repostConfirmed?: boolean;
  /** Earliest sighting of the job in any of its versions. */
  readonly firstSeenAt?: Date | string | null;
}

export interface PostingAge {
  readonly basis: PostingAgeBasis;
  readonly basisAt: string | null;
  readonly ageDays: number | null;
}

function usableDate(value: Date | string | null | undefined, asOf: Date): Date | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  // A date more than a day ahead of the assessment is not a usable date.
  if (parsed.getTime() > asOf.getTime() + DAY_MS) return null;
  return parsed;
}

export function resolvePostingAge(input: PostingAgeInput, asOf: Date): PostingAge {
  const posted = usableDate(input.postedAt, asOf);
  const reposted = input.repostConfirmed === true ? usableDate(input.repostedAt, asOf) : null;

  let basis: PostingAgeBasis = "UNKNOWN";
  let date: Date | null = null;
  if (posted && reposted) {
    [basis, date] = reposted.getTime() >= posted.getTime() ? ["REPOSTED_AT", reposted] : ["POSTED_AT", posted];
  } else if (reposted) {
    [basis, date] = ["REPOSTED_AT", reposted];
  } else if (posted) {
    [basis, date] = ["POSTED_AT", posted];
  } else {
    const firstSeen = usableDate(input.firstSeenAt, asOf);
    if (firstSeen) [basis, date] = ["FIRST_SEEN", firstSeen];
  }
  if (date === null) return { basis: "UNKNOWN", basisAt: null, ageDays: null };
  return {
    basis,
    basisAt: date.toISOString(),
    ageDays: Math.max(0, Math.floor((asOf.getTime() - date.getTime()) / DAY_MS)),
  };
}

export const LIST_AGE_LIMIT_NOT_SET_NOTICE = "list age limit not set";

export type ListAgeLimit =
  | { readonly status: "SET"; readonly days: number }
  | { readonly status: "NOT_SET"; readonly notice: typeof LIST_AGE_LIMIT_NOT_SET_NOTICE };

/**
 * The single place the limit is read. `activeLists` is the value of the active `lists` revision, or null when
 * there is none (the domain is not published yet, so every caller passes null today). No default is applied.
 * A value that is present but not a positive whole number is a configuration error, never a silent "not set".
 */
export function readListAgeLimit(activeLists: { readonly list_age_limit_days?: unknown } | null | undefined): ListAgeLimit {
  const value = activeLists?.list_age_limit_days;
  if (value === undefined || value === null) return { status: "NOT_SET", notice: LIST_AGE_LIMIT_NOT_SET_NOTICE };
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new RangeError("lists.list_age_limit_days must be a whole number of days, 1 or more.");
  }
  return { status: "SET", days: value };
}

export type ListPlacement = "LISTED" | "OLDER_POSTING" | "REMOVED_CLOSED";

/**
 * Where a job belongs. A closed availability re-check removes it from the apply-now list whatever its age.
 * An unknown age, or no limit, never moves a job.
 */
export function placeInList(input: {
  readonly age: PostingAge;
  readonly limit: ListAgeLimit;
  readonly availabilityStatus?: string | null;
}): ListPlacement {
  if (input.availabilityStatus === "CLOSED") return "REMOVED_CLOSED";
  if (input.limit.status === "NOT_SET" || input.age.ageDays === null) return "LISTED";
  return input.age.ageDays > input.limit.days ? "OLDER_POSTING" : "LISTED";
}

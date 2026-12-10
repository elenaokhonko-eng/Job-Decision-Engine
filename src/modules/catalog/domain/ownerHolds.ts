/**
 * Rules for the owner's list of jobs to protect from daily archiving (a USER_PRESERVE hold per job).
 * Pure: it reads no database, clock, file or environment. The list is the owner's private data; messages never echo it.
 */
export const OWNER_HOLD_TYPE = "USER_PRESERVE" as const;
export const DEFAULT_OWNER_HOLD_DAYS = 365;
export const MAX_OWNER_HOLD_DAYS = 730;
export const MAX_OWNER_HOLD_IDS = 5000;
export const MAX_OWNER_HOLD_REASON_LENGTH = 1000;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class OwnerHoldInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OwnerHoldInputError";
  }
}

export function isUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/** Reads the text of a JSON array of UUIDs. Refuses an empty list, a non-UUID entry and a duplicate. Returns lower case, sorted. */
export function parseJobIdList(text: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OwnerHoldInputError("The ids file is not valid JSON; it must be an array of job id strings.");
  }
  if (!Array.isArray(parsed)) throw new OwnerHoldInputError("The ids file must be a JSON array of job id strings.");
  if (parsed.length === 0) throw new OwnerHoldInputError("The ids file holds no ids; refusing an empty list.");
  if (parsed.length > MAX_OWNER_HOLD_IDS) {
    throw new OwnerHoldInputError(`The ids file holds more than ${MAX_OWNER_HOLD_IDS} ids.`);
  }
  const seen = new Set<string>();
  const ids: string[] = [];
  parsed.forEach((entry, index) => {
    if (typeof entry !== "string" || !UUID_PATTERN.test(entry.trim())) {
      throw new OwnerHoldInputError(`Entry ${index + 1} of the ids file is not a UUID string.`);
    }
    const id = entry.trim().toLowerCase();
    if (seen.has(id)) throw new OwnerHoldInputError(`Entry ${index + 1} of the ids file repeats an earlier id.`);
    seen.add(id);
    ids.push(id);
  });
  return ids.sort();
}

export function parseHoldReason(value: string | null | undefined): string {
  const reason = (value ?? "").trim();
  if (reason === "") throw new OwnerHoldInputError("--reason=<text> is required.");
  if (reason.length > MAX_OWNER_HOLD_REASON_LENGTH) {
    throw new OwnerHoldInputError(`--reason must be at most ${MAX_OWNER_HOLD_REASON_LENGTH} characters.`);
  }
  return reason;
}

export function parseHoldDays(value: string | null | undefined): number {
  if (value === null || value === undefined) return DEFAULT_OWNER_HOLD_DAYS;
  if (!/^\d+$/.test(value.trim())) throw new OwnerHoldInputError("--days must be a positive whole number.");
  const days = Number.parseInt(value.trim(), 10);
  if (days < 1 || days > MAX_OWNER_HOLD_DAYS) {
    throw new OwnerHoldInputError(`--days must be between 1 and ${MAX_OWNER_HOLD_DAYS}.`);
  }
  return days;
}

export type OwnerHoldAction = "CREATE_HOLD" | "SKIP_ALREADY_HELD" | "SKIP_ARCHIVED" | "UNKNOWN_ID";

export interface OwnerHoldFacts {
  readonly exists: boolean;
  readonly archived: boolean;
  readonly activeUserPreserveHold: boolean;
}

/** One job, one action. An unknown id is never skipped: the run refuses as a whole. */
export function decideOwnerHoldAction(facts: OwnerHoldFacts): OwnerHoldAction {
  if (!facts.exists) return "UNKNOWN_ID";
  if (facts.archived) return "SKIP_ARCHIVED";
  if (facts.activeUserPreserveHold) return "SKIP_ALREADY_HELD";
  return "CREATE_HOLD";
}

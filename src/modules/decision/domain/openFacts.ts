/**
 * What a job's gate decision could not confirm, in the words the review sheet shows. An unknown fact never leaves a job
 * out: it is named, and the rater judges from the posting text. A label states only the missing fact. Pure.
 */
const LABELS: Readonly<Record<string, string>> = {
  GATE_UNKNOWN_WORK_MODE: "work mode not confirmed",
  NEEDS_VERIFICATION_HIRING_TERRITORY: "hiring territory not confirmed",
  NEEDS_VERIFICATION_LOCATION_DETAIL: "location detail not confirmed",
  NEEDS_VERIFICATION_OFFICE_DAYS: "office days not confirmed",
  NEEDS_VERIFICATION_TRAVEL: "travel not confirmed",
  NEEDS_VERIFICATION_WORK_AUTHORIZATION: "work authorisation not confirmed",
};

/** For a code without a label of its own, or a decision that names none. The code itself is never shown. */
export const OTHER_UNCONFIRMED = "another condition not confirmed";

/** The marker every such decision carries beside the codes that say what is open. */
const MARKER = "NEEDS_VERIFICATION";

/** The labels for the codes of a job that needs verification, in a fixed order. */
export function unconfirmedLabels(codes: unknown): string[] {
  const named = (Array.isArray(codes) ? codes : [])
    .map((code) => String(code).trim())
    .filter((code) => code !== "" && code !== MARKER);
  const labels = new Set(named.map((code) => (Object.hasOwn(LABELS, code) ? LABELS[code]! : OTHER_UNCONFIRMED)));
  if (labels.size === 0) labels.add(OTHER_UNCONFIRMED);
  return [...labels].sort((a, b) => Number(a === OTHER_UNCONFIRMED) - Number(b === OTHER_UNCONFIRMED) || a.localeCompare(b));
}

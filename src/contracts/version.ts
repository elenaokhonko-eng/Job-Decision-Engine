import { z } from "zod";

export const SCHEMA_VERSION = "2.3.0" as const;
export const LEGACY_SCHEMA_VERSIONS = ["2.2.0", "2.0", "1.0.0"] as const;

const schemaVersions = [SCHEMA_VERSION, ...LEGACY_SCHEMA_VERSIONS] as const;

export const SchemaVersionSchema = z.enum(schemaVersions);
export type SchemaVersion = z.infer<typeof SchemaVersionSchema>;

// Version pins for persisted artifacts (kept central to avoid drift across stages).
// Gate-logic version, independent of the schema version. Bump it whenever gate
// semantics change so stored decisions can be selected by the logic that wrote them.
// 2026-11: on-site exceptions, Axis 1/2 rejects removed, title families as NON_TARGET_ROLE_FAMILY,
// precise travel/on-call/shift/location codes.
// 2026-11.2: foreign citizenship and government security-clearance requirements are
// WORK_AUTHORIZATION_INCOMPATIBLE with quoted evidence.
// 2026-11.3: workplace perk phrases are neutral work-mode evidence; for a
// Singapore-located job an explicit on-site statement overrides the assumed-hybrid default.
// 2026-11.4: a "Job Location:" / "Location:" header line fills an unknown structured location;
// "Work Type: Office Working" is full on-site; each gate verification names its own open fact;
// pre-sales / post-sales / customer-engagement role duties are GATE_HIGH_INTERACTION for any title.
// 2026-11.5: a pre-sales title ("Presales", "Pre-Sales", "Pre Sales") is GATE_HIGH_INTERACTION.
// 2026-11.6: no change to any decision rule. A version-change re-gate whose outcome is unchanged only stamps the audit row
// (runHardGates versionRefresh); flagNeedsVerification records a work-fact contradiction as NEEDS_VERIFICATION (hardGate.ts).
// 2026-11.7: owner decision 2026-11-25 (decision #213): a bare pre-sales / customer-engagement duty phrase or the keywords
// "sales engineering" / "presales" / "pre-sales" no longer reject; GATE_HIGH_INTERACTION needs explicit evidence (quota, sales
// target, commission-based pay, cold outbound duty, pre-sales or FDE title, interaction share over the cap). The phrase is a
// role-shape downrank (role_shape_v2).
// 2026-11.8: commission, OTE, quota and cold calling reject only as this role's main variable pay or explicit sales duty (customerFacingDuties.ts);
// generic option lists, commission opportunities, commission paid to others and other roles' commission no longer reject.
// 2026-11.9: the pronoun "us", export-control licence boilerplate, fair-chance hiring notices and an employer's own
// licence ("authorized by ...") no longer state a worker-territory restriction; a title family (DevOps, QA, ...) rejects
// only as the title's main role, not as a qualifier after a distinct role.
// 2026-11.10: office-day counts of four or more spelled in words ("four days in the office", "four to five days on-site")
// are judged by the same office-days rule and thresholds as digits (officeDayWords.ts); a weekly count that follows the office
// ("in the office four days a week", "work from office 5 days a week"), in digits or words, is judged by them too
// (officeFirstDays.ts, owner decision 2026-11-26). 11.9 is a separate change (PR #297).
// 2026-11.11: owner decision 2026-11-27: payments is neutral. A title about payments (payments, merchant acquiring,
// remittance, card issuing, credit cards, POS terminals, buy now pay later) is no longer GATE_OUT_OF_SCOPE_DOMAIN.
// "consumer lending" in a title still is.
// 2026-11.12: owner decision 2026-11-27: a stale posting is not a non-negotiable. The gate never rejects or holds a
// job for its posting age, whatever the freshness preference says (GATE_STALE_POSTING is no longer emitted).
// 2026-12.1: a listing label is not evidence (owner rule, copy rehearsal 2026-12-06). "(On-site)" in the listing location or a
// structured workplace type, with posting text that is silent on the work mode, is GATE_UNKNOWN_WORK_MODE (NEEDS_VERIFICATION)
// and the evidence names the label. A HARD_REJECT must hold a quote the posting itself contains (postingQuoteRule.ts); a rule
// that has only the engine's policy sentence becomes NEEDS_VERIFICATION. Null office days never give GATE_HIGH_OFFICE_DAYS.
// Hybrid with N stated office days is HYBRID with N days (no UNWORKABLE_LOCATION_MODEL). "Remote globally" opens the location
// rule beyond the US. No new reason code: GATE_UNKNOWN_WORK_MODE and NEEDS_VERIFICATION_LOCATION_DETAIL are reused.
// 2026-12.2: a residency rejection quotes its one sentence, never the whole posting (stage3PolicyEngine.ts evaluateMobilityMatch
// returns evidence_quote; hardGate.ts stores it). "Based in X" alone never rejects, on any posting: NEEDS_VERIFICATION_LOCATION_DETAIL.
// Only an explicit requirement ("must reside in", "must be based in", "only residents of", ...) rejects. No quotable sentence:
// NEEDS_VERIFICATION_HIRING_TERRITORY. The hold does not skip later deterministic rejections.
// 2026-12.3: every hard rejection stores the one posting sentence that triggered it (gateEvidenceQuote.ts narrowRejectEvidence, run
// after enforcePostingQuote): original case, at most 300 characters, verbatim. A title, employer-name or location trigger quotes that
// field line and says so. The employer exclusion and the compensation floor no longer store the whole description. A line the rule
// generated (a "Travel above N%" label) is dropped, or marked "Rule basis (not a posting sentence)" when no posting line exists.
// No status, code or fact changes; evidence_quotes stays a flat array.
export const GATE_VERSION = "gate-2026-12.3" as const;
export const PROFILE_SCHEMA_VERSION = SCHEMA_VERSION;


# 0002. One versioned user config, stored as preference domains

- Status: Accepted (approved by the owner on 2026-12-14 with six amendments, written in below)
- Date: 2026-12-14

## Context

A user's rules are spread over code, YAML, a private JSON file, database revisions and repository variables. Nobody can see them in one place, and a test cannot check that they agree. Facts, with paths:

- Hard-reject title families are regex arrays in code (`src/services/criteria.ts`), changed only by a code edit and a `GATE_VERSION` bump.
- Work-mode rules sit in four places that can disagree: code defaults (`src/pipeline/workabilityPolicy.ts`), the public policy file (`config/policies/workability.yml`), a mutable row in `workspace_user_preference_modes` that no preference context pins, and the `stage3` preference revision.
- The ranking design (`ranking_design_v1`, `src/modules/decision/domain/rankingDesign.ts`) is read only by an offline command (`src/app/reviewLists.ts`). Production ranking and the gate do not read it.
- Three version mechanisms (`GATE_VERSION`, `DECIDER_VERSION`, the lane `routing_content_hash`) are bumped by hand. More than 60 repository variables hold settings that no test validates.
- A revisioned, audited, per-user store already exists: `workspace_user_preference_revisions`, `_active_versions`, `_activation_events`, `_contexts` (migration 075, 108), owner `profile`. Gate, lane, decision and ranking rows already cite a context of it through `preference_context_id`, with a foreign key. Two domains use it today (`stage3`, `lane_intent`), and a guarded activation command exists (`src/policy/preferenceActivation.ts`).
- "Stale when the preference context changes" is only partly true. The gate compares `gate_version` and nothing else. Only `ROUTE_LANE` currentness compares a context, and it compares a hash over every active domain with a context the router stored over one domain, so the two cannot match once a second domain is active (`src/tasks/pipelineTaskCurrentness.ts`).
- Three vocabularies describe a lane: lane keys, role types with industries, and the lane-intent taxonomy. Two lane keys are functions and six are sectors.
- The AI evaluation switch is fail-closed and has no defaults (`src/platform/config/aiWorkConfig.ts`, `docs/architecture.md`). Model routes live in a registry (`model_routes`, migration 029).
- Posting age must never reject a job. One stored freshness setting still accepts a reject value (it is no longer read by the gate, but stored revisions keep it), and the stored `job_age_days` is written once with `COALESCE` and never refreshed.

AGENTS.md invariants 1, 3, 4, 5 and 11 must keep holding.

## Decision

Keep one authoring document per user, `user_config` (schema `user_config_v1`), and publish it into the existing preference store. Do not add a table, a table owner or a second approval mechanism.

1. **Storage.** The file is not stored as one blob. Publishing splits it into one preference domain per section and writes one immutable revision per changed domain. The existing domain `lane_intent` keeps its name and schema; the existing domain `stage3` keeps its name and field shapes for its gate side (below). New domains cover stage3 ranking, work mode, work-mode ranking, work rules, title rules, roles, sectors, lists, AI budget, sources and schedule. The user edits one `work_mode` section in the file; publishing splits it into `work_mode` (the fields the gate reads) and `work_mode_ranking` (the fields only ranking reads), so a ranking-only edit provably re-gates nothing. `preference_order` is ranking only; of the work-mode fields, only `accepted_modes` can reject a job. `stage3` follows the same pattern: the user edits one `stage3` section; publishing splits it into `stage3` (the fields the gate and the decider read: pay floors and the rest of `compensation`, and the employer `watchlist`, which holds `excluded_operating_models`) and `stage3_ranking` (the fields only ranking reads: `application_priority_weights`, `culture_priorities`, `employment_structure` (`structure_ranking`, `stability_ranking`), `company_stage_preferences`, `market_opportunities`, `research_geographies`). Each field sits on one side only, so a ranking-only edit re-gates nothing. The owner of every table stays `profile`. Secrets, tokens and connection strings never enter a domain; the schema has no field that can hold one.
2. **Per-domain currentness comes first.** Each stage declares the domains it reads, as a constant. A stored result is stale when, for any domain in its stage's list, the revision its context pinned differs from the active revision. The lane currentness check is fixed to use the router's own domains before any new domain is activated. A stored result with no revision for a newly added domain is not treated as stale until the first approved publish. Domains no stage lists (lists, AI budget, sources, schedule) never make a result stale.
3. **Field map and reuse.** No existing field is renamed unless its shape or meaning changes (a cap becomes a set, free-text places become ISO 3166-1 alpha-2 codes). The existing `stage3` field shapes (split across `stage3` and `stage3_ranking` by decision 1, no field renamed), the work-preferences sections and `ranking_design_v1` are reused; neither stage3 domain gets a new field: the list age limit lives in `lists` (decision 12), because `stage3` is read by the gate and a limit edit there would mark every live job stale. The information-only `freshness.max_posting_age_days` is dropped by the converter; one number, the list limit, also sets the STALE label and the readiness freshness check. A field with no production reader is kept so stored revisions parse, and is shown as having no effect until a reader exists.
4. **Lanes are function times sector.** Enabled lanes are not a stored field. A pure function derives them from role types and sectors, using a function mapping and a sector key that live in the engine's lane files. `lane_intent` stays a domain. `lane_intent.lane_weights` is optional: when the file leaves it out, each enabled lane gets the engine's default weight from the lane files; when the file gives weights, they must match the derived set. Publishing stores the resolved weights, so leaving them out does not change the stored revision. Lane keywords and thresholds stay engine content.
5. **AI settings.** `ai.models` is published to the model-route registry (owner `llm`). The AI evaluation switch, its cut-off and its score policy are not config fields. They stay environment settings read by `readAiWorkSettings`, fail-closed. A config cannot open AI evaluation. A daily evaluation cap, a per-pass cap for requirement extraction and a total embedding cap are config fields (`ai_budget`); a cap can only lower what the switch allows. The daily evaluation cap sits beside the per-run limit in the lane files (`maximum_ai_interpretations_per_run`); the lower of the two applies. The enqueuer counts the day's evaluations against the cap, and a job over it becomes an `evaluation_budget_deferrals` row with a new reason code, never a rejection (invariant 5). AI evaluation is meant to run automatically after the ranking redesign is signed off, under the daily cap; the owner opens the switch then, not the config. The step that does it is its own pull request in the order: once role-type ranking (PR 8) is live, a workflow change, with release-security review, passes the AI evaluation switch on under the daily cap.
6. **Publish is one transaction.** One command writes every changed domain and every changed model route in one transaction, under an advisory lock, and commits only after checking that each active revision is the reviewed one. It requires the expected active context hash from the preview and refuses if that moved. Unchanged content is a successful no-op. Rollback to an earlier revision per domain exists. Publishing writes no job state. Re-gating happens only through the existing capped seeds. A transaction-free variant of the model-route activation is added so it can join the transaction.
7. **Preview is read-only.** It runs in a read-only transaction behind a SELECT-only statement guard, in memory. It does not resolve contexts (that inserts rows), does not save revisions and does not simulate tasks. It reports domains and routes changed, field paths changed (never values by default), and live jobs per refresh arm by reason code, never by title or employer.
8. **Owner approval.** A publish becomes active only after the owner has seen a preview with counts and approved exactly that preview (diff hash and context hash). Operator, reason, environment flag and owner-membership checks stay.
9. **Caps.** A re-gate runs at about 200 jobs per pass, plus a total embedding cap. Every refresh keeps its per-run cap. Reconciler checks tolerate a refresh in progress.
10. **Fixed engine rules, not settings.** No config value can change these, and a test asserts it: an unknown work mode never rejects (it needs verification); a listing label alone is not evidence; unstated office days never reject; a location that cannot be normalised is unknown, not foreign; posting age never rejects. The stored reject value of the old freshness setting is retired and fails validation.
11. **Gate hard rules, with evidence.** Deterministic hard rules live in `title_rules`, not in code, and each rejection stores the quoted title or posting sentence and the rule id. The rules are: roles on the never-list (the phrase list is shared with the role types and read by both, so there is one list), consulting or client-facing architecture (needs evidence beyond the title: the employer is in the consulting list or a quotable client-facing sentence), and plainly infrastructure titles. A title outside every lane is not a rejecting rule: no lane means `UNMATCHED`, never a rejection. Staffing agencies stay an excluded operating model in `stage3` (`watchlist.excluded_operating_models`). Every rule carries examples that must reject and keep as written. A plain cloud-architect title is not rejected, never counts in favour and ranks low. Where a title or posting does not establish the fact, nothing rejects and the job ranks lower. A job for which the router finds no lane is `UNMATCHED`, not `HARD_REJECTED`. Leaving a role out of lists is a separate effect (a role type with status `NEVER`) and never rejects. Each rule has two optional fields: `requires`, the evidence the rule needs beyond the title (a consulting-list employer, a quotable client-facing sentence); without it the rule does not reject and the job ranks lower; and `unless`, a qualifier that keeps the job (for example an AI or ML role word). Multi-word, unambiguous never-list phrases reject with a quote; broad single words (security, support, infrastructure, sales) carry an `unless` qualifier or stay list-only, decided by the preview's count per phrase. A test holds the known off-target jobs from the owner's 12 Dec review (kept as a private fixture; the public test uses invented titles of the same families, such as an ERP consultant, an interpreter and a therapist): each must end rejected, unmatched or outside the top 20.

    **Built-in title exclusions (v1).** The two regex lists in `src/services/criteria.ts` (`GLOBAL_TITLE_EXCLUSIONS`, 11 patterns; `NON_TECHNICAL_FUNCTION_TITLES`, 9 patterns) stay in code for v1. Each is marked universal (outside every lane function: 10 patterns) or owner's preference (a role another user of the same lanes could want: legal practice, QA and testing, neuroscience and wet lab, non-AI postdocs, professorships, data infrastructure, designers, DevOps/SRE/security engineering, support engineering; 10 patterns, plus the pre-sales and forward-deployed title rules). The preview lists every built-in exclusion and how many jobs each removed. The universal patterns are named function families matched with a quoted title, not a test for "no lane". Moving the owner's-preference exclusions into `title_rules` is a blocking item for the fork release: no fork ships while a preference of this owner is a code constant. Two more fork-release blockers: a plain user-facing name for `stage3` and `stage3_ranking` (the internal names stay), and a currency on every pay floor.
12. **Ageing and freshness.** Age counts from the later of posting date and repost date, else from first seen, with the basis shown. Saving or re-importing a job does not reset it. Lists compute age at read time. Past a configured age limit a job leaves the top lists and apply-now list and moves to an older-postings group, and returns on a repost. A closed availability re-check removes a job from apply-now whatever its age. Freshness counts in the order of the top lists with one config weight (`application_priority_weights.freshness_pct`), which uses the same age basis. The limit (`lists.list_age_limit_days`) has no default and is set by the user; the wizard has a screen for it. The owner's value is 45 days. It is in `lists`, which no stage reads for currentness, so changing it re-gates nothing.
13. **Quoted requirement extraction is a later phase.** The pipeline may later run quoted extraction on complete postings under `ai_budget` caps (daily budget, per-pass cap, embedding total cap), behind its own plan with worked examples. It is advisory input to matching and ranking, never a gate.
14. **Location.** Locations use ISO 3166-1 alpha-2 codes. Office days are an accepted set, not a maximum. Posting locations are normalised by a deterministic, versioned, network-free step; a name it cannot resolve gives no code.

15. **The pipeline design the config serves.** One source of truth read by every stage: (a) the gate applies the hard rules of decision 11 before any scoring or AI; (b) a job is classified into a role type (in the user's priority order) and a sector lane; (c) competencies are scored against the user's profile facts within the lane, with definitions kept as engine lane content (no config field); (d) the lists show the top jobs per role type and an overall top list in role-type priority order, and each top list orders by confidence first, then score, so a thin posting cannot outrank a fully described one; confidence is an ordering key, never a score penalty and never a gate; (e) the offline ranking-design file stops being a second source and is removed once the database holds the classification; (f) AI evaluation follows decision 5.

Section schemas live in the module that reads them, as pure code in `domain/`. The preference store moves into a `profile` module with its repository under `src/platform/persistence/profile/`. A composition function under `src/app/` validates every section and calls it. Validation runs at publish. A missing or invalid active revision at run time is a configuration error and a non-zero exit, never a career rejection.

## Consequences

Easier:

- A gate, lane, decision or ranking row already names the exact revision of each domain that decided it. No new column is needed.
- Rollback, audit and a guarded activation command already exist and extend to all domains.
- A change to schedule, sources, lists or AI budget re-gates nothing.
- A fork starts from an example file with invented values.
- Fork-release blocker: the owner's-preference title exclusions move from `criteria.ts` into `title_rules` first (decision 11).

Harder:

- Lane currentness must be fixed before a third domain is activated.
- Domain names are hard-coded in two places and must become a registry of domains and validators. The preference code sits in legacy `src/policy/` and moves into the new `profile` module, so `src/policy/preferenceActivation.ts` shrinks.
- Moving work mode off the mutable modes row changes the API that writes it and needs its own review.
- A range-only edit to a mixed domain looks like a gate change unless the preview classifies fields by effect (gate or rank).
- A typo can stop a run, so validation at publish carries the load.
- Making the old freshness reject value fail validation means the converter must drop it from existing revisions; no gate outcome changes, because the gate no longer reads it.

Cost: a series of small pull requests. The first is this record. Order: this record; pure schemas and the example file; the converter; per-domain currentness and the `profile` module; publish and preview; gate rules (decision 11) with parity tests; work mode and location; the infrastructure-title rule; derived lanes; role-type classification, lists and requirement extraction (decisions 13, 15); once that is live, a workflow change with release-security review that passes the AI evaluation switch on under the daily cap (decision 5); ageing and the freshness screen (decision 12, small and gate-adjacent, so it may go before the ranking pull request); model-route publish; sources and schedule; retirement of the old sources. Pull requests that touch the gate carry parity tests against the code-driven gate and a preview the owner approves. `docs/architecture.md` (sections on modules, tables, stages and states) changes in the same pull requests.

## Alternatives considered

- **Keep the sources and document them.** Drift continues and nothing checks agreement.
- **One file read from disk at run time.** Runners have no `private/` folder, and nothing records which config decided a job.
- **One table of typed columns.** Every new rule needs a migration.
- **One JSON document in `config_revisions`.** That table is workspace-wide, not per user, and no gate, lane, decision or ranking row cites it. It would need new columns on four tables and a second approval mechanism beside the existing audit.
- **One JSON document as a single new preference domain.** Any change in any section changes the only revision, so every stage looks stale. Per-domain currentness is the point.
- **An external config or feature-flag service.** ADR 0001 keeps one program and one database.
- **A stored list of enabled lanes.** It adds a fourth vocabulary beside lane keys, role types and the lane-intent taxonomy, and can disagree with them.
- **Putting the AI switch in the config.** The switch is fail-closed with no defaults on purpose. A config value must not be able to open it.
- **Free-text countries, or a geocoding service, for locations.** Free text cannot be matched reliably, and a service puts a network call in the gate path. A vendored ISO list plus an alias table was chosen.
- **A preview that simulates tasks or resolves contexts.** Both write rows. The preview must be provably write-free.

## Owner answers (2026-12-14)

Numbers refer to section 9 of the plan.

- 9.2 Lane keywords and thresholds stay engine-owned.
- 9.3 One config per workspace user.
- 9.6 Role-type ranking is built now, after the currentness, publish and gate-rule pull requests.
- 9.7 Desktop scheduling is decided after validation (a schedule domain is the likely choice).
- 9.8 The deny-list stays in code for v1, with the inventory, preview counts and fork-release blocker of decision 11.
- 9.9 Split in storage (`work_mode_ranking`), one `work_mode` section in the file (decision 1).
- 9.10 Superseded by amendment 4 at approval: `stage3` is split in storage into `stage3` and `stage3_ranking`, one section in the file (decision 1); the list age limit moves to `lists` (decisions 3 and 12).
- 9.11 The wizard launches the engine after the first publish.
- 9.12 45 days; first-seen date when the posting has no date; in `lists`.
- 9.13 One number (decision 3).
- 9.14 Not every phrase is a hard reject; `unless` and list-only for broad words (decision 11).
- 9.15 Confirmed: no quotable evidence ranks lower and never rejects (`requires`, decision 11).
- 9.16 `UNMATCHED` is enough for router gaps, with the off-target test of decision 11.
- 9.17 The daily cap sits beside the per-run limit; the lower applies (decision 5). Starting value: proposed to the owner with its cost.

## Owner approval and amendments (2026-12-14)

Approved subject to six amendments, now written into decisions 1, 3, 4, 5, 11 and 15: (1) no lane is `UNMATCHED`, never a rejection; (2) lists order by confidence first, then score; (3) a separate AI-switch workflow step after PR 8, with release-security review; (4) `stage3` stored as two domains from one file section (the gate side holds every field the gate reads, not only the pay floor: see decision 1); (5) `lane_weights` optional with engine defaults; (6) two fork-release blockers: a plain name for `stage3`, a currency for pay floors.

## Open questions

- The starting value of `ai_budget.evaluation.daily_cap`.

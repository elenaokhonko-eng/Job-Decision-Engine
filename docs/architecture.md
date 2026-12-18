# Architecture

This document says how Job Decision Engine is structured, which part owns what, and what each part may touch. It has two halves:

- **Target architecture** (sections 2 to 8). Binding for every new file and every file that is moved. Most rules are checked by a test, so breaking one fails the build.
- **As built** (sections 9 to 15). The pipeline, states and entry points as they are, where the code lives today, the known violations, and the order in which they are removed.

The document is kept true by `src/tests/architecture/`. If a lane, pipeline stage, job state, table or rule changes in the code and not here, the test fails. See [Keeping this document true](#16-keeping-this-document-true).

Related documents: [`AGENTS.md`](../AGENTS.md) (operating contract and invariants), [`.agents/DATA-FLOW-CONTRACT.md`](../.agents/DATA-FLOW-CONTRACT.md) (what each boundary must prove), [`docs/data-contracts.md`](data-contracts.md) (runtime schemas and gate codes), [`docs/adr/`](adr/README.md) (decision records), [`docs/delivery-plan.md`](delivery-plan.md) (who is building what now), [`docs/architecture-review-2026-11-19.md`](architecture-review-2026-11-19.md) (the review behind this design).

## 1. What the system does

A posting is discovered, stored as evidence, checked by fixed rules, matched against the owner's profile, and given a decision. A model then adds an advisory evaluation to the short list. The owner reads the result, prepares documents and records the application.

```mermaid
flowchart TD
  S["Sources: email alerts, employer boards,<br/>saved-job imports, manual entry"] --> O["Raw observations"]
  O --> F["Full posting fetched"]
  F --> N["Canonical job and immutable job version"]
  N --> R["Requirements extracted"]
  R --> G{"Hard gates"}
  G -->|"hard reject, or blocked on verification"| D
  G -->|"pass, or only an open workability fact"| E["Embeddings published"]
  E --> L{"Lane routing"}
  L -->|"no lane fits"| X["Unmatched: stops here"]
  L -->|"lane found"| M["Requirements matched to profile evidence"]
  M --> D["Deterministic decision:<br/>PRIORITY, REVIEW, TRACK or SKIP"]
  D -->|"eligible PRIORITY or REVIEW"| Q["AI evaluation (advisory)"]
  D --> K["Ranking: Top 10 Ready"]
  Q --> V["Read models (views)"]
  K --> V
  V --> U["Streamlit workspace and HTTP API"]
  U --> W["Documents and application tracker"]
```

Fixed rules decide. The model never sets a gate, a score or an outcome ([`AGENTS.md`](../AGENTS.md), invariant 11).

## 2. Principles

1. **One job per part.** Finding postings, storing them, extracting requirements, applying policy, matching, deciding, evaluating with a model, writing documents and tracking applications are separate modules.
2. **One owner per fact.** Every table has exactly one owning module. Only the owner writes it.
3. **One door per part.** Other code reaches a module through one public file and nothing else.
4. **Rules are pure.** A gate, a lane rule, a score and a decision are functions of their inputs. They read no database, no clock and no environment, so they run in a unit test with no setup.
5. **Results carry their inputs.** Every stored result names the job version, profile version and policy version it was computed from, so it can be recomputed and compared.
6. **The model is a tool, not an actor.** Model calls go through one gateway that knows nothing about jobs and cannot reach the database. Model output is validated, stored as advice, and never changes a decision.
7. **Failures are not rejections.** A timeout, a parser error or a provider error leaves a job waiting or in support, never rejected.
8. **Posting text is untrusted.** It is cleaned before a model sees it and escaped before a person sees it.

The design is a modular monolith: one program and one database, with firm walls inside. Separate services would add network calls and deployments that a single-owner tool does not need. The decision is recorded in [ADR 0001](adr/0001-modular-monolith-with-enforced-boundaries.md).

## 3. Layers

```mermaid
flowchart TD
  I["Interfaces<br/>scripts/, src/interfaces/, Streamlit, desktop"] --> A["Composition root<br/>src/app/"]
  A --> M["Domain modules<br/>src/modules/&lt;name&gt;/"]
  M --> P["Platform<br/>src/platform/&lt;part&gt;/"]
  P --> C["Contracts<br/>src/contracts/"]
  I --> M
  M --> C
  I -.->|"read-only, views only"| DB[("PostgreSQL")]
  P --> DB
```

| Layer | Folder | Holds | May import |
|---|---|---|---|
| Interfaces | `scripts/`, `src/interfaces/`, `streamlit_*.py`, `desktop/` | Commands, scheduled entry points, HTTP routes, user interface. Parse input, call one module function, present the result. No rules and no SQL. | Composition root, module public files, platform public files, contracts |
| Composition root | `src/app/` | Wiring only: builds the database pool, the model gateway and the repositories, registers each module's task handlers with the queue. | Everything below |
| Domain modules | `src/modules/<name>/` | The rules and use cases of one job. | Earlier modules (public file only), platform public files, own repository, contracts |
| Platform | `src/platform/<part>/` | Technical services with no job rules. | Other platform parts (public file only), contracts |
| Contracts | `src/contracts/` | Shared types and runtime schemas. | Nothing |

Imports point downward only. Nothing imports upward, and nothing imports sideways except through a public file.

The platform cannot import a module, so the queue cannot name a stage. The composition root registers each module's handler against its task type. That keeps the queue generic and the stage logic inside its module.

## 4. Domain modules

Modules are listed in dependency order. A module may import only the modules above it in this table.

| # | Module | Its one job | Owns (main tables) | Code today |
|---|---|---|---|---|
| 1 | `sourcing` | Find postings and fetch their content | `raw_email_alerts`, `raw_job_observations`, `source_*`, `searchapi_*`, `employer_board_resolutions` | `src/ingestion/`, `src/services/gmail.ts`, `src/services/adapters/` |
| 2 | `catalog` | Hold the canonical job, its versions, confirmed facts and archive state | `canonical_jobs`, `job_versions`, `job_confirmed_facts`, `job_archive_*`, `verification_questions` | `src/pipeline/normalize.ts`, `src/services/jobArchive.ts`, `src/services/jobConfirmedFactService.ts` |
| 3 | `requirements` | Extract what a posting asks for, with quotes | `job_requirements`, `requirement_sets`, `requirement_extraction_runs`, `taxonomy_concepts` | `src/pipeline/requirementsExtractor.ts`, `src/requirements/` |
| 4 | `profile` | Hold the owner's facts, evidence, credentials and preferences | `profile_*`, `candidate_profiles`, `evidence_sources`, `workspace_user_preference_*` | `src/profile/`, `src/modules/profile/` (the preference store) |
| 5 | `policy` | Apply the fixed rules: hard gates and lane routing | `gate_decisions`, `lane_decisions`, `lane_*`, `workspace_policy_snapshots` | `src/pipeline/hardGate.ts`, `src/services/criteria.ts`, `src/pipeline/laneRouter.ts`, `src/lanes/`, `src/policy/` |
| 6 | `matching` | Match requirements to profile evidence | `match_runs`, `requirement_evidence_matches`, `embedding_*`, `semantic_embeddings` | `src/pipeline/deterministicMatcher.ts`, `src/embeddings/`, `src/modules/matching/` |
| 7 | `decision` | Turn gates, lane and match into an outcome and a rank | `deterministic_decisions`, `job_ranking_snapshots`, `job_rematch_waits`, `ranking_policies` | `src/pipeline/recommendationDecider.ts`, `src/services/applicationRankingMaterializer.ts` |
| 8 | `evaluation` | Queue and run the advisory model evaluation | `evaluation_queue`, `ai_evaluations`, `evaluation_attempts`, `evaluation_budget_deferrals` | `src/pipeline/explanationQueueEnqueuer.ts`, `scripts/evaluate_queue.ts`, part of `src/services/agent.ts` |
| 9 | `documents` | Generate CVs and cover letters from verified evidence | `document_*`, `manual_application_*`, `manual_evidence_pairings` | `src/documents/`, `src/services/renderers/` |
| 10 | `applications` | Record applications and their status history | `application_records`, `application_events`, `application_document_selections` | `src/api/v2/router.ts`, `src/documents/` |

The full table list is in [`src/architecture/table-ownership.json`](../src/architecture/table-ownership.json).

### Inside a module

```text
src/modules/<name>/
  index.ts     the public file: the only file other code may import
  domain/      pure rules and types: no database, model, clock or environment
  handlers/    use cases: load inputs through the repository, call domain code, save the result

src/platform/persistence/<name>/
  index.ts     the module's repository: every SQL statement that touches the module's tables
```

A handler receives what it needs as arguments: the repository, the model gateway, the clock, the configuration. It does not build them and does not read `process.env`. That is what lets the same handler run in production, in a replay against a database copy, and in a test.

A public file exports functions and types. It does not export the repository, a database client or a SQL string.

## 5. Platform parts

| Part | Folder | Does | Must never |
|---|---|---|---|
| `config` | `src/platform/config/` | One typed loader for settings, model IDs and prices; validates at start | Be bypassed with `process.env` in a module |
| `observability` | `src/platform/observability/` | Structured logs, run reports, counters | Log posting text, profile data or connection strings |
| `security` | `src/platform/security/` | Workspace identity, text cleaning, bounded and public-safe errors, the LinkedIn and email click-tracking request guards | Hold job rules |
| `persistence` | `src/platform/persistence/` | The database pool, transactions, and one repository folder per owner | Export a general query function to modules |
| `llm` | `src/platform/llm/` | The model gateway: typed request in, validated result and usage out; retries, fallback, budgets | Import the database driver, a repository or a module |
| `prompts` | `src/platform/prompts/` | Prompts with an id, a version and an output schema | Be assembled inline in a module |
| `orchestration` | `src/platform/orchestration/` | The task queue: claim, lease, retry, dead-letter | Know what a stage means or read a module's tables |

The owner of platform tables is the part itself: `orchestration` owns `pipeline_*`, `llm` owns `model_route*`, `config` owns `config_*`, `security` owns `workspaces` and the workspace user tables.

## 6. Boundary rules

Each rule has an id. The check reports a violation as `RULE|subject|detail`.

### Rules for the target layout

These apply to every file under `src/modules/`, `src/platform/`, `src/interfaces/` and `src/app/`. There is no baseline for them: a violation always fails.

| Rule | Meaning | Why |
|---|---|---|
| B1 | Imports point downward: interfaces, modules, platform, contracts. | A lower layer that knows an upper one cannot be reused or tested alone. |
| B2 | Another module or platform part is reached only through its `index.ts`. | A part can change inside without breaking its users. |
| B3 | A module imports only modules that come before it in the order of section 4. | No cycles. Evaluation can read a decision; a decision can never depend on an evaluation. |
| B4 | Code in a module's `domain/` folder is pure: it imports no database, model, network or file package, and reads neither `process.env` nor the clock. | Rules can be tested and replayed exactly. |
| B5 | The model gateway never imports the database driver or persistence. | A model call cannot read or change stored data. |
| B6 | Only `src/platform/persistence/` imports the database driver. | There is one place to look for every query. |
| B7 | A repository folder is named after its owner and is imported only by that owner and by the composition root. | A module cannot use another module's queries. |
| B8 | SQL lives in persistence. A repository writes only its owner's tables. A module's repository reads its own tables, platform tables, tables of earlier modules, and views. A platform repository reads platform tables only. Nothing reads legacy tables. | One writer per fact, and data flows in one direction. |

Cross-module joins belong in a database view, not in code. Views named `v_*` are the read models that interfaces use.

### Rules that freeze the legacy layout

The code that exists today breaks these rules in known places. Those places are recorded in [`src/architecture/boundary-baseline.json`](../src/architecture/boundary-baseline.json). Anything not recorded fails the build, so the debt can shrink but cannot grow.

| Rule | Meaning |
|---|---|
| F1 | No new import cycle between files. |
| F2 | No new pair of legacy areas that import each other. |
| F3 | No new database access from `scripts/` or `src/api/`. A new command calls a module function. |
| F4 | No new importer of `src/services/agent.ts` or `src/db/db.ts`. |
| F5 | No new file in `src/services/`. New code goes into a module or a platform part. |
| F6 | No new writer of a job status column on `canonical_jobs` (section 7). |
| F7 | No new legacy area writes a table. An area is `scripts` or one folder under `src/`. |
| F8 | The Streamlit interface reads no new table and writes none. It reads views. |
| F9 | No new upward import. `src/db/` imports no area above it. `src/pipeline/` imports no queue, API, read-model or desktop code. |
| F10 | `src/services/modelCallResilience.ts`, which holds retry, timeout and fallback for model calls, imports no database, workspace, pipeline, queue, read-model or API code. |
| F11 | Code under `src/` never imports a script. |

`src/services/agent.ts` also has a line limit. It may shrink and may not grow.

### How the check works

- There is one check and one baseline. The rules are in [`src/architecture/boundaries.ts`](../src/architecture/boundaries.ts). The test is [`src/tests/architecture/boundaries.test.ts`](../src/tests/architecture/boundaries.test.ts). It runs with `npm test`, so it runs in CI on every pull request.
- A new violation fails with its key. Fix the code. Do not edit the baseline to make the test pass.
- When a recorded violation is fixed, the test asks for the baseline to be pruned: `ARCH_BASELINE=prune npx vitest run src/tests/architecture/boundaries.test.ts`. Pruning only removes entries.
- Adding a baseline entry is a hand edit and an exception. Each added entry and its reason go at the top of the pull request description, so the owner sees it before merging.
- Until the persistence layer exists (phase 5), a new command that must query the database is such an exception. Prefer extending an existing command.

### What the check cannot see

- SQL whose table name is built at run time, or written with lower-case keywords. Every statement in the repository uses upper-case keywords and literal table names; keep it so.
- SQL inside migrations: views, functions and triggers. Migrations are reviewed by the `database-versioning-engineer` and `data-contract-checker` roles.
- Read direction in legacy code. Only writes are frozen there.
- Hidden state inside a pure function, such as a module-level cache. Review covers this.
- Python other than `streamlit_*.py`.

## 7. Data ownership

- Every table has one owner in [`src/architecture/table-ownership.json`](../src/architecture/table-ownership.json). A migration that creates a table must add it there, or the test fails.
- Owners are the ten modules, the platform parts `orchestration`, `llm`, `config` and `security`, and `legacy`.
- `legacy` tables (`jobs`, `raw_jobs`, `raw_companies`, `companies`, `interactions_log` and the unused audit and cutover tables) are scheduled for retirement. New code neither reads nor writes them.
- Only the owner writes a table. Another module that needs a change calls the owner's public function.
- A user interface never writes a table. Streamlit reads views only; every change it makes goes through the HTTP API, which calls a module.

### Job status columns

`canonical_jobs` carries copies of facts that belong to other modules: `processing_state`, `processing_status`, `gate_decision`, `primary_lane`, `routing_disposition`, `profile_match_status`, `recommendation_outcome` and `recommendation_eligibility`. Today several files update each one, which is how a rejected job could keep an old recommendation.

Target:

1. The module that owns the fact saves it in its own table: `policy` in `gate_decisions` and `lane_decisions`, `matching` in `match_runs`, `decision` in `deterministic_decisions`, `evaluation` in `ai_evaluations`.
2. It then calls one `catalog` function that updates the copy. Each column has one update statement, in the `catalog` repository.
3. Later the copies are removed and job status becomes a view over the result tables.

Until then rule F6 lists every file that writes each column, and no file may be added.

### The concept graph

Matching needs a shared vocabulary: a requirement is about a concept, and a profile fact is evidence for a concept. The tables `taxonomy_concepts` and `profile_fact_concepts` exist for this, but no code fills `taxonomy_concepts`, requirements have no concept link, and `evidence_edges` is unused. Matching therefore compares sentences by embedding similarity. Building the concept links is phase 6 of the migration (section 15). It stays inside PostgreSQL; a separate graph database is not planned.

## 8. Model calls

| Rule | Target | Today |
|---|---|---|
| One gateway | Every model call goes through `src/platform/llm/` with a typed request and a typed result | Calls are made from `src/services/agent.ts`, which also holds prompts, parsing and database writes |
| No database in the gateway | B5 | The audited call path in `src/services/agent.ts` takes a database client |
| Model IDs in one place | `src/platform/config/` only; checked against the providers with `npm run models:check` | The evaluation default is in `src/services/modelDefaults.ts`. Other defaults are still spread across `src/services/agent.ts`, `src/services/openAiModelRoles.ts`, scripts and environment variables |
| Versioned prompts | Each stored output records prompt id, prompt version and model | Prompts are built inline. Only the quoted-requirement prompt records a hash |
| Advice only | An evaluation is stored in `ai_evaluations` and never changes a gate, a score or an outcome | Holds. The legacy evaluator (`runAgent`, its database tool, `eval:golden` and `eval:run`) is deleted |
| Cleaned input | Posting text is cleaned and delimited before any model sees it | The posting is placed in the same message as the instructions, with no cleaning step |
| Bounded spend | Lane budgets and deferrals are recorded per run | In place: `ai_evaluation_budget_runs`, `evaluation_budget_deferrals` |
| Embedding requests end | A provider request with no answer is aborted, retried a capped number of times, then fails as an operational failure | In place. Each Gemini embedding request is aborted after 60 s (`EMBEDDING_REQUEST_TIMEOUT_DEFAULT_MS` in `src/platform/llm/resilience.ts`; the existing `EMBEDDING_REQUEST_TIMEOUT_MS` overrides it, 5 to 120 s). The limit is also a hard race (`runWithRequestTimeout` in `src/platform/llm/resilience.ts`), so a client that ignores the abort cannot hold the pass. A timeout is a retryable `TimeoutError`: `EMBEDDING_REQUEST_MAX_RETRIES` = 2 retries (3 attempts) with full-jitter backoff (1 s base, 32 s cap, `MODEL_BACKOFF_*`), all inside the per-call deadline `MODEL_PIPELINE_CALL_DEADLINE_MS` (300 s). One request therefore ends within 3 x 60 s plus two backoffs (about 3 min, never more than 300 s). After the cap the request's inputs fail: the batch item is `FAILED` with the error text, the invocation is recorded `FAILED`, the batch is `FAILED`, and the task retries or dead-letters by its own rules. No vector is invented and nothing is rejected as a career decision. Inputs of other requests in the same batch keep their `COMPLETED` rows. A batch window waits only for its slowest request, so a batch ends within windows x that bound. The batch's database writes have their own limits (`lock_timeout` 20 s and `statement_timeout` 60 s, `src/embeddings/batchCoordinator.ts`), described in the row "Embedding writes end" |
| Embedding writes end | A database write of an embedding batch that waits on a lock or runs long fails as an operational error instead of hanging the pass | In place in `runEmbeddingBatch` (`src/embeddings/batchCoordinator.ts`). From batch creation to the end of the batch the session has `lock_timeout` 20 s and `statement_timeout` 60 s (`EMBEDDING_PERSISTENCE_LOCK_TIMEOUT_MS`, `EMBEDDING_PERSISTENCE_STATEMENT_TIMEOUT_MS`; the caller's settings are restored). On a timeout (`55P03`, `57014`) in the persistence loop the item is `FAILED`, the loop stops, untried items stay `PENDING`, the batch is `FAILED` and `EmbeddingPersistenceStalledError` is thrown, so the task retries or dead-letters by its own rules; no fallback provider runs and nothing becomes a career rejection. A connection that dies without notice is not covered (no client-side `query_timeout` or keep-alive in `pgPoolConfig`) |
| Run sessions end | A database session of the production run that is left idle in a transaction, or waits long on a lock, is ended by the server | In place. `src/app/productionRun/settings.ts` sets `PGOPTIONS` (`runSessionOptions()`) in `PIPELINE_SETTINGS`, so both the command's own process (`applyProcessSettings`) and the worker environment (`workerEnvironment`) give every session `idle_in_transaction_session_timeout` 120 s (`RUN_IDLE_IN_TRANSACTION_TIMEOUT_MS`) and `lock_timeout` 20 s (`RUN_LOCK_TIMEOUT_MS`), also for the replay target; node-pg reads `PGOPTIONS` at connection time. The longest legitimate idle time inside a transaction is the hard gate's per-job transaction around a posting-page read (`src/pipeline/hardGate.ts` begins it in the per-job loop and reads the page through `enrichWorkModeIfNeeded`; the read ends within 15 s, `FETCH_TIMEOUT_MS` in `src/services/workModeEnrichment.ts`, plus at most 20 s of the guard's body check), and no transaction spans a provider call. A pooled endpoint refuses startup options, so `workerEnvironment` refuses one |

## 9. Pipeline stages

A stage is a task in `pipeline_tasks`. The worker is `scripts/process_pipeline_tasks.ts`, which runs `src/tasks/stageTaskWorker.ts`. Task types are defined there as `PIPELINE_STAGE_TASK_TYPES`.

A `ROUTE_LANE` or `PUBLISH_EMBEDDING` task claimed for a job version whose canonical job is `HARD_REJECTED`, or `NEEDS_VERIFICATION` with a non-routable gate result (`isRoutableWorkabilityVerification`), completes with `repair_action = SUPERSEDED_BY_GATE_OUTCOME`. It is a recorded no-op, never a failure or dead letter, and it changes no job state or gate evidence. `PUBLISH_EMBEDDING` queues no `ROUTE_LANE` successor for such a job. A gate-version refresh `APPLY_HARD_GATES` task (`version_refresh: true`, `ENSURE_CURRENT`, no rerun flag) claimed for a job version that has since been superseded by a newer one completes with `repair_action = SUPERSEDED_BY_NEWER_JOB_VERSION`: a recorded no-op that reroutes nothing, writes nothing, clears no stored result and sets no `PROCESSING_ERROR`; the version seed keeps the newer version's gate version current. Only a task that asks for a rerun (`FORCE_RECOMPUTE`) is rerouted to the latest version, and `forcedTaskRerouteIntent` still refuses an `ENSURE_CURRENT` intent. A later enqueue of the same task identity reopens a superseded task. Every `enforcePipelineWorkerExitPolicy` failure message starts with `[rule=NAME]`, naming the rule that fired.

| # | Task type | What it does | Code today | Target module |
|---|---|---|---|---|
| 1 | `FETCH_JOB_CONTENT` | Fetches the full posting for a discovered link | `src/ingestion/jobContentFetcher.ts` | `sourcing` |
| 2 | `NORMALIZE_OBSERVATION` | Creates or updates the canonical job and a new immutable job version | `src/pipeline/normalize.ts` | `catalog` |
| 3 | `EXTRACT_DETERMINISTIC_REQUIREMENTS` | Extracts requirements from the posting text by rule | `src/pipeline/requirementsExtractor.ts` | `requirements` |
| 4 | `APPLY_HARD_GATES` | Checks location, work mode, employment type, pay and title rules | `src/pipeline/hardGate.ts`, `src/services/criteria.ts` | `policy` |
| 5 | `EXTRACT_QUOTED_REQUIREMENTS` | Optional model-assisted extraction with quotes. A failure here never blocks the job | `src/pipeline/requirementsExtractor.ts` | `requirements` |
| 6 | `PUBLISH_EMBEDDING` | Publishes the embeddings that routing and matching compare: job, requirements, profile facts, lane prototypes | `src/embeddings/batchCoordinator.ts` | `matching` |
| 7 | `ROUTE_LANE` | Chooses the lane, or records that none fits | `src/pipeline/laneRouter.ts` | `policy` |
| 8 | `MATCH_PROFILE_EVIDENCE` | Matches each requirement to profile evidence | `src/pipeline/deterministicMatcher.ts` | `matching` |
| 9 | `DECIDE_RECOMMENDATION` | Computes eligibility and the outcome | `src/pipeline/recommendationDecider.ts` | `decision` |
| 10 | `ENQUEUE_EXPLANATION` | Puts an eligible job on the evaluation queue within the lane budget | `src/pipeline/explanationQueueEnqueuer.ts` | `evaluation` |
| 11 | `RECHECK_AVAILABILITY` | Re-reads a posting whose 7-day availability window ran out, or whose closing date passed with no open re-check since: open or closed, work mode, hiring territory | `src/tasks/availabilityRecheck.ts` | `catalog` |

Order of work:

- Stages 1 to 4 run in sequence for every job.
- A job that passes the gates continues to 6, 7, 8 and 9. So does a job whose only open items are workability facts that can be checked later, such as an unknown work mode (`src/pipeline/verificationRouting.ts`). It is matched and triaged while the question is open.
- A hard-rejected job, and any other job that needs verification, goes straight to stage 9, so its decision is recorded.
- If lane routing finds no lane, the job becomes `UNMATCHED` and stops. If routing could not run for a technical reason, the job becomes `ROUTING_DEFERRED` and goes to stage 9.
- Stage 10 follows stage 9 only when eligibility is `ELIGIBLE` and the outcome is `PRIORITY` or `REVIEW`, and only when the owner's AI switch allows it (below).

### Manual comparison and the requirement set

`POST /api/v2/application-drafts/compare-existing` (`src/api/v2/manualApplicationRouter.ts`) opens a job the pipeline holds. Its stage 3 run stays deterministic-only, because a quoted run in the pipeline's mode would replace `job_versions.active_requirement_set_id` and make the match stale. When the active set has no `COMPLETED` `LLM_QUOTED` run, the comparison instead calls `runManualQuotedRequirementExtraction` (`src/pipeline/requirementsExtractor.ts`, owner `requirements`). It writes a new requirement set (identity `quoted_extractor_version = manual_quoted_provider_<schema>`, next revision) with its own `requirement_extraction_runs` rows, and never changes the active pointer, the pipeline state or events, or any row of the active set. The draft, approval and document run bind to the new set through their stored `requirement_set_id` (`resolveManualRequirementSet` derives it from stored rows, so approve and generate read the same set). The manual documents do not use `currentContext.ts` or `provenanceCurrentness.ts`; those compare against the active set and are unchanged. It runs only when `REQUIREMENTS_ENABLE_QUOTED` is not `false` and a model provider is set; a failure is a `FAILED` run row and a comparison warning, never a rejection; a completed run is not repeated. The comparison asks the AI unless the document requirements it can use without AI (`documentRequirements`, `src/documents/manualDocumentPolicy.ts`: the posting's own requirement and responsibility lines, never the rules' fixed labels) reach `AI_FALLBACK_BELOW_ITEMS`; a manual run recorded `AI_NOT_NEEDED` under the earlier bullet-count rule is re-run when its set gives fewer. An AI run that returns no requirements, and a comparison with no requirements at all, show a warning. The pipeline's own `EXTRACT_QUOTED_REQUIREMENTS` stage still decides "AI not needed" from the posting-item count (`shouldRequestAiFallback`); this is to be revisited in the ranking redesign.

### The owner's AI switch

Explanation and evaluation work fails closed. It is queued and run only when all three are set (`src/platform/config/aiWorkConfig.ts`), with no defaults:

| Setting | Value |
|---|---|
| `AI_EVALUATION_ENABLED` | exactly `true` |
| `AI_EVALUATION_SCORE_CUTOFF` | the cut-off the owner approved, a decimal from 0 up to, not including, 1 |
| `AI_EVALUATION_SCORE_POLICY` | the score scale it was approved on, as stored in `canonical_jobs.recommendation_score_policy` (`<match policy>\|<role-shape policy>`) |

A job qualifies when its stored ranking score (`canonical_jobs.recommendation_requirement_score`) is strictly above the cut-off and its score policy equals the approved one. A job with no score, or scored under another policy, does not qualify. The rule is in `src/modules/evaluation/`.

A value that is set but cannot be read holds the AI work and fails the run: the pipeline worker finishes its other stages and exits non-zero; the evaluation worker, the enqueuer, the scoped pilot and the model comparison stop at once.

| Path | Switch closed | Switch open, job does not qualify |
|---|---|---|
| Creating an `ENQUEUE_EXPLANATION` task (successor of stage 9, successor of a lane re-route, recoverable seed) | Not created | Not created |
| An `ENQUEUE_EXPLANATION` task already waiting | Not claimed and not reconciled; stays `PENDING`, `RETRY_WAIT`, or `RUNNING` with its expired lease, unchanged | `BLOCKED_DEPENDENCY` on `AI_SCORE_CUTOFF:<job version id>` when claimed |
| `runExplanationQueueEnqueuer` (any caller, including the re-match script) | Reads and writes nothing | No queue row, no deferral, no state change |
| `scripts/evaluate_queue.ts` | Evaluates no queue item, makes no model call; only supersedes unstarted rows of leads | Makes no model call for the row; the row stays queued |
| `scripts/compare_evaluation_models.ts --run` | Refuses and exits non-zero | The job is left out of the sample |

Holding is not a rejection: no job state, decision or deferral row changes. The one queue change made while held is for a lead (below), whose unstarted row is not waiting AI work. When the switch opens, waiting tasks are claimed and the recoverable seed creates the missing ones. A blocked task is reopened only when the same task identity is enqueued again; otherwise a new task is created and the blocked row stays, still counted.

The worker summary and the evaluation worker report `aiWork`: the switch, waiting tasks (and how many of them have an expired lease), tasks blocked on the cut-off, unfinished queue rows (and, while open, how many do not qualify) and jobs without an evaluation. While the switch is closed, the pending and retry SLOs of the pipeline worker and of the scoped pilot leave held tasks out; queue health still counts them. The scoped pilot report names the hold in `aiHold`. While the switch is closed, a waiting task also does not run its lane, profile or decision currency repairs; the lane re-route and profile re-match seeds still run.

Task seeds (`seedRecoverablePipelineTasks`, `src/tasks/stageTaskWorker.ts`):

- Every capped seed selects live jobs only. `applyLiveJobScope` (`src/tasks/seedQueryScope.ts`) puts `archived_at IS NULL` and, unless fixtures are included, `is_test_fixture IS NOT TRUE` inside the query, before its `LIMIT`. Only the observation seed (`NORMALIZE_OBSERVATION`) has no canonical job and is exempt. A new seed gets the scope without writing it, and a query with no `WHERE c.workspace_id = $1` anchor throws.
- A job the enqueue still refuses as archived is counted as `skippedArchived`, never as `existing`.
- Every seed step runs in every pass. `PIPELINE_TASK_WORKER_SEED_BUDGET_MS` is reported (`timeBudgetExceeded`) and skips no step: each stage's share is guaranteed because a step makes a fixed number of database round trips, whatever the number of candidates (read, target context, stored task identities, one insert, and the reopen updates). The identity reads and the insert are in `src/platform/persistence/orchestration/`. A candidate whose task is already stored under the same identity takes no slot of `PIPELINE_TASK_WORKER_MAX_SEED_PER_TYPE`; when the first read is full and slots stay free, one wider read (8 x the cap, at most 2000 rows) fills them (`seedPastQueuedWork`). Blocked tasks, tasks superseded by a gate outcome, AI enqueue tasks skipped because the job was a lead and unstamped decider reassessments are reopened as before and take a slot; a `DEAD_LETTER` task is never re-queued by a seed. The batched path refuses a job lead for the AI enqueue, as the one-task enqueue does. The cap is per stage and per pass, so re-scoring N jobs takes at least ceil(N / cap) passes.
- A `DECIDE_RECOMMENDATION` task for a `HARD_REJECTED` or `UNMATCHED` job with a recorded outcome completes without a decider run only when a decision row already exists for that version and the task is not a decider-version reassessment (`DECIDER_VERSION:` reason). A reassessment runs the decider in `preserveStoredOutcome` mode: the decision is stamped only if it agrees with the stored outcome and eligibility, the job's recommendation columns never change, and a disagreement closes the task with `repair_action = OUTCOME_CONFLICT_ON_TERMINAL_JOB` without writing (no retry, no `PROCESSING_ERROR`); the failing post-phase zero check `terminal_outcome_conflict` keeps it visible (cleared by a decider version bump or `reopenOutcomeConflictTasks` after a correction; not run in the pre-drain phase so it never blocks the drain). The DECIDE seed selects only jobs the decider can process (complete description with source content, a state past routing, no closed conflict). A job without complete content waits in the awaiting-content read model and is not decided.
- The stale-stage zero check (`stage_result_older_than_rule_version`) covers the extractor, matcher, lane router, decider and gate stages. The decider stage equals what the DECIDE seed reaches and the handler can stamp; stale decisions outside it are reported as `reported_counts` by `reconcile_pipeline.ts`, never as errors.

- A re-run never clears a result. A recompute without a score carries the stored one. A job without a current match also keeps its stored outcome, lowered only by facts that do not depend on the score (the rule is `keepStoredOutcome` in `src/modules/decision/`); such a result never goes to AI. A current match that compared nothing is a real result. A re-gate and an incomplete re-match keep the stored scores and decision. A real hard reject by the gate does clear the stored recommendation, score and coverage included; pay below the floor ends at Skip. A re-gate that lifts a job out of rejection (to pass or needs-verification) keeps what the job holds, marks it as waiting until a match completes after that, keeps it from AI, and gets its next step: the gate task queues it in its own pass, `scripts/regate_job_ids.ts` queues it right after its re-gate, and the seeding pass covers any other caller (identity `GATE_LIFT:<latest gate decision id>`). A verification that cannot be routed gets a decision only and stays marked until it is answered. A restore from the archive never clears or replaces a result: every restore queues a forced re-gate and the decision, and until a match completes after it the job keeps its old result, is marked as waiting and is not sent to AI. Only the pointer to the earlier decision is cleared. A restored job's old result may still be lowered by the career-track cap and by failed readiness checks (accepted by the owner). The view `v_job_awaiting_rematch` (migration 124) marks waiting jobs, restored ones included; `job_rematch_waits` records when each began to wait (set once, cleared on leaving). The zero check `awaiting_rematch_over_limit` flags any job that has waited, from that start, longer than `AWAITING_REMATCH_LIMIT_DAYS` (7, `src/modules/decision/domain/keptOutcome.ts`). Two named lines, reported by name, count and 8-character id prefixes and not counted (`reportedNotCounted`, printed by `check_integrity`), take out a job that has no route to content: no `FETCH_JOB_CONTENT` task of any status for the job (matched by `canonical_job_id`, by the `job_version_id` of any version of the job or by an observation of the job), the job has a latest version, and `description_quality_status` is not `COMPLETE` (a NULL or UNKNOWN quality counts as not `COMPLETE`). `rematch_wait_match_blocked_on_content_no_route` (group A) takes such a job whose latest `MATCH_PROFILE_EVIDENCE` task of the latest version is `BLOCKED_DEPENDENCY` on `JOB_CONTENT` (plain or with a version suffix) and whose state is none of `PROCESSING_ERROR`, `NEEDS_MANUAL_REVIEW`, `RETRY_WAIT`, `MANUALLY_REMOVED`. `rematch_wait_prequalified_no_match_task_no_route` (group B) takes such a job whose latest version has no `MATCH_PROFILE_EVIDENCE` task and whose state is `PREQUALIFIED` (a blocked task on an older version does not count). The two counts are separate and a job is on at most one line. A job that fits neither stays counted: a complete description with a match blocked on content, a job in one of the four states above, a job without a latest version. When a fetch task is enqueued, or the description becomes complete, the job leaves the line and counts again (`rematchWaitNoRouteNamedLine.integration.test.ts`).
- A stage task completes successfully only when its result exists or it records a designed no-op in `repair_action` (`src/tasks/designedNoOps.ts`): `DECISION_NOT_STAMPABLE:<reason>` for DECIDE (reasons `PRE_ROUTING_STATE`, `TERMINAL_HAS_DECISION`, `AWAITING_CONTENT_NOT_DECIDABLE`, `NO_CURRENT_MATCH_RUN`) and `MATCH_NOT_APPLICABLE:<state>` for MATCH. A DECIDE task for a terminal job whose version the decider cannot select closes with `DECISION_NOT_STAMPABLE:AWAITING_CONTENT_NOT_DECIDABLE` before the content gate. A decider run that wrote no decision for a decidable job fails the task. An EXTRACT task forces a re-extraction of a version-stale active set and completes only when the current `DETERMINISTIC_EXTRACTOR_VERSION` made it. An EXTRACT task for an `UNMATCHED` job the matcher parked (`routing_disposition` other than `POLICY_NO_MATCH`) runs the extraction (extraction writes no job state, and a later re-match reads that set); only `HARD_REJECTED`, `MANUALLY_REMOVED` and `POLICY_NO_MATCH` jobs take the no-op. A MATCH task refuses an active requirement set that an older extractor version made: the matcher does not run, and the task blocks on one forced `EXTRACT_DETERMINISTIC_REQUIREMENTS` task (`reprocess`, keyed by the stale set id, variant `reextract-<set id>`, so an earlier completed repair task of the same version cannot suppress it; a repeat queues nothing more). After the re-extraction the match runs on the current-version set (`extractionCurrentVersion.integration.test.ts`). DECIDE also closes as `DECISION_NOT_STAMPABLE:JOB_REMOVED` / `JOB_ARCHIVED` for a removed or archived job, and a re-match the matcher no longer selects closes as `MATCH_NOT_APPLICABLE:UNMATCHED_NOT_SELECTABLE`. `ROUTE_LANE` is unchanged: its post-router returns happen only in a state the router itself produced, and the lane-router stale-stage arm already requires a current-version decision.
- `enqueuePipelineTask` reopens a `COMPLETED` DECIDE task whose `reassessment_reason` starts `DECIDER_VERSION:` when its version has no decision stamped under the current decider version and `deciderReachableSql` (`src/tasks/seedQueryScope.ts`, shared with the seed handler and the `decider` stale-stage arm) accepts the job; an `OUTCOME_CONFLICT_ON_TERMINAL_JOB` closure under the current decider version stays closed.
- The profile re-match seed (`supersededProfileMatchSql`, shared with the `matcher` stale-stage arm) also reopens a live `UNMATCHED` job with `routing_disposition = ROUTED` whose latest match run was made under another matcher policy version (a version change reopens every stage). The re-match never changes gate, lane or routing disposition; a job still failing a mandatory qualification under the current matcher stays `UNMATCHED`, and a `POLICY_NO_MATCH` job stays with the lane router. A re-match task blocked on `JOB_CONTENT` (`FETCH_OR_PROVIDE_FULL_POSTING`) is skipped by the seed while the job's description is not `COMPLETE` or has no source-content evidence, and the `matcher` stale-stage arm leaves that job out too (`rematchBlockedOnIncompleteContentSql`), as the `extractor` arm does; once the content is complete the seed selects it and the enqueue reopens the blocked row to `PENDING`, so the drain re-matches it and the arm reaches zero (`rematchBlockedOnContent.integration.test.ts`). The jobs left out are never hidden: the check reports exactly that set on a named line (`reportedNotCounted`, printed by `check_integrity`, the reconcile warning and the production run's `reported_not_counted_before` / `reported_not_counted_after`; information, never a stop), in two disjoint keys that together are the excluded set: `rematch_blocked_on_incomplete_content` (description not `COMPLETE`) and `rematch_blocked_complete_description_no_source_evidence` (description `COMPLETE` but the latest version has no source-content evidence; `v_job_content_state` reads it as complete, so no other line lists it, and the seed does not reopen it until evidence exists), each with a sample of ids (`rematchBlockedNamedLine.integration.test.ts`).

After the stages:

| Step | Code today | Target module |
|---|---|---|
| Advisory evaluation of queued jobs, behind the owner's AI switch | `scripts/evaluate_queue.ts` | `evaluation` |
| Ranking of Apply Now jobs into Top 10 Ready | `scripts/materialize_application_rankings.ts`, `src/services/applicationRankingMaterializer.ts` | `decision` |
| Archiving of rejected and aged jobs | `scripts/archive_jobs.ts`, `src/services/jobArchive.ts` | `catalog` |
| Holds on an owner's list of jobs against archiving | `scripts/hold_jobs_from_list.ts`, `src/modules/catalog/`, `src/app/ownerArchiveHolds/` | `catalog` |
| Closure of the blocked tasks the decided-job check counts (section 10) | `scripts/close_stale_blocked_tasks.ts`, `src/tasks/blockedTaskClosure.ts`, `src/app/staleBlockedTaskClosure/` | `orchestration` |
| Operator re-extraction of named job versions whose active requirement set an older extractor version made (section 10) | `scripts/reextract_stale_requirements.ts` (`npm run reextract:stale`), `src/tasks/staleRequirementReextraction.ts`, `src/app/staleRequirementReextraction/` | `orchestration` |
| Clearing of ranking evidence that has no score on jobs the decider cannot reach | `scripts/clear_unscored_ranking_evidence.ts`, `src/modules/catalog/`, `src/app/rankingEvidenceRepair/` | `catalog` |

### Ranking composite (policy version 5.5.0, migration 122)

The overall rank is a weighted average of four deterministic terms, renormalised over the terms that are available. The AI-derived terms are labels and never enter the sort (AGENTS.md invariant 11).

| Term | Weight | Share of the composite |
|---|---|---|
| `requirementFit` | 37.5 | 51.7% |
| `requirementCoverage` | 15 | 20.7% |
| `evidenceCompleteness` | 10 | 13.8% |
| `laneConfidence` | 10 | 13.8% |

Worked example: fit 80, coverage 60, evidence 70, lane 100 gives (80 x 37.5 + 60 x 15 + 70 x 10 + 100 x 10) / 72.5 = 77.241. A Low lane confidence (30) instead of High (100) costs 70 x 10 / 72.5 = 9.66 composite points.

- Removed from the composite: autonomy, politics risk, sensory workload risk, culture priority fit, and the always-empty strategic value. Their weights are stored as 0 in `ranking_policies`; the materializer rejects a policy that gives any of them a positive weight.
- The AI values stay stored on `job_ranking_snapshots` (`autonomy_score`, `politics_risk_score`, `sensory_workload_risk_score`, `focus_protection_score`, `culture_priority_score`, and the quotes in `component_provenance.culture_evidence`). They are exposed read-only as `ai_label_*` columns on the Stage 3 views. Configured culture priorities only change the label `culture_priority_score`; they no longer move any weight.
- Top 10 no longer requires a current AI evaluation. A job without one is ranked from its deterministic terms, its snapshot has `ai_evaluation_id` NULL, and the Stage 3 views show `ai_notes_pending = TRUE`.
- Apply Now priority is unchanged: 0.75 x composite + 0.125 x freshness + 0.125 x remote freedom.
- Transient states, by design: (1) until the first materializer run after migration 122 the Top 10 is empty, because only snapshots of the latest policy version are read; (2) when an evaluation completes, the job keeps its snapshot without an evaluation (`ai_notes_pending = TRUE`) until the next materializer run writes the snapshot that carries it, and never has zero Top 10 rows in between (the views prefer a snapshot with a current evaluation and fall back to the one without).
- A latest policy that gives an AI term a weight is refused for that workspace: the materializer returns `policyError`, writes nothing, and the script exits non-zero.
- Version rule: a snapshot is keyed by `ranking_policy_version`, and the read models join the latest policy version, so a new `ranking_policies` row makes the materializer write a new snapshot for every eligible job (no AI call). Until it runs, the Top 10 is empty. The previous version's snapshots stay as history. `src/pipeline/rankingPolicyComparison.ts` compares two policy versions read-only (Top 10 side by side, rated rows marked, lane confidence effect).

### Review lists (a command, not a stage)

`scripts/build_review_lists.ts` builds lists for the owner to rate, so that a proposed ordering can be tested before it changes anything. It reads the database the caller names (`--target=replay` or `--target=production`, no default), in one read-only transaction of a read-only session, and writes nothing to the database: no job state, decision, read model or table changes, and nothing is rejected. It makes no model call and reads no posting site.

- **Target** is named with the migration command's rules (`src/db/migrationTarget.ts`): `replay` reads `REPLAY_DATABASE_URL` and `REPLAY_BRANCH_ID` on the direct endpoint; `production` reads `DATABASE_URL_UNPOOLED` and needs `--confirm-production` and `--confirm-workspace`. `DATABASE_URL` and environment files are never read. `--expect-branch` must be the target's branch and the connected database must report it.
- **Refused:** a database that reports no branch or another one, another workspace (production), or one that lacks any migration of the checkout that runs the command.
- **Limits:** while the command runs, the process can connect only to the database's host and port. Inside a git repository it writes only under the top-level `private/` folder.
- **Without the check** (`--without-check`, required for production because the check command runs against a replay copy only): the sheet and key are written at once, no job id file or draft is written, and the sheet says at the top and on every job that availability was not checked. Stored confirmed closures and passed closing dates are still left out.

| Part | Where |
|---|---|
| Role-type and sector classifier, list building, blind sheet, pass rule | `src/modules/decision/domain/` (pure) |
| Candidate loading | `src/modules/decision/handlers/reviewLists.ts` |
| Queries | `src/platform/persistence/decision/index.ts` |
| Read-only session | `src/platform/persistence/index.ts` |
| Wiring, target checks, files | `src/app/reviewLists.ts` |
| Connection and output limits | `src/app/reviewListsGuards.ts` |

- **The ranking design is profile data.** Role types, statuses, sectors and employer lists are in `private/profile/ranking_design.json`, checked by a strict schema. The repository holds an invented example, `fixtures/ranking_design.example.json`. A missing or invalid design stops the command, and so does an employer override list that is not marked approved. A design that holds no such list overrides no employer.
- **Sector** is the employer's industry: the design's lists, the industry tags of `config/companies.yml` that the design maps (never a tag that names a function), or words in the employer's name. A job's lane and its posting text do not decide it. Unknown is neutral.
- **Hard rejections** and jobs the gates have not decided stay out.
- **Role type** comes from the title, with the career track as a fallback. An unknown role stays in the pool. A "never" role type or sector is only left out of the lists.
- **Candidates**: live, not a fixture, gate `PASS` or `NEEDS_VERIFICATION` (an unknown fact never excludes: the sheet names what is not confirmed, from the latest gate decision's codes), the full posting text (`v_job_content_state`, the rule under which no job is decided), with a link, not a lead (`v_job_lead_state`; on a database without migration 123 the same view bodies are read from the migration's text and run as query expressions, creating nothing), not known `CLOSED` and with no passed closing date awaiting a re-check (`v_job_availability_current`), and not rated in an earlier key file under `private/review/`. Records of one posting are collapsed; a posting rated, removed, known closed or with a passed closing date under any record (archived ones included) stays out, and one saved under any record is marked saved. An unknown employer decides nothing.
- **Output** is only under `private/review/`. A build with the check writes a job id file and a sealed draft; it writes the sheet and key only when the same-day availability check (`scripts/check_availability_now.ts`) has nothing left to read for the listed jobs. A job confirmed closed leaves the lists and the next one takes its place. A closure the check read from page wording alone (`check_by_hand`) is not confirmed: the job stays, as not verified, and is listed for the coordinator in `private/review/for_coordinator/`.
- **The sheet is blind:** the stored posting text, in one layout, with no link, saved mark, list or rank. Every posting line is indented, so no posting can break out of its block or answer for the rater. Real links (a scheme, `www.`, short-link and form hosts, e-mail addresses, the job's own addresses and ids) and stored lines that are only job-board status wording are removed; no sentence is dropped. A posting that cleaning would leave empty or cut by more than a small share is left off and counted. The key keeps those encoded. `--reveal` shows links and saved marks for answered jobs only, writes only under `private/review/`, and records those answers so that a later change is warned about. `--score` prints nothing but the unanswered rows until every job is rated; then it applies the pass rule, saved jobs counted (the overall list includes them), and reports what the check dropped. 

### Production run (a command, not a stage)

`scripts/production_run.ts` re-scores one explicitly named database once, from the owner's computer, as rehearsed on 29 November 2026. It adds no stage, state or table: its passes are the pipeline worker above, run with fixed settings.

| Part | Where |
|---|---|
| Stop rules (pure) | `src/modules/decision/domain/` |
| Wiring: arguments, checkout checks, preflight, pass loop, worker settings, network guard | `src/app/productionRun/` |
| Queries | `src/platform/persistence/decision/` |

- **Target.** `--target replay|production`, no default, with the expected branch id and commit. Production also needs the confirmation flags and workspace id of the migration command. The branch of the connection is compared before and after every pass.
- **Checkout.** No `.env` or `.env.local`, no uncommitted or untracked change, exactly the given commit, checked again before every pass.
- **Embeddings only.** Stages `EXTRACT_DETERMINISTIC_REQUIREMENTS`, `APPLY_HARD_GATES`, `PUBLISH_EMBEDDING`, `ROUTE_LANE`, `MATCH_PROFILE_EVIDENCE`, `DECIDE_RECOMMENDATION` (`NORMALIZE_OBSERVATION` only with `--include-normalize`). Quoted extraction off, AI held. The worker may send only the embedding request; any other request ends it and stops the run (the backstop). The gate asks for no posting page unless the host is approved for the run (below): without an approval it makes no request, the job gets `GATE_UNKNOWN_WORK_MODE` (`NEEDS_VERIFICATION`) and nothing is stored.
- **Posting pages, only with the owner's approval.** The hard gate requests a posting page only for a host the worker was given as approved (`pageReadHosts`; the run sets the variable only in the page-read pass, every other process has none, scheduled workflows included). An unknown work mode with a page that was not read sends the job to `NEEDS_VERIFICATION` (`GATE_UNKNOWN_WORK_MODE`), stores no `work_mode_enrichments` row and no `canonical_jobs.workplace_type` (the Singapore assumed hybrid serves that decision only), so a later approved read is still possible. `--plan` names the jobs this run will gate whose gate run would ask for a posting page, with the hosts of their links and counts, and, as information only, the jobs that need verification because their page was not read and are not due (not read by this run), and the observations the normalise seed will consider. `--apply --allow-page-hosts=<host,host> --expect-page-reads=<n>` (both, or neither) lets the worker make those reads, as production's gate does. The run is refused before any worker starts unless `<n>` equals the number of those jobs and the listed hosts equal exactly the hosts of their links. The guard then allows a `GET` to exactly those hosts (no suffix match, default port, no credentials; never LinkedIn, an IP address, localhost or the provider host, refused already in the list), keeps redirects manual so that each hop is checked again, and ends the worker with 97 beyond `<n> x 6` requests for the whole run (what earlier page-read passes already asked is taken off; at zero the scoped pass ends). Only `https` is allowed, for hops too. **Page hosts exist only in the page-read pass.** With `--allow-page-hosts`, the first pass(es) run the worker with `PIPELINE_TASK_WORKER_JOB_VERSION_IDS` set to the latest job versions of the plan's page-read jobs and `PIPELINE_TASK_WORKER_CONCURRENCY=1`: the worker seeds and claims only those jobs' tasks, one at a time, so a page-read stop can interrupt only the task making the read (an `APPLY_HARD_GATES` task of a page-read job). A scope also switches off the stale embedding dead-letter reconciliation and reads the scoped queue health; the passes after it restore both (full scope, concurrency 4). The page-read pass ends when a scoped pass claims nothing; its counts take no part in the drained or unchanged rules. The allowance is per invocation: a resumed run is a new invocation with a new allowance, and needs the owner to type both page-read arguments again (the plan read re-derives the page-read jobs and their count). Later passes get no page host: a gate there makes no page request and sends such a job to `NEEDS_VERIFICATION`; a request that reaches the guard anyway still stops the run (`STOPPED: page read outside the page-read pass`). The worker gets the hosts and the cap through two variables only this command sets (`networkGuardRules.ts` validates them; invalid ones block at install). The report has a `page_reads` section: approved hosts, expected count, requests per host and in order (the guard's `PAGE READ host=<host> n=<i> outcome=<status | redirect <status> | error <class>>` lines, printed when the request settles; never a path or message), and, per job id, the outcomes seen for its host, its stored `work_mode_enrichments` status and source (read again read-only), whether it has a current gate result, and a verdict: `read ok`, `read failed, stored as unknown`, `not read`, or `outcome not attributable` when jobs share a host and a request cannot be assigned to one (the report says so, it does not guess). Pure rules: `src/app/productionRun/pageReadReport.ts`. The work-mode reader stores a failed read (timeout, HTTP error, redirect error) as a cached `GENUINELY_UNKNOWN` row, as in production; the report is where the owner sees it. **A failed page read stops the run before anything is stored.** The guard ends the worker with 97 before the response goes back to the reader when an allowed page request fails: the fetch throws (abort, timeout, network), the final status is not 2xx, a 2xx body fails to read, stalls or exceeds 2 MiB (the guard reads a clone; reason `body too large`), a 3xx is not a hop to a listed host (no `Location`, not http(s), unlisted, LinkedIn, or a sixth hop), a GET goes to a host that is not listed, or the request cap is exceeded. A 3xx to a listed host is only a hop; the next request is judged on its own. The reader therefore never stores the cached unknown row for the job, and the gate's open transaction is rolled back with the process. The report has `STOPPED: page read failed (host, reason)` and a `page_read_failure` section: host, reason class (`timeout`, `HTTP <status>`, `body error`, `body too large`, `redirect blocked`, `redirect limit exceeded`, `host not listed`, `network error`, `request cap exceeded`), and the job, named from the `RUNNING` `APPLY_HARD_GATES` tasks of the plan's page-read jobs on the failing host, read after the worker stopped (ambiguous only when more than one remains, and then all are listed; other `RUNNING` gate tasks are counted, not listed). The stop leaves that task `RUNNING` with its lease; after the lease expires the claim takes it again as one more attempt (the claim does not look at `max_attempts`; a failed attempt dead-letters when the attempts used reach `max_attempts`). A pickup that only waited for a dependency (its attempt row `BLOCKED`) uses no attempt: the dead letter, the retry delay and the attempts left in `--plan` count `attempt_count` minus those waits (`src/platform/orchestration/attemptBudget.ts`); `attempt_count` still numbers every pickup, so the attempt history stays complete. So `--plan` lists each page-read job's open gate task with attempts left, and `--apply` with the approval arguments is refused when one has fewer than 3 left (the stop is one attempt, the re-claim another, and a failure of the re-claim dead-letters unless `attempt_count + 2 < max_attempts`). Every other open task of the run's stages with fewer than 3 attempts left (a model-backed task has 3 attempts in all, the others 8, so a task in flight at a stop can be one) is a WARNING in the plan and the apply preamble (type, count, ids, attempts left), never a refusal. A page-read job whose link cannot be approved (`http`, a port, credentials, a trailing dot, an IP address) is listed in the plan with a count by reason, and `--apply` with the approval arguments is refused while one exists. `--include-normalize` is refused together with `--allow-page-hosts` (what a mid-task stop leaves in `NORMALIZE_OBSERVATION` was not checked). After a stop the report counts `RUNNING` `embedding_batches` created by the run and their `PENDING` items (`embedding_batches_left_running`, read only; the inputs are redone on the next run, since `v_published_semantic_embeddings` reads only `COMPLETED` batches and items). Running again after a stop repeats the page read and needs a fresh approval on the command line. A resumed run has no unread page left to approve and is run without the two arguments.
- **Gate version refresh.** `--plan` prints the number of live jobs due for the gate version refresh (latest gate decision older than `GATE_VERSION`, complete posting, no gate task in flight; `countJobsDueForGateVersionRefresh`, `src/platform/persistence/decision/rescoreRun.ts`), so the owner sees how many stored gate results a version bump will re-gate before an apply.
- **Preflight** (read only; `--plan`, the default, does only this): applied migrations equal the checkout's, one active non-fallback embedding space, every profile fact the matcher compares is embedded, and the active preference revisions are those given.
- **Stop rules**, compared with the state before the first pass (kept in the log folder, so a resumed run compares with the same state): a new dead letter, more `PROCESSING_ERROR` jobs, a saved or rated-yes job newly hard-rejected, or that left `PASS` for `NEEDS_VERIFICATION`, and not in the owner's private list, a requirement score lost without a hard reject, a zero check leaving zero (`terminal_outcome_conflict` excepted), provider-task failures (3 or more and over 5 percent), a blocked request, a pass without a worker summary, unreadable state or branch, and counts unchanged for 3 passes while tasks are claimed. **Drained with jobs waiting on content:** when the counts are unchanged for 2 passes, nothing of the run's stages is pending, and every task the last pass claimed went back to waiting (none completed or failed), the run reads what those tasks wait for; if it is job content only (`blocked_on` `JOB_CONTENT`), the run ends `DRAINED` and says `drained; N jobs waiting on content`, with `waiting_on_content` (jobs, tasks) in the report. Any other wait keeps the no-progress stop. A `STOP` file in the log folder pauses between passes.

### Owner archive holds (a command, not a stage)

`scripts/hold_jobs_from_list.ts` (`npm run archive:hold-list`) places a `USER_PRESERVE` hold in `job_archive_holds` on each job in a private list of canonical job ids (a JSON array of UUIDs kept outside the repository, for example the jobs the owner rated "yes"). The engine stores no ratings; the daily archive run already skips a job with an active hold (`released_at IS NULL AND expires_at > now`), so this is the only change. It adds no stage, state or table and writes no `canonical_jobs` column (it locks the listed rows with `FOR UPDATE` and changes none).

| Part | Where |
|---|---|
| Rules (pure): list, reason and days checks, one action per job | `src/modules/catalog/domain/ownerHolds.ts` |
| Use cases: report (read only), place holds (one transaction) | `src/modules/catalog/handlers/ownerHolds.ts` |
| Wiring: arguments, list file, target choice, session | `src/app/ownerArchiveHolds/` |
| Queries | `src/platform/persistence/catalog/archiveHolds.ts` |

- **Target** as for the stale embedding space command: `--target replay` or `--target production --confirm-production --expect-branch=<production branch id>`; `--workspace=<uuid>` is required and is the production workspace confirmation. The branch is compared before anything is read.
- **Dry run by default**, in a read-only transaction that is rolled back. It prints per id: whether the job exists in the workspace, its processing state, whether it is archived, whether an active hold exists (and until when), and the action (`CREATE_HOLD`, `SKIP_ALREADY_HELD`, `SKIP_ARCHIVED`, `UNKNOWN_ID`). Ids and counts only, never a title or posting text. An unknown id gives exit code 1, because `--apply` would refuse.
- **`--apply`** creates one hold for each job that exists, is not archived and has no active `USER_PRESERVE` hold, in one transaction, with `--reason` (required) and `--days` (default 365, at most 730). Any unknown id (or an id of another workspace) refuses the whole run with nothing written. An archived job is skipped and counted; restore it first. A re-run creates nothing new. Expiry is the database clock plus the days; a hold is not renewed by a re-run, so run again after it expires.

### Stale embedding space (a command, not a stage)

`scripts/deactivate_stale_embedding_spaces.ts` retires an active embedding space left over from an earlier configured primary, which the production-run preflight above refuses (one active non-fallback space is required). It adds no stage, state or table and writes no job column; it sets `embedding_spaces.active = FALSE` and deletes nothing. The cause is not changed here: `upsertSpace` in `src/embeddings/spaceRegistry.ts` saves a new space as active and nothing retires the old one.

| Part | Where |
|---|---|
| Rules (pure): which space is stale, the apply conditions | `src/modules/matching/domain/` |
| Use cases: report (read only), deactivate (one transaction, checked before commit) | `src/modules/matching/handlers/` |
| Wiring: arguments, target choice, session | `src/app/embeddingSpaceDeactivation/` |
| Queries | `src/platform/persistence/matching/` |

- **Target**, as for the migration command (`src/db/migrationTarget.ts`): `--target replay` (the connection must report `REPLAY_BRANCH_ID`; the production branch is refused) or `--target production --confirm-production --confirm-workspace=<uuid> --expect-branch=<production branch id>` (`DATABASE_URL_UNPOOLED` only; the connection must report the known production branch). The branch is compared before anything else is read. It prints `target=... branch=<id>`, never a host.
- **Dry run by default**, in a read-only transaction that is rolled back. It lists the active non-fallback spaces with their published and raw vector counts.
- **`--apply`** also needs `EMBEDDING_SPACE_DEACTIVATE_ALLOWED=true` and `--confirm-workspace`. It deactivates only an active, non-fallback space that is not the configured primary and holds no vector row at all, and refuses unless the configured primary is active and holds published vectors. It prints a JSON report (space ids, counts before and after); there is no audit table.

### Ranking integrity: removed jobs and evidence the decider cannot reach

Two leftovers of the stored ranking score (`src/pipeline/rankingIntegrity.ts`, checks that fail the backlog reconcile):

- **A manually removed job is not "listed".** A job the owner removed (`processing_state` `MANUALLY_REMOVED`, not archived) keeps its old outcome (for example `REVIEW`) and score, but it is in no list or ranking: `v_canonical_shortlist` leaves out `HARD_REJECTED` and `MANUALLY_REMOVED` jobs (migration 055) and every list view reads from it (`v_canonical_shortlist_scoped`, `v_apply_now_jobs_scoped` and its stage 3 view, `v_top_ten_ready_jobs_scoped`, `v_track_jobs_scoped`, the status buckets); the Top 10 materializer reads `v_apply_now_jobs_scoped`; the AI enqueue takes only `LANE_ROUTED`, `MATCHED`, `QUEUED_FOR_AI` and `DEFERRED_BUDGET` jobs. The status buckets show the job only in the REMOVED audit bucket, with no outcome. `v_job_ranking_scoped` still holds the row, but Streamlit only joins it onto those lists. The checks "listed without an adjusted score", "listed without a score policy" and "listed outside the majority policy" therefore leave removed jobs out. `evidenceWithoutScore` does not: a removed job with evidence and no score still counts. The regression guard is `src/tests/readModels/streamlitReviewQueries.integration.test.ts` (a removed job with a score is in none of those lists, while it was in them before the removal).
- **Evidence on a job the decider cannot reach.** From decider v8 the decider clears the four evidence columns when it re-decides a job, but only the jobs in `deciderReachableSql` (`src/tasks/seedQueryScope.ts`) are re-decided. A job outside it (for example an `UNMATCHED` job without a current match run, written by decider v7) kept the stale columns, so `evidenceWithoutScore` stayed above zero. `scripts/clear_unscored_ranking_evidence.ts` clears exactly `recommendation_score_policy`, `recommendation_degree_asked_for`, `recommendation_role_signals` and `recommendation_evidence_confidence` (NULL, NULL, `[]`, NULL) of live, non-fixture jobs with no adjusted score and at least one of them set, and not in `deciderReachableSql`; it bumps `updated_at` and changes no score, outcome, eligibility, state or decision. Jobs the decider can reach are left to its v8 re-decision.

| Part | Where |
|---|---|
| Rules (pure): `--max`, the apply conditions, counts by state | `src/modules/catalog/domain/rankingEvidence.ts` |
| Use cases: report (read only), clear (one transaction, checked before commit) | `src/modules/catalog/handlers/rankingEvidence.ts` |
| Wiring: arguments, target choice, session, before and after check | `src/app/rankingEvidenceRepair/` |
| Queries (the writer of the four columns of this repair; `canonical_jobs` belongs to `catalog`) | `src/platform/persistence/catalog/rankingEvidence.ts` |

- **Target**, as for the stale embedding space command: `--target replay` or `--target production --confirm-production --confirm-workspace=<uuid> --expect-branch=<production branch id>`. The branch is compared before anything is read.
- **Dry run by default**, in a read-only transaction that is rolled back. It prints `evidenceWithoutScore` before, the number of candidates, the number this run takes (`--max`, default 100, at most 5000), counts by processing state and 8-character job id prefixes, never a title or posting text.
- **`--apply`** needs `--confirm-workspace=<uuid>` equal to the resolved workspace and `RANKING_EVIDENCE_CLEAR_ALLOWED=true` in the caller's environment (a value in `.env` is ignored). It clears the selected jobs in one transaction; the statement tests each job again, and the run refuses and rolls back if any selected job changed meanwhile. It prints `evidenceWithoutScore` before and after. A re-run takes nothing.
- It adds no state, table or writer of a job status column.

## 10. Job states, decisions and status

### Job states

Stored in `canonical_jobs.processing_state` (`processing_status` holds the same value). The list is the enum in `src/contracts/index.ts`. There is no database constraint on the column.

| State | Meaning | Set by |
|---|---|---|
| `RAW_STAGED` | Canonical job created, not yet gated | Normalize |
| `PREQUALIFIED` | Passed the hard gates | Hard gates |
| `NEEDS_VERIFICATION` | A workability fact is unknown; the owner is asked | Hard gates |
| `HARD_REJECTED` | Conflicts with a hard rule, with stored reason codes | Hard gates |
| `LANE_ROUTED` | A lane was chosen | Lane routing |
| `ROUTING_DEFERRED` | Routing could not run for a technical reason | Lane routing |
| `UNMATCHED` | No lane fits, or a mandatory qualification is missing | Lane routing, matching |
| `MATCHED` | Requirements matched to profile evidence | Matching |
| `QUEUED_FOR_AI` | On the evaluation queue | Enqueue |
| `AI_EVALUATED` | Advisory evaluation stored | Evaluation worker |
| `NEEDS_MANUAL_REVIEW` | Evaluation retries exhausted | Evaluation worker |
| `PROCESSING_ERROR` | A stage failed and needs support | Stage worker |
| `MANUALLY_REMOVED` | Removed or dismissed by the owner | HTTP API |
| `EVALUATING`, `RETRY_WAIT` | In the enum; in practice these are statuses of a row in `evaluation_queue`, not of the job | Not set on jobs |
| `DEFERRED_BUDGET` | In the enum; since migration 060 a budget deferral is a row in `evaluation_budget_deferrals` and the job keeps its state | Not set |
| `SEMANTIC_SHORTLISTED`, `EVALUATED`, `REJECTED_AFTER_EVALUATION` | Older values kept for historical rows | Not set |

[`AGENTS.md`](../AGENTS.md) describes the flow with conceptual names. They map to stored values as follows: DISCOVERED is a row in `raw_job_observations`; NORMALIZED is `RAW_STAGED`; GATE_PASSED is `PREQUALIFIED`; EVALUATED is `AI_EVALUATED`.

### Re-routing a matched job

A routing task can finish after the job was matched: a routing replay after a router rule change, a late or repeated task, a re-route after lane content changed. The router then stores its lane decision and lane, and leaves the job state as it is when the job stays in a lane and is `MATCHED`, `QUEUED_FOR_AI`, `DEFERRED_BUDGET`, `EVALUATING`, `AI_EVALUATED`, `EVALUATED`, `NEEDS_MANUAL_REVIEW`, or `UNMATCHED` by the matcher. It keeps the stored reason too. A re-route that finds no lane still sets `UNMATCHED`.

A job that is `LANE_ROUTED` while its latest match run is `COMPLETED` for the current version was put back by such a route. The match seed re-matches it once no match task is outstanding, under the identity of the run it replaces (`rematch-<match run id>`), so a completed earlier match task cannot suppress it.

### A job past the gate whose gate result changes or is stamped

The stored state follows the current version's latest gate result only where the result stops the job. `HARD_REJECT` gives `HARD_REJECTED`. `NEEDS_VERIFICATION` with a result that is not routable (`isRoutableWorkabilityVerification`) gives `NEEDS_VERIFICATION`. A changed result (PASS to either) sets that state in `runHardGates`, the existing writer. A version-refresh stamp of an unchanged result also brings a job found past the gate (`STATES_PAST_GATE`: `LANE_ROUTED`, `MATCHED`, `QUEUED_FOR_AI`, `EVALUATING`, `AI_EVALUATED`, `EVALUATED`) back to that state, unless the stored gate row is an availability/feed flag (`facts_conflict`), which keeps its state by design. No stored match, decision or score is cleared by the stamp. `NEEDS_VERIFICATION` with a routable result (an open work mode, territory, location, office-day or travel fact) is not a conflict: the job continues through routing and matching and may be `MATCHED` or later while its gate result stays `NEEDS_VERIFICATION`, with eligibility `VERIFY`. The post-drain and pre-drain zero check `job_past_gate_with_parked_or_rejected_result` counts a live job in a past-gate state whose current version's latest gate result is `HARD_REJECT` or non-routable `NEEDS_VERIFICATION` (flagged jobs excluded), with the decision as `detail`; the next gate-version refresh of the job clears it.

### Blocked decisions

A `DECIDE_RECOMMENDATION` task that finds no current match it needs queues one and waits as `BLOCKED_DEPENDENCY`, with `repair_action = MATCH_PROFILE_EVIDENCE`. A completed match wakes it (an AI enqueue waiting on the same match still waits for the decision). The seeding pass covers every other case, rows stored earlier with a sentence as `repair_action` included: it wakes the task once the job has a current match, no longer needs one, or has a newer version. The post-drain zero check `blocked_task_on_decided_job` reports a blocked task of any type on a live job that has a current decision. Two named exceptions are reported by name, count and ids and do not fail the check (`reportedNotCounted`, printed by `check_integrity`): the AI score cut-off wait (`ai_score_cutoff_wait`), and `lane_routing_waiting_on_content`, a `ROUTE_LANE` task `BLOCKED_DEPENDENCY` on `JOB_CONTENT` with `repair_action = FETCH_OR_PROVIDE_FULL_POSTING` on a job that is neither `MANUALLY_REMOVED` nor `HARD_REJECTED` and has no `FETCH_JOB_CONTENT` task of any status (matched by `canonical_job_id`, by the `job_version_id` of any version of the job, or by an observation of the job). Nothing in the pipeline can release such a task until the owner approves a fetch, and closing it would raise `stage_result_older_than_rule_version`, so it stays visible by count and ids instead of failing the check; a task that fails any one of those conditions is counted as before (`laneRoutingWaitingOnContent.integration.test.ts`). The check has no other terminal-state filter. The pass reopens only decision tasks: another blocked task the check reports (for example one left on a replaced job version while waiting for posting content) waits for its own repair or for an operator.

### Closing the blocked tasks the check counts

Nothing in the worker closes four kinds of blocked task that `blocked_task_on_decided_job` counts: the seeds skip a version blocked on `JOB_CONTENT`, and the reopen pass wakes only decision tasks. `scripts/close_stale_blocked_tasks.ts` (`npm run tasks:close-stale-blocked`; rules in `src/tasks/blockedTaskClosure.ts`, wiring in `src/app/staleBlockedTaskClosure/`, the write in the `orchestration` repository, `closeBlockedPipelineTasks`; the read of a fetch task's source URL, of which only the host is kept, in the `sourcing` repository `src/platform/persistence/sourcing/`, owner of `raw_job_observations`, handed in by the app) closes them as a recorded no-op: `status = COMPLETED`, `completed_at` set, the reason in `repair_action`, and `blocked_on`, `last_error`, `attempt_count`, the payload and the attempt rows kept. `blocked_reason` becomes `CLOSED_BY script:close_stale_blocked_tasks reason=<code> at=<UTC time>; was: <earlier reason>`, so a reader sees who closed it, why and when. The check is not changed. The plan reads the check's own rows (`listBlockedTasksOnDecidedJobs`, which `blockedTasksOnDecidedJobs` also uses), so the two cannot drift; the AI score cut-off wait is left out as in the check.

| Group | Tasks | Reason code (`repair_action`) |
|---|---|---|
| 1 | `ROUTE_LANE`, `EXTRACT_QUOTED_REQUIREMENTS`, `PUBLISH_EMBEDDING`, `MATCH_PROFILE_EVIDENCE`, `DECIDE_RECOMMENDATION` blocked on `JOB_CONTENT` for a job version that is not the job's latest (the job replaced it) | `SUPERSEDED_BY_REPLACED_VERSION` |
| 2 | `FETCH_JOB_CONTENT` with no `blocked_on`, owned through `payload.observation_id`, on a job with a current decision AND complete content for its latest version (`decidableJobVersionSql`: description `COMPLETE` plus source content evidence). Closing requests nothing; the command prints the host of the source URL and flags every host that is not LinkedIn. A fetch task on a job without complete content is left blocked: its failure is what keeps snippet expiry (`fetch_infra_failure`, `src/ingestion/snippetExpiry.ts`) from archiving the job (invariant 1) | `FETCH_NOT_NEEDED_JOB_DECIDED` |
| 3 | The same five stage types blocked on `JOB_CONTENT` for the job's latest version, where the job is `UNMATCHED` and its decision needs no match. Every other state (`PREQUALIFIED`, `ROUTING_DEFERRED`, routable `NEEDS_VERIFICATION`, ...) is still worked on by the route and embedding seeds and is left alone | `CONTENT_WAIT_ON_DECIDED_JOB` |
| 4 | Any counted blocked task, of any type and any wait, whose job is `MANUALLY_REMOVED` (removed through `DELETE /api/v2/jobs/:id` before that endpoint closed the job's tasks itself). Nothing about the content or the decision matters: the owner removed the job. Same dry run, apply, risen-check and seed re-selection rules as groups 1 to 3 | `JOB_MANUALLY_REMOVED` |

Anything the check counts that fits no group (another wait, another task type, content not complete, a state other than `UNMATCHED`, a latest version whose decision does need its match, a task owned by more than one job) is printed as unclassified and not closed. The four codes are in `DESIGNED_COMPLETION_REPAIR_ACTION_PREFIXES` (`src/tasks/designedNoOps.ts`), so a closed row is not a `task_completed_without_result`.

The closures of groups 1 to 3 are reopenable, exactly like `SUPERSEDED_BY_GATE_OUTCOME`, `SKIPPED_JOB_IS_LEAD` and `SKIPPED_CLOSING_DATE_PASSED`: `enqueuePipelineTask` and the seeds reopen a `COMPLETED` row carrying one of the three codes of groups 1 to 3 to `PENDING` (`repair_action`, `blocked_on` and `completed_at` cleared) when the same task key is needed again. A closure is therefore "closed until a seed or enqueuer needs that same key again", and it never suppresses needed work: a replaced version that becomes the latest again (the content hash is reused), or evidence that arrives on the same version, gets its stage task. A reopened task that blocks again is counted by the check again, which is the signal that it needs its own repair. While closed, a group 3 row no longer shows in the support issues view (migration 112 lists only `DEAD_LETTER` and `BLOCKED_DEPENDENCY`); the job is decided `UNMATCHED` and the task reopens if needed.

`JOB_MANUALLY_REMOVED` (group 4) is NOT reopenable: a removal is the owner's decision, so `enqueuePipelineTask` and the seeds leave the closed row alone (the seeds also skip a `MANUALLY_REMOVED` job). It is also what `DELETE /api/v2/jobs/:id` records itself: in the SAME transaction as the state change, `closeOpenTasksOfRemovedJob` (`src/app/jobRemoval/`) reads the ids that name the job in task payloads from the `catalog` module (`listJobTaskOwnerIds`: the job, its versions, the observations of those versions) and `closeOpenPipelineTasksOfJob` (`orchestration` repository, the only writer of `pipeline_tasks`) closes every task of the job in status `PENDING`, `RETRY_WAIT` or `BLOCKED_DEPENDENCY` (payload `canonical_job_id`, `job_version_id` or `observation_id`) as `COMPLETED` with `repair_action = JOB_MANUALLY_REMOVED` and `blocked_reason = CLOSED_BY api:v2:DELETE /jobs/:id reason=JOB_MANUALLY_REMOVED at=<UTC time> from=<earlier status>; was: <earlier reason>`. A `RUNNING` task is held by a worker whose stage handler records the removal (`JOB_REMOVED`); `COMPLETED` and `DEAD_LETTER` tasks are out of the queue and unchanged. The response carries `closed_tasks`. If the closure fails the state change rolls back. `evaluation_queue` rows of the job are NOT cancelled by the endpoint (the `evaluation` owner exposes no cancel function); that is a follow-up.

The dry run IS a simulated apply: the command runs the closure itself (lock, plan again, close, measure) in a transaction that it always rolls back (`withTransactionSession(..., commit = false)`; the first line of the output says so), so the database is unchanged and what it prints is what `--apply` would do. It prints, per group, `would close N, would cause risen checks: <names or none>`, the task types, task and job ids cut to 8 characters and the check's count before and after (simulated). Two measurements decide what a run may close, both reusing the repository's own code instead of copying a rule:

- Every zero check and the ranking integrity report are read before and after. If closing everything raises a check, each task is closed alone (undone with a savepoint) and measured; a task that raises a check by itself is left out as `CLOSURE_WOULD_RAISE_CHECK` (for example an `UNMATCHED` / `POLICY_NO_MATCH` job with a published embedding and a lane decision from an older router rule, whose blocked `ROUTE_LANE` task is what keeps `stage_result_older_than_rule_version` from counting it), and the rest closes.
- The seeds are read, not run: `seedRecoverablePipelineTasks` with `selectOnly` executes the seeds' own selection queries (the `ROUTE_LANE`, `PUBLISH_EMBEDDING`, `EXTRACT_QUOTED_REQUIREMENTS`, `MATCH_PROFILE_EVIDENCE` and `DECIDE_RECOMMENDATION` seeds, with `includeRoutingDeferred` as the workflow worker uses it) and enqueues nothing. A closable task whose job version one of them selects again is left out as `SEED_WOULD_REOPEN`, because the seed would queue that version again, the task would block on the same content and the check would count it again; the command prints the count and the 8-character ids. Closing removes the exemption `notBlockedOnJobContentSql` gives a blocked version, so this read is made after the closure, in the rolled-back (or, for the final check, still uncommitted) transaction. The `FETCH_JOB_CONTENT` seeds are not read: a group 2 job already has complete content and a decision.

`--apply --confirm-workspace=<uuid>` does the same run in one transaction and commits it only when nothing is left over: it closes up to `--max-tasks` (default 100; the rest is reported as truncated), locks the closable rows (`FOR UPDATE`), makes the whole plan again and closes only a task that is still blocked and still in the group it was planned in (the rest are reported as skipped). After the closure it reads every zero check and the ranking integrity report again and reads the seeds again; if any check other than the one being repaired rose, or a seed would still reopen a closed task, it throws `ClosureRegressionError` and the transaction rolls back (nothing is written). Run it with the workers STOPPED: a concurrent score write changes the ranking report and refuses the run (safe, not silent). Both modes set `SET LOCAL lock_timeout = '5s'` and `statement_timeout = '120s'` (a held row fails the run instead of queueing behind a worker), lock only the capped batch (the first `--max-tasks` of the closable tasks that are not left out as `SEED_WOULD_REOPEN` / `CLOSURE_WOULD_RAISE_CHECK`, so those do not use up the cap; the trials that find them are undone at once and hold no lock) and print the run's duration. The simulation cannot commit by construction: everything inside the dry run goes through `guardDryRun`, an ALLOW-LIST: comments and string literals are stripped, a second statement (a `;` before the end) is refused, and only SELECT, WITH, INSERT, UPDATE, DELETE, VALUES, TABLE, LOCK, SAVEPOINT, RELEASE, ROLLBACK TO and SET LOCAL pass; anything else (BEGIN, COMMIT, END, ABORT, a plain ROLLBACK, SET without LOCAL, DO, CALL, COPY, DDL, ...) or a second connection throws `DryRunWriteEscapeError` and the transaction is rolled back. The select-only seed read never seeds the lane registry (`seedIfEmpty: false`; seeding upserts lane revisions with their own BEGIN / COMMIT): a workspace without registry lanes is refused with a message, not seeded. Its read limit is a fixed 5000 rows per seed (not an environment value); when a seed hits it the dry run prints a NOTE and `--apply` REFUSES (a candidate beyond the limit could be missed, so the closure cannot be shown to last). A reopened closure keeps its audit note: the reopen statement writes `REOPENED_AFTER_CLOSURE: <the CLOSED_BY note>` (and the error it had) into `last_error`, since it clears `blocked_reason`. A job's own closure is never the end of its history: support view 112 lists only `DEAD_LETTER` and `BLOCKED_DEPENDENCY` tasks, so a closed group 3 row no longer appears there; that is intended, because the job is decided `UNMATCHED` and the row reopens when it is needed.

### Re-extracting a named job version with a stale requirement set

The automatic EXTRACT seed selects a version whose active requirement set an older `DETERMINISTIC_EXTRACTOR_VERSION` made, but its task key (`...:<extractor version>:repair`) can already exist as a `COMPLETED` no-op, so the enqueue is deduplicated for good, and `scripts/replay_requirement_extraction.ts` refuses production. `scripts/reextract_stale_requirements.ts` (`npm run reextract:stale`; rules and queries in `src/tasks/staleRequirementReextraction.ts`, wiring in `src/app/staleRequirementReextraction/`) is the reviewed repair for named versions: `--job-version=<uuid>` (repeatable, at most 10). For each it queues ONE `EXTRACT_DETERMINISTIC_REQUIREMENTS` task through the worker's own task builder (`enqueueStaleRequirementReextraction` in `src/tasks/stageTaskWorker.ts`) with `reprocess`, `repair_existing_state` and `stale_requirement_set_id = <active set id>`, so its key carries the variant `reextract-<set id>` (the variant the MATCH guard uses; a repeat queues nothing more). It writes only that task row. The worker performs the extraction (a current-version run and a new active set), and the post-complete hook queues the re-match for a job in a re-matchable state. A version is refused, reported with its reason and never queued, when it is not the job's latest (`NOT_LATEST_VERSION`), has no active set, its set is already current (`ACTIVE_SET_ALREADY_CURRENT`), its job is `HARD_REJECTED`, `MANUALLY_REMOVED` or `UNMATCHED` with `POLICY_NO_MATCH`, its content is incomplete (`CONTENT_INCOMPLETE`, the task would block on `JOB_CONTENT`), or another EXTRACT task is open (`OTHER_OPEN_EXTRACT_TASK`); an open task already keyed for this stale set is reported as `ALREADY_QUEUED`. Exit code 1 on any refusal unless `--allow-partial`. The target and safety flags are those of `close_stale_blocked_tasks.ts` (`--target replay|production`; production needs `--confirm-production --expect-branch=<id> --confirm-workspace=<uuid>`). The default is a dry run: the enqueue runs through the dry-run statement guard in a transaction that is always rolled back, and the output lists, per version, ids, state, set extractor version and the task key, plus the zero checks (phase post) before and after. `--apply --confirm-workspace=<uuid>` commits the same run, only when no zero check rose and, without `--allow-partial`, no version was refused. Tests: `staleRequirementReextraction.integration.test.ts`.

### Decision values

| Fact | Values | Owner |
|---|---|---|
| Gate result | `PASS`, `NEEDS_VERIFICATION`, `HARD_REJECT` | `policy` |
| Eligibility | `ELIGIBLE`, `VERIFY`, `INELIGIBLE` | `decision` |
| Outcome | `PRIORITY`, `REVIEW`, `TRACK`, `SKIP` | `decision` |

### Status buckets

The owner sees one bucket per job. The view `v_job_status_buckets_scoped` computes it; the list is `JobStatusBucketSchema` in `src/contracts/jobStatus.ts`.

`APPLY_NOW`, `REVIEW_AWAITING_AI`, `REVIEW_EVALUATED_NOT_READY`, `TRACK`, `NEEDS_VERIFICATION`, `PROCESSING`, `SKIP`, `TECHNICAL_ERROR`, `REJECTED`, `UNMATCHED`, `REMOVED`.

### Availability

Whether a posting is currently open is decided in one place: `assessAvailability` in `src/decision/availability.ts`. The view `v_job_availability_current` states the same rule in SQL, and a parity test fails if the two differ. Every list reads that view's `availability_current` field. No list or script works it out for itself.

| Moment | What happens |
|---|---|
| Seen in the employer's feed, or its page shows the posting | Open, valid for 7 days. Each sighting extends it |
| Day 7 passes with no sighting | Hidden from every list and counted as "awaiting re-check". A re-check task is queued |
| Re-check finds the posting | Open for 7 more days |
| Re-check gets a clear closure: the page says not found or no longer accepting, or the feed was read successfully and the job is absent twice in a row | Archived the same day as closed |
| Re-check cannot tell: timeout, server error, paywall, login | Retried up to 3 times over 3 days, then archived as not confirmable |

A manual same-day check of a chosen job list (`scripts/check_availability_now.ts`, replay copies only; plan mode unless `--apply`) reads each posting link once, never a LinkedIn, aggregator or job-board link, and stores availability evidence through the same re-check. It queues nothing, changes no job fact, never archives, and its reads count for neither the retries nor the archive health check. An apply is bound to the confirmed plan. It can take the page reader's verdict back to cannot-tell, never the other way; the automatic re-check does not use that rule.

Posting age decides nothing about whether a job is open (owner decision 2026-11-27). The gate never rejects or holds a job for its age, whatever the freshness preference says, and the `FRESHNESS` readiness check is information only: importance `PREFERRED`, never blocking, holding or expiring readiness. Age still lowers the ranking freshness score, and the age archive rule (three calendar months, `docs/job-archiving.md`) is a lifecycle rule.

A passed closing date is not a closure (owner decision). The job is hidden (`availability_closing_date_passed`: not current, state `UNKNOWN`) and a re-check is queued, whether or not the posting was ever verified. Only a re-check can close it. The decider records the `AVAILABILITY` readiness check as `NEEDS_VERIFICATION` (`CLOSING_DATE_PASSED`), so the date never changes a stored outcome, and a readiness result expires no later than a closing date still ahead. A re-check that confirms the posting open at or after the date supersedes the date (an assumption, not an owner decision); a sighting by ingestion alone does not.

While the date stands the job is also absent from Verify then apply (the list says how many), gets no new AI queue row, and a row queued earlier waits unclaimed; its state and outcome do not change. A re-check never archives it for being unreadable: it is read again every 7 days. The zero check `closing_date_job_in_list_or_queue` runs the app's own list queries and looks at the queue. All, the status buckets and the counts keep showing the job under its stored outcome, marked "closing date passed" (owner decision, 1 December): the dashboard reads `availability_closing_date_passed` from the view and writes nothing, the API adds `closing_date_passed` to shortlist, rejected and application rows, and the desktop app shows the mark. A dashboard count's mark is taken from the rows that count counts; the Verify then apply, Review and Track headers count lists without passed-date jobs and carry no mark. The Archive list and the legacy `/api/jobs` are not marked.

The automatic re-check never requests a link the manual check never requests (`src/ingestion/availabilityCheckLinks.ts`: LinkedIn, MyCareersFuture and other aggregators, job boards), redirects included. Such a job is not queued, counts no failed read, is never archived by the re-check and stays hidden once its window or date has passed. Feed reads go to the employer's board API and are outside the aggregator and job-board part of this rule; the LinkedIn rule below covers them too, and a feed that leads to LinkedIn counts as no read.

**No automated request goes to LinkedIn** (owner decision; the owner's own browser export is not an automated request). `src/platform/security` holds the one host list (LinkedIn, `lnkd.in`, its media CDN) and the guard asked before every request and redirect hop: the posting fetcher (`fetchSafe`, which no caller can switch off), the gate's work-mode page read, the source adapters and the legacy URL check. A posting fetch stopped this way is `BLOCKED: LINKEDIN_NOT_REQUESTED`, which is not a content outcome. A LinkedIn job is never archived for being unread, and "LinkedIn job" has two definitions. For the re-check it is the one link the re-check would read (`v_job_recheck_link`, migration 129: the current version's preferred observation, else the job's link): such a job is neither queued nor counted, while a job with a LinkedIn link elsewhere whose re-check link is an employer page is re-read and can be archived after failed reads of that page. For both snippet archive rules it is wider: any link of the job or of any observation on LinkedIn, or a fetch stopped this way; they skip it and report the number. `cleanup_expired_jobs.ts` and `sync_linkedin_saved.ts` refuse to run. A lapsed job whose re-check link is on LinkedIn stays hidden until the owner's next saved-jobs export, and the app shows how many there are; unsaved LinkedIn jobs and manual links are not in that export. One with a passed closing date stays hidden even after an export (only a re-check supersedes the date, and it is never re-checked); the app counts those separately. SearchAPI (a third party, not covered by the guard on LinkedIn's hosts) stays off: `SEARCHAPI_LINKEDIN_ENABLED=false`.

**Rules for requests to posting hosts** (owner decisions, 10 Dec; all in the posting fetcher `fetchSafe` in `src/ingestion/jobContentFetcher.ts`, which the employer-board fallback also uses, so they hold for every read of a posting):

- *Email click-tracking links are never requested*, in any workflow, on the first hop or on any redirect hop. `src/platform/security/emailTrackingRequests.ts` holds the explicit list of email-provider click hosts (`awstrack.me`, `sendgrid.net`, `list-manage.com`, `mandrillapp.com`, `sparkpostmail.com`, `mailgun.org`, `hubspotlinks.com`, `hubspotemail.net`, `mjt.lu`, `sendibt2.com`, `sendibt3.com`, `rs6.net`, `exct.net`, `createsend.com`, `customeriomail.com`, `klclick.com`, `klclick1.com` to `klclick3.com`, `pstmrk.it`, `cmail1.com` to `cmail20.com`, `amazonses.com`, `activehosted.com`; each and every subdomain) and the guard, like the LinkedIn guard: no caller can switch it off. It also stands in front of `fetchRefusingLinkedIn`, the work-mode page read and `verifyUrlLive`. A tracking link is never unwrapped by decoding it. The local decoding of `google.com/url` and Outlook safelinks stays (no request to the wrapper), and the decoded target must pass every check. A posting fetch stopped this way is `BLOCKED: TRACKING_LINK_NOT_REQUESTED`: nothing was learned, like `LINKEDIN_NOT_REQUESTED`. The task ends `BLOCKED_DEPENDENCY` and the job waits for content; it is not a retry, a dead letter or a rejection. A job is never archived because a link was refused: the availability re-check treats tracking links like LinkedIn links (`blockedLinkReason` returns `TRACKING_LINK`, so no re-check is queued, and a refusal by the fetcher ends the re-check as `LINK_NOT_READ`, never as a cannot-tell read), and the snippet archive rules skip a job whose link is on a tracking host or whose fetch was stopped this way (`linkedInJobSql`).
- *Pacing per host*: at least 1 second between requests to a host, and at least 3 seconds for MyCareersFuture (`mycareersfuture.gov.sg` and its subdomains share one slot). The slot map is per process and shared by all worker lanes. MyCareersFuture pages: workflow fetches read them only for jobs already in the database (a `FETCH_JOB_CONTENT` task names the stored observation's own link, and nothing lists or searches the site). The manual-application page (`/fetch-description`) may fetch a link the owner pastes herself once, on her request, with the same 3 s pacing and the same stop-on-refusal breaker (owner decision, 10 Dec). Tracking links are refused everywhere, the manual page included (it answers 422 with a plain-text message).
- *Stop on refusal*: when a host answers 429 or 403 or sends `Retry-After`, no further request goes to that host for the rest of the process (`FetchHostBreaker`; every host, the employer-board APIs included). No retry with other headers, no change of user agent, no proxy. The remaining tasks for the host return to `RETRY_WAIT` without using an attempt, at least 15 minutes later, like a rate-limited model call (`RATE_LIMITED:` in `last_error`); none is failed, dead-lettered or rejected. A stopped host stays stopped until the process ends, so a long-running API process answers `/fetch-description` for that host with an error until it restarts. The worker summary lists the stopped hosts, the answer that stopped each and the requests not made (`postingHostsStopped`: host names and counts only).

A confirmed closure is `availability_confirmed_closed` in `v_job_availability_current` (migration 125): the stored status is `CLOSED` and the closure does not rest only on a manual check that read it from page wording and asked for a check by hand. Readers use that column and do not repeat the rule. A passed date, a lapsed window and an unknown status are never confirmed closures.

An expired window is "unknown", never "closed". Saved, applied and held jobs are never archived automatically, and an archived job that reappears is restored. The rule and the list filtering are built; the automatic re-check and archive are in progress.

### Unknown facts

A job with an unknown workability fact (work mode, hiring territory, office days, travel) is not stopped and not rejected.

1. The fact is resolved automatically where the data exists: structured feed fields, or the posting text re-read by the availability re-check.
2. If it stays unknown, the job continues to matching and decision with the question left open.
3. A question is raised to the owner only when the job ranks in the top 20.
4. A job that is unresolved for 28 days and never reaches the top 20 is archived as not confirmable. This is reversible and is not a rejection.

#### What counts as evidence in the hard gate (gate-2026-12.1)

- **A listing label is not evidence.** A label such as "(On-site)" in the listing location, or a structured `workplace_type` of `ONSITE`, with posting text that does not state a work mode, gives `NEEDS_VERIFICATION` with `GATE_UNKNOWN_WORK_MODE`. The evidence names the label and says the text does not state a work mode. No new reason code was added (`src/contracts` is unchanged apart from `GATE_VERSION`).
- **A rejection quotes the posting.** Where the gate result is built (`evaluateHardGatesForJob`, `src/pipeline/postingQuoteRule.ts`), a `HARD_REJECT` whose evidence holds no quote the posting record contains (text, title, company, listing location, the `quote_text` of requirements, never their engine-written `requirement_text`) becomes `NEEDS_VERIFICATION`. A quote is at least 6 characters at word boundaries. A recorded user confirmation of any source type counts only as the exact evidence line of an applied confirmed fact (the global gate alone no longer rejects on a confirmed fact; the persisted-requirement gate does). Routing of the downgrade: the work-mode codes -> `GATE_UNKNOWN_WORK_MODE`; `GATE_JOB_LOCATION_MISMATCH` and `GATE_LOCATION_RESTRICTED` -> `NEEDS_VERIFICATION_LOCATION_DETAIL`; `GATE_TRAVEL_ABOVE_LIMIT` -> `NEEDS_VERIFICATION_TRAVEL`; `GATE_REMOTE_TERRITORY_RESTRICTED` -> `NEEDS_VERIFICATION_HIRING_TERRITORY`; every other code is parked as plain `NEEDS_VERIFICATION` (not routable; listed in `docs/data-contracts.md`). The downgrade resets the rule's stated facts. The engine's own policy sentence stays in the evidence as what the rule found, not as a quote. Since gate-2026-12.3 the stored evidence of a standing rejection is narrowed to its trigger (see the gate-2026-12.3 entry): it is a posting sentence, a labelled field line (`Job title: "..."`, `Employer name: "..."`, `Job location: "..."`, `Listed compensation: "..."`) or, when the posting holds no sentence for the rule, a `Rule basis (not a posting sentence): ...` line.
- **Null office days never reject.** `GATE_HIGH_OFFICE_DAYS` needs office days the posting states. The `ONSITE` default of four days is not a stated count.
- **Hybrid with N stated office days** is `HYBRID` with N days. It is rejected only for `GATE_HIGH_OFFICE_DAYS`, with that sentence as the quote and without `UNWORKABLE_LOCATION_MODEL`.
- **"Remote globally"** (or "Remote worldwide") in the posting opens the location rule beyond the US, so a posting that hires people based in Singapore passes even when the listing location says "United States (Remote)". A location rejection quotes the posting's location statement.
- **A residency rejection quotes its one sentence (gate-2026-12.2).** `evaluateMobilityMatch` (`src/policy/stage3PolicyEngine.ts`) returns the one posting sentence that triggered a residency or hiring-restriction rejection (`evidence_quote`, verbatim, at most 300 characters); `evaluateHardGatesForJob` stores that sentence, never the description. **"Based in X" or "residents of X" alone never rejects, on any posting, global or not**: it gives `NEEDS_VERIFICATION` with `NEEDS_VERIFICATION_LOCATION_DETAIL`. Only an explicit requirement rejects: "must reside in", "must live in", "must be based in", "must be located in", "must be resident in", "required to reside in / live in / be based in / be located in", "only residents of", "only candidates based/living/residing/located in", "residents of X only"; the explicit sentence must itself exclude the home base. A negated sentence ("not required to live in Germany", "no need to be located in") is no requirement. A sentence that names no place ("must live in a timezone close to UTC") is held, not rejected. A sentence that names places rejects only when none of them is or contains the home base. An explicit "must be based in X" on a job whose own location is the home base is held (the posting contradicts itself). The place list of an explicit sentence is split on "or", "and", "/", "&" and commas; it rejects only when every listed place is a known territory or region and none is or contains the home base ("Germany or Asia" holds, "Germany or France" rejects); a part that cannot be classified ("Germany or Narnia") holds. Also held (never rejected), with `NEEDS_VERIFICATION_LOCATION_DETAIL` and the quoted sentence: a list of more than 20 places; a list that runs past the 300-character window with no continuation word; a later ";" clause of the same sentence that names the home base; and more than 100 distinct explicit sentences in one posting. ";" is no longer a sentence boundary for this rule (the clause up to the full stop is one sentence, and is what is quoted), and the "either" and "nor" list words were removed as redundant ("or" already splits). All holds carry the quoted sentence with `NEEDS_VERIFICATION_LOCATION_DETAIL`; `NEEDS_VERIFICATION_HIRING_TERRITORY` is used only when no sentence can be quoted. The "does not hire in / not eligible for / excludes / cannot employ <home base>" exclusion is unchanged. When no single sentence can be quoted the result is `NEEDS_VERIFICATION_HIRING_TERRITORY`. The mobility hold is kept as `pendingVerification` and does not return early, so a later deterministic rejection (employer exclusion, compensation floor, persisted requirements) still wins; a later work-mode, office-day or travel hold overwrites it. The location-field rule is untouched. The bump to `gate-2026-12.2` makes the refresh re-gate the live gated jobs.
- **Every hard rejection stores its own one-sentence posting quote (gate-2026-12.3).** After `enforcePostingQuote` has decided, `narrowRejectEvidence` (`src/pipeline/gateEvidenceQuote.ts`) rewrites the evidence of a result that is still `HARD_REJECT` to the one posting sentence that holds each trigger (verbatim, original case, at most 300 characters). A title, employer-name or location trigger quotes that field line and says so (`Job title: "..."`). The employer exclusion no longer stores the whole description (name list: the employer name; staffing model: its one sentence) and the compensation floor stores the posting sentence that states the pay, else the listing's compensation field. A rule-generated line ("Travel above N%", a policy sentence) is dropped when a posting line exists and is marked `Rule basis (not a posting sentence)` when none does. Status, codes and workability facts are never touched, so no decision changes; `evidence_quotes` stays a flat array of strings (no per-code index, no migration, no read-model change). Proof: `src/tests/pipeline/gateQuotePerCode.test.ts`. A job re-gated on the flag path (a `NEEDS_VERIFICATION` flag with `facts_conflict`) keeps its stored evidence and gets the new lines added beside it, so old and new evidence can both appear until it is gated again.
- **A `GATE_VERSION` bump** makes the version-refresh re-gate pick up every job whose stored gate result carries an older version. Unchanged outcomes are only stamped; changed ones are reset to be gated again. The re-gate requests no posting page (`pageReadHosts` is empty outside the approved page-read pass).

### Awaiting content

A live job that is not hard-rejected and whose posting text has not reached the completeness rule (`description_quality_status` is not `COMPLETE`, or the only evidence is a bare Gmail alert) has no gate result, lane or recommendation in any list. It waits as "awaiting content" until its posting is fetched. The view `v_job_content_state` states the rule once; `v_canonical_shortlist_scoped` and everything built on it exclude waiting jobs, and `v_job_awaiting_content_scoped` lists them with the state of their fetch task. Stored decisions are kept, so a job returns to the lists when its content is complete. `scripts/check_integrity.ts` fails when a waiting job still carries a gate decision, lane or recommendation.

### Leads

A job known only from job boards or aggregators is a **lead**. It stays stored with its observations, decisions and history, is never rejected or deleted for being a lead, and is left out of every ranked list, the shortlist, Review, Track, Apply Now, Top 10, the AI queue and the review draw.

The view `v_job_lead_state` (migration 123) is the one definition; no list, script or module keeps its own. `is_lead` is true when all of these hold:

1. Some sighting of the job is on a job-board or aggregator host, or comes from a job-board source. A sighting is the job's link, or the source link, apply link or source name of any observation of any version (and of the observation it was derived from).
2. No observation is the employer's own posting: an employer source (Greenhouse, Lever, Ashby, Workable, SmartRecruiters, Workday, employer website) whose source link is not on a job board or aggregator.
3. No observation was provided by the owner: LinkedIn or MyCareersFuture saved export, manual import, pasted description.
4. No sighting is on a host or source marked `NOT_LEAD`: LinkedIn (owner decision) and, while the owner has not decided, MyCareersFuture.

Every host and source entry is a row of `v_job_lead_rules`; changing the MyCareersFuture row from `NOT_LEAD` to `AGGREGATOR` makes those jobs leads. A job stops being a lead as soon as the employer's or the owner's posting is observed, and returns to the lists with its stored artifacts.

`v_canonical_shortlist_scoped` excludes leads, so every view built on it does. The AI enqueue, the evaluation queue selection and the review draw ask the `catalog` module (`listLeadJobIds`, `isLeadJobVersion`); unstarted queue rows of a lead are marked `SUPERSEDED`. The blind review draw counts the leads it leaves out under their own reason, `LEAD_JOB_BOARD_OR_AGGREGATOR`; its LinkedIn exclusion is a separate rule. Hard gates, lanes, matching, decisions and content fetches run for leads as for any job. The must-be-zero check `lead_in_list_or_queue` fails a post-drain reconcile when a lead is in a list or the AI queue.

The superseding does not wait for the owner's AI switch: the pipeline worker (any run that includes `ENQUEUE_EXPLANATION`) and `scripts/evaluate_queue.ts` do it while the switch is closed too, so a held queue never keeps a lead. The `aiWork` counts leave leads out. A waiting enqueue task of a lead completes without queueing and is never blocked on the cut-off. An application handoff, a document draft preflight, a document currentness check and the scoped pilot's `aiHold` name a lead as `JOB_IS_LEAD`.

A job already queued when it becomes a lead keeps its state, normally `QUEUED_FOR_AI`; no job status is rewritten and its superseded row stays as history. When it stops being a lead, the recoverable seed reads that row and creates a new enqueue task (`lead_superseded_queue_id` in the task context), so the completed earlier task does not hold it back; the switch, cut-off and lane budget apply as for any job. The integrity check for nonterminal jobs without work does not count such a job while it is a lead, while the switch or cut-off admits no AI work for it, or after the AI budget deferred it; otherwise it counts it until the seed has queued it. An enqueue task that finds its job has become a lead completes as `SKIPPED_JOB_IS_LEAD` without queueing, and the same task identity is reopened when it is enqueued again. The post-drain must-be-zero check `returned_lead_not_queued` reports an eligible job with an AI outcome that is no longer a lead and was left unqueued: while the switch admits it, or, whatever the switch says, when its new task has completed without queueing it.

A live job is therefore in exactly one of: a status bucket, awaiting content, or `v_job_leads_scoped` (live, content-complete, not hard-rejected or removed leads). A hard-rejected or removed lead stays in its audit bucket. A lead the owner saved to the application tracker stays there, marked as a lead.

Until migration 123 is applied the code treats no job as a lead, says so in the log, and the check reports that it was not evaluated (`scripts/check_integrity.ts` prints `NOT EVALUATED`, not `OK`).

### What blocks a job

A mandatory requirement blocks a job only when it is a degree or credential that the matcher compared with the profile and found short, and the posting does not accept an equivalent. A free-text requirement with no supporting evidence does not block: it lowers coverage. Job duties, and skills in a posting with no section headings, are not mandatory unless the item itself says so.

Task status (pending, retrying, failed) and job status (rejected, review, priority) are different things. Task status belongs to `orchestration`. A failed task never changes a job's decision.

### Preference domains and currentness

A user's preferences are stored as independent **domains** in `workspace_user_preference_*` (owner `profile`, module `src/modules/profile/`). Each domain has one immutable revision per change and one active revision. The registry (`src/modules/profile/domain/preferenceDomains.ts`) names every domain of ADR 0002: `stage3`, `stage3_ranking`, `lane_intent`, `work_mode`, `work_mode_ranking`, `work_rules`, `title_rules`, `roles`, `sectors`, `lists`, `ai_budget`, `sources` and `schedule`. Only `stage3` and `lane_intent` have a validator and stored revisions today; saving any other domain is refused until its validator is registered.

Each stage that reads preferences lists the domains it reads, as a constant (`STAGE_PREFERENCE_DOMAINS`, `src/modules/profile/domain/stagePreferenceDomains.ts`). The stage pins only those domains in its preference context (`resolveWorkspacePreferenceContext`), so the context id is a hash over the stage's own domains. Production currentness today compares that context id: the lane router's stored route is current when its `preference_context_id` equals the id the router would pin now (`readCurrentLaneContext`, `src/tasks/pipelineTaskCurrentness.ts`, which hashes only `STAGE_PREFERENCE_DOMAINS.router`). A domain a stage does not list is not in its hash, so activating it does not make that stage's results stale. The per-domain helpers `isStaleForStage`, `staleDomainsForStage` and `readContextRevisions` (revision pinned differs from active revision, per listed domain) are not yet wired: no production code calls them, for any stage, the router included; only tests do. When they are wired, a result with no revision for a domain that has none active will not be stale, and will become stale at that domain's first activation.

| Stage | Domains it reads today |
|---|---|
| Hard gate (`gate`) | `stage3` |
| Lane router (`router`) | `lane_intent` |
| Decider (`decider`) | `lane_intent`, `stage3` |
| Application ranking (`ranking`) | `stage3`, `stage3_ranking` |

`stage3_ranking` is read by ranking only, never by the gate. A reader pull request adds its domain to the list of the stage that reads it. `ROUTE_LANE` currentness (`readCurrentLaneContext`, `src/tasks/pipelineTaskCurrentness.ts`) compares the route's stored preference context with the context built from the router's own domains, so activating a domain the router does not read leaves routed jobs current. The gate and the decider still compare `gate_version` and `decider_version`; wiring them to the per-domain test comes with the pull requests that activate a new domain.

## 11. Lanes

Lanes are defined in `config/lanes/registry.yml`, one file per lane in `config/lanes/`.

- `CORE_AI_DATA`
- `LEGAL_REGTECH`
- `HEALTH_BIO_PHARMA`
- `INVESTMENT_MARKETS_FINTECH`
- `SOCIAL_IMPACT_MULTILATERAL`
- `UNIVERSITY_AI_RESEARCH`
- `TECHNICAL_PRODUCT_TRANSFORMATION`
- `INVESTIGATIONS_ENFORCEMENT`

## 12. Identity, versions and sources

Every observation keeps source identity and raw payload evidence. Canonical jobs may have multiple immutable `job_versions`. Gates, queue rows, evaluations, shortlist rows, and documents are pinned to `job_version_id`.

To ask whether two records are the same posting, compare employer and location through `normalizeJobIdentity` (`src/modules/catalog/`): legal suffixes and the ways of writing Singapore do not matter. It changes no stored key and merges no record. The blind review draw uses it; the stored dedupe keys and the lists do not yet.

Public connectors are described by versioned source plugin manifests under `config/source-plugins/`. Each raw observation can link to the active immutable source plugin revision, enabling later compliance and audit reporting. See [`docs/source-adapters.md`](source-adapters.md).

## 13. Entry points

### Scheduled workflows

All four stop when the repository variable `WORKFLOW_KILL_SWITCH` is `true`.

| Workflow | When (UTC) | Runs |
|---|---|---|
| `.github/workflows/ingest.yml` | Daily, 02:00 | Email and source ingestion, then the pipeline worker and the evaluation worker |
| `.github/workflows/process_backlog.yml` | Hourly, minute 35 | Reconciliation, the pipeline worker, ranking |
| `.github/workflows/queue_worker.yml` | Hourly, minute 0 | The evaluation worker, ranking |
| `.github/workflows/daily-job-archiving.yml` | Daily, 19:15 | Archiving ([`docs/job-archiving.md`](job-archiving.md)) |

### Interfaces

| Interface | Code today | Reads | Writes |
|---|---|---|---|
| Streamlit workspace | `streamlit_app.py` and `streamlit_*.py` | Views | Nothing; changes go through the HTTP API |
| HTTP API v2 | `src/api/v2/`, started by `npm run workspace` | Through modules (target) | Through modules (target) |
| Commands | `scripts/` | Through modules (target) | Through modules (target) |
| Desktop app | `desktop/`, `src/desktop/` | The HTTP API | The HTTP API |
| MCP server and SDK | `src/mcp/`, `src/sdk/` | The HTTP API | The HTTP API |

### The local launcher (`npm run workspace`)

`scripts/start_local_workspace.ts` starts the HTTP API and Streamlit on `127.0.0.1` and is the only supported local launcher. The script holds no rule and no database access; its wiring is in `src/app/localWorkspace/`.

- **Environments (`environment.ts`).** Each child gets an allow-list built from scratch: operating-system basics, `DATABASE_URL`, the session token, host and port, the workspace keys, and for the API the model, provider, embedding and document-writer settings and the four provider keys the document generation reads. Streamlit gets no provider key, only the names of the models it shows, `JDEC_API_BASE_URL`, `JDEC_API_TOKEN` and `NO_PROXY=127.0.0.1,localhost`. Not passed: `AI_EVALUATION_*`, `GMAIL_*`, `SEARCHAPI_*`, `LINKEDIN_*`, `JOB_ARCHIVING_*`, `GITHUB_*`/`GH_TOKEN`, workflow switches, `DATABASE_URL_UNPOOLED`, `REPLAY_*` and proxy variables. Both children load `.env` and `.env.local` themselves without overriding, so every name those files hold that the child may not have is passed as an empty string. A name that is added to a list needs a reason in the pull request.
- **Streamlit browser checks.** The launcher passes `--server.enableCORS true --server.enableXsrfProtection true` (the command line overrides `.streamlit/config.toml`, which keeps `false` for the hosted app behind its proxy), `--server.address 127.0.0.1`, `--server.headless true` and `--browser.gatherUsageStats false`.
- **Preflight (`preflight.ts`), before anything starts.** A `secrets.toml` in `~/.streamlit` or in the checkout's `.streamlit` refuses the start (`streamlit_app.py` copies its values into the environment). A `DATABASE_URL` that is a local PostgreSQL is not connected to. Any other database needs `--expect-branch=<br-id>` (or `JDEC_WORKSPACE_EXPECT_BRANCH`); the launcher connects once on the direct endpoint through `withReadOnlySession` (read-only session, `BEGIN ... READ ONLY`, `ROLLBACK`), requires `neon.branch_id` to equal that branch and the default workspace and user keys to resolve to an `ACTIVE` membership (`resolveWorkspaceContext`), and creates nothing. A mismatch exits non-zero; no message prints the URL or host.
- **Health.** Streamlit starts only after `/api/v2/health` answers `ok: true` for the session token.

## 14. As built

Most of the code predates the target layout. `src/platform/` holds the `config`, `llm` and `security` (so far the LinkedIn request guard; the rest of that part is still in `src/security/`) parts and the `catalog`, `decision` and `evaluation` repositories; `src/modules/evaluation/` holds the owner's AI switch, the first domain module, and `src/modules/catalog/` holds the lead questions, the employer and location comparison used to recognise one posting under two records, and the owner archive holds command (section 9). `src/modules/decision/` with its repository holds the rule for the stored result of a job that waits for a re-match, the record of when the wait began, and the review lists (section 9), whose wiring is the first file under `src/app/`. `src/modules/profile/` with its repository (`src/platform/persistence/profile/`) holds the preference store: the registry of preference domains and their validators, save, activate, read, resolve and audit, and the pure part of the guarded activation command (section 10, "Preference domains and currentness"); the command itself, which reads files and the environment, is `src/app/preferenceActivation.ts`; the contract schemas it validates with (`laneIntentContracts.ts`, `stage3Contracts.ts`) moved there from `src/policy/`, which keeps one-line re-exports so existing imports hold. `src/modules/matching/` with its repository holds only the stale embedding space command (section 9); the matcher and the embedding code are still in `src/pipeline/` and `src/embeddings/`. Nothing lives under `src/interfaces/` yet.

| Area today | Holds | Goes to |
|---|---|---|
| `src/services/` | Mixed: model calls, gate rules, ranking, archiving, Gmail, renderers | Split across `llm`, `policy`, `decision`, `catalog`, `sourcing`, `documents` |
| `src/pipeline/` | Stage logic with SQL inline | One module per stage (section 9) |
| `src/tasks/` | The queue and a single worker file that knows every stage | `orchestration`, with handlers in each module |
| `src/ingestion/` | Source adapters, broker, fetcher | `sourcing` |
| `src/policy/`, `src/lanes/` | Lane intent, lane registry, policy snapshots | `policy` |
| `src/eligibility/` | Readiness and hiring-territory checks used by the decision | `policy`, `decision` |
| `src/profile/`, `src/evidence/` | Profile import, facts, evidence strength | `profile` |
| `src/requirements/`, `src/taxonomy/` | Extraction helpers, concept contracts | `requirements` |
| `src/embeddings/`, `src/matching/` | Embedding spaces and batches, match contracts | `matching` |
| `src/decision/`, `src/reporting/` | Decision contracts, ranking measurement, board yield report | `decision`; the board yield report to `sourcing` |
| `src/documents/` | Document generation and provenance | `documents` |
| `src/modelRoutes/` | Model route registry | `llm` |
| `src/config/` | Config registry and loader | `config` |
| `src/security/`, `src/workspace/` | Text cleaning, public errors, workspace context | `security` |
| `src/db/` | Pool settings, migration runner, the legacy `db.ts` | `persistence`; `db.ts` is deleted |
| `src/api/` | HTTP routes with SQL inline | `src/interfaces/`, calling modules |
| `src/desktop/`, `src/mcp/`, `src/sdk/` | Desktop setup, MCP tools, client SDK | `src/interfaces/` |
| `src/contracts/`, `src/readModels/` | Runtime schemas | `src/contracts/` (stays) |
| `scripts/` | Commands, most with their own SQL | Thin commands that call modules |

### Known violations

Counted on 23 November 2026, when the check was merged. The live list is the baseline file.

| Rule | Count | What it shows |
|---|---|---|
| F1 | 1 | `src/services/agent.ts` and `src/services/llmFallback.ts` import each other |
| F2 | 11 | Pairs of areas that import each other; `src/pipeline` is in six of them |
| F3 | 98 | 92 scripts and 6 API files open their own database connection |
| F4 | 20 | 14 importers of `src/services/agent.ts`, 6 of `src/db/db.ts` |
| F5 | 32 | Files in `src/services/` |
| F6 | 46 | Writers of job status columns: `processing_state` from 14 files, `recommendation_outcome` from 6 |
| F7 | 163 | Table and area pairs; 30 tables are written from more than one area |
| F8 | 5 | Tables that `streamlit_app.py` reads directly |
| F9 | 1 | `src/pipeline/laneRouter.ts` imports the task queue |
| F10, F11 | 0 | Clean today; the rules keep them so |

Two files concentrate the problem. `src/services/agent.ts` (3,328 lines) holds model configuration, provider calls, cost accounting, prompts, parsing, embeddings and a legacy evaluator. `src/tasks/stageTaskWorker.ts` (4,014 lines) holds the queue and the logic that links every stage.

## 15. Migration order

Each phase is a series of small pull requests merged to `main`. Behaviour does not change unless a phase says so. Who is doing what this week, and which work can run in parallel, is in [`docs/delivery-plan.md`](delivery-plan.md).

| Phase | Goal | Done when |
|---|---|---|
| 0 | Stop new damage. **Done.** | This check runs in CI; the legacy evaluator that wrote to the legacy `jobs` table is deleted |
| 1 | Model gateway out of `src/services/agent.ts` | The file is deleted; F1 and its F4 entries are gone |
| 2 | Prompt registry and `evaluation` module | Every stored evaluation records a prompt version |
| 3 | One writer per decision | F6 shows one writer per status column |
| 4 | Pure stages and one recompute command | Stage logic sits in module `domain/` folders; the one-off replay scripts are retired |
| 5 | Persistence for what remains | The SQL still in scripts and API routes is in repositories; F3 and F7 are empty |
| 6 | Concept graph | A match is explained as requirement, concept, fact |
| 7 | Retire and shrink | Legacy tables and files removed; the baseline file is empty |

Moving a file into the target layout means it must pass rules B1 to B8 from that moment. A module's repository is therefore created when its first code moves: move the code and its SQL together, or the move fails the check. The first module that must change a job status column also creates the `catalog` function for it (section 7).

## 16. Keeping this document true

`src/tests/architecture/docs.test.ts` fails when:

- a lane in `config/lanes/registry.yml` is missing from section 11, or section 11 lists a lane that does not exist;
- a task type, job state, status bucket, job status column, module, platform part, table owner or boundary rule exists in the code and is not named here;
- a repository path or link written in this document no longer exists.

A structural change needs a decision record first. See [`docs/adr/README.md`](adr/README.md).

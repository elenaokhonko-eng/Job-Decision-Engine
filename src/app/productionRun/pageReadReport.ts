/** The page_reads section of the run report (pure): the guard's request lines and the stored work-mode rows, per job. */

export interface PageRequestEvent {
  readonly host: string;
  readonly n: number;
  /** "200", "redirect 302", "error TypeError" (as the guard prints it; never a path or message). */
  readonly outcome: string;
}

export interface StoredPageRead {
  readonly id: string;
  readonly host: string;
  readonly enrichment_status: string | null;
  readonly enrichment_source_type: string | null;
  readonly has_current_gate_result: boolean;
}

export type PageReadVerdict = "read ok" | "read failed, stored as unknown" | "not read" | "outcome not attributable";

/** The guard's lines of a worker log, in order. */
export function parsePageRequestEvents(log: string): PageRequestEvent[] {
  return [...log.matchAll(/^PAGE READ host=(\S+) n=(\d+) outcome=(\S+(?: \S+)?)\s*$/gm)]
    .map((match) => ({ host: match[1]!, n: Number(match[2]), outcome: match[3]! }));
}

const isSuccess = (outcome: string): boolean => /^2\d\d$/.test(outcome);

/**
 * One verdict per job. A job's requests are those seen for its host. With one job on the host they are its own; with
 * several, a request cannot be assigned to a job and the report says so instead of guessing (a stored ENRICHED page row
 * still proves a read). The last outcome seen for the host decides a read that stored no work mode: a final 2xx is a
 * page read with no work mode found; anything else (an error, a non-2xx status, a redirect that was not followed to a
 * listed host) is a failed read that the work-mode reader stored as unknown.
 */
export function pageReadJobs(stored: readonly StoredPageRead[], events: readonly PageRequestEvent[]) {
  const jobsOnHost = new Map<string, number>();
  for (const job of stored) jobsOnHost.set(job.host, (jobsOnHost.get(job.host) ?? 0) + 1);
  return stored.map((job) => {
    const requests = events.filter((event) => event.host === job.host).map((event) => event.outcome);
    const shared = (jobsOnHost.get(job.host) ?? 0) > 1;
    const attribution = shared ? `ambiguous: ${jobsOnHost.get(job.host)} jobs share this host` : "unique host";
    const last = requests.at(-1);
    let verdict: PageReadVerdict;
    if (job.enrichment_status === null) verdict = "not read";
    else if (job.enrichment_status === "ENRICHED") verdict = job.enrichment_source_type === "CANONICAL_PAGE" ? "read ok" : "not read";
    else if (!requests.length) verdict = "not read";
    else if (shared) verdict = "outcome not attributable";
    else if (last !== undefined && isSuccess(last) && job.enrichment_status === "GENUINELY_UNKNOWN") verdict = "read ok";
    else if (job.enrichment_status === "GENUINELY_UNKNOWN" || job.enrichment_status === "ASSUMED_HYBRID" || job.enrichment_status === "FAILED") {
      verdict = last !== undefined && isSuccess(last) ? "read ok" : "read failed, stored as unknown";
    } else verdict = "outcome not attributable";
    return {
      id: job.id,
      host: job.host,
      request_outcomes: requests,
      attribution,
      enrichment_status: job.enrichment_status,
      enrichment_source_type: job.enrichment_source_type,
      has_current_gate_result: job.has_current_gate_result,
      verdict,
    };
  });
}

export interface PageReadFailure {
  readonly host: string;
  /** timeout, HTTP <status>, body error, redirect blocked, redirect limit exceeded, host not listed, network error, request cap exceeded. */
  readonly reason: string;
}

/** The guard's line for a failed page read (it ended the worker with 97 before the reader got a response); null if none. */
export function parsePageReadFailure(log: string): PageReadFailure | null {
  const matches = [...log.matchAll(/^NETWORK BLOCKED host=(\S+) page read failed: (.+?)\s*$/gm)];
  const last = matches.at(-1);
  return last ? { host: last[1]!, reason: last[2]! } : null;
}

export interface RunningGateTaskRow {
  readonly task_id: string;
  readonly canonical_job_id: string | null;
  readonly attempt_count: number;
  readonly max_attempts: number;
}

/**
 * Which job the failed read belongs to: the RUNNING APPLY_HARD_GATES task(s) after the worker stopped. One task names
 * the job; more than one are all listed and the report says the attribution is ambiguous instead of guessing.
 */
export function attributeFailedRead(tasks: readonly RunningGateTaskRow[]) {
  const attribution = tasks.length === 1
    ? "one gate task was RUNNING"
    : tasks.length === 0 ? "no RUNNING gate task found" : `ambiguous: ${tasks.length} gate tasks were RUNNING`;
  return {
    attribution,
    job_ids: tasks.flatMap((task) => (task.canonical_job_id ? [task.canonical_job_id] : [])),
    tasks: tasks.map((task) => ({ task_id: task.task_id, job_id: task.canonical_job_id, attempt: task.attempt_count, max_attempts: task.max_attempts })),
  };
}

/**
 * A stop leaves the gate task RUNNING, and the re-claim after its lease expires counts one more attempt (the claim
 * increments attempt_count and does not look at max_attempts: CLAIM_PIPELINE_TASKS_SQL). The worker dead-letters a
 * failed attempt when attemptNumber >= max_attempts (failPipelineTask). With c attempts used before the run, the run's
 * claim is attempt c+1 (the stop), the re-claim is attempt c+2, and a failure of that one dead-letters the task unless
 * c+2 < max_attempts, i.e. unless at least this many attempts are left (max_attempts - attempt_count).
 */
export const ATTEMPTS_LEFT_NEEDED_FOR_A_STOP = 3;

export interface OpenGateTaskRow {
  readonly canonical_job_id: string;
  readonly task_id: string;
  readonly status: string;
  readonly attempt_count: number;
  readonly max_attempts: number;
}

export const attemptsLeft = (task: Pick<OpenGateTaskRow, "attempt_count" | "max_attempts">): number => task.max_attempts - task.attempt_count;

/** The plan's lines, one per page-read job: its open gate task and attempts left, or that the worker seeds one with a full budget. */
export function gateTaskLines(jobIds: readonly string[], tasks: readonly OpenGateTaskRow[]): string[] {
  return jobIds.flatMap((id) => {
    const own = tasks.filter((task) => task.canonical_job_id === id);
    if (!own.length) return [`  job ${id}: no open task (the worker will seed one with a full budget)`];
    return own.map((task) => {
      const left = attemptsLeft(task);
      return `  job ${id}: open gate task ${task.task_id} status=${task.status} attempt_count=${task.attempt_count} max_attempts=${task.max_attempts} attempts left=${left}${left < ATTEMPTS_LEFT_NEEDED_FOR_A_STOP ? ` (fewer than ${ATTEMPTS_LEFT_NEEDED_FOR_A_STOP}: a stop could end in a dead letter)` : ""}`;
    });
  });
}

/** The tasks that would have too few attempts to survive a stop and one re-claim; empty when the run may start. */
export const tasksTooLowForAStop = (tasks: readonly OpenGateTaskRow[]): OpenGateTaskRow[] =>
  tasks.filter((task) => attemptsLeft(task) < ATTEMPTS_LEFT_NEEDED_FOR_A_STOP);

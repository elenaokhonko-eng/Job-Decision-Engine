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

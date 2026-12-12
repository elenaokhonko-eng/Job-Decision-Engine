import { BaseSourceAdapter, type AdapterFetchOptions, type AdapterResult, snapshotPage, stableAdapterIdentity } from "./baseAdapter.js";
import { ExtractedJob, SCHEMA_VERSION } from "../../contracts/index.js";
import { normalizeWorkMode } from "../../pipeline/workModeNormalizer.js";

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  // Ashby's public response is narrowed at the external API boundary.
  return value as Record<string, unknown>;
}

function textValue(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value.trim() : fallback;
}

/**
 * The posting's location label with its postal region and country appended when the label omits
 * them. Ashby labels are often a bare city ("San Mateo"), which hides the country from the
 * location gate; the structured postal address carries it.
 */
function locationWithCountry(item: Record<string, unknown>): string {
  const label = textValue(item.location, "Unknown");
  const postal = asRecord(asRecord(item.address)?.postalAddress);
  const parts = [postal?.addressRegion, postal?.addressCountry]
    .map((value) => typeof value === "string" ? value.trim() : "")
    .filter((value) => value && !label.toLowerCase().includes(value.toLowerCase()));
  if (parts.length === 0) return label;
  return label === "Unknown" ? parts.join(", ") : [label, ...parts].join(", ");
}

// Ashby returns every posting's full HTML in one response; Airwallex's board exceeded the generic
// 8 MiB bound on 2026-12-12. Same per-source bound as Greenhouse, still finite.
export const ASHBY_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

export class AshbyAdapter extends BaseSourceAdapter {
  sourceName = "ASHBY" as const;
  private orgSlug: string;

  constructor(orgSlug: string = "anthropic") {
    super();
    this.orgSlug = orgSlug;
    this.timeoutMs = 15_000;
  }

  async fetchJobs(options: AdapterFetchOptions = {}): Promise<AdapterResult> {
    this.beginFetch();
    const url = `https://api.ashbyhq.com/posting-api/job-board/${this.orgSlug}`;
    try {
      const response = await this.fetchWithTimeout(url);

      if (response.status === 429) {
        return this.errorResult("429 Rate limited", { isRateLimited: true });
      }
      if (!response.ok) {
        return this.errorResult(`HTTP ${response.status}: ${response.statusText}`);
      }

      const payload = await this.readJsonResponse(response, ASHBY_MAX_RESPONSE_BYTES);
      const data = asRecord(payload);
      const rawJobs = Array.isArray(data?.jobs) ? data.jobs : [];
      this.assertRecordCount(rawJobs);
      const limit = Math.min(200, Math.max(1, options.limit ?? 50));
      const page = snapshotPage(rawJobs, limit, options.cursor, options.page, stableAdapterIdentity);
      const jobs: ExtractedJob[] = [];
      let quarantined = 0;

      for (const rawItem of page.records) {
        const item = asRecord(rawItem);
        if (!item) {
          quarantined++;
          continue;
        }
        const compensation = asRecord(item.compensation);
        const structuredMode = item.workplaceType ?? item.workplace_type ?? item.workplaceTypeRaw;
        // Ashby sets isRemote on hybrid postings too, so the structured workplace type wins;
        // the flag only fills in when the posting states no workplace type.
        const structuredWorkMode = normalizeWorkMode(structuredMode);
        const workplaceType = structuredWorkMode === "UNKNOWN" && item.isRemote === true ? "REMOTE" : structuredWorkMode;
        const title = textValue(item.title, "Unknown Title");
        const stableId = item.id === null || item.id === undefined ? null : String(item.id);
        const postingUrl = textValue(item.jobUrl, url);
        const applyUrl = textValue(item.applyUrl, postingUrl);
        const candidate = {
          schema_version: SCHEMA_VERSION,
          ...(stableId ? { source_external_id: stableId } : {}),
          company_name: this.orgSlug.toUpperCase(),
          title,
          location_raw: locationWithCountry(item),
          workplace_type_raw: workplaceType,
          employment_type_raw: textValue(item.employmentType, "FULL_TIME"),
          compensation_raw: textValue(compensation?.text, "UNKNOWN"),
          employer_posting_url: postingUrl,
          application_url: applyUrl,
          canonical_apply_url: applyUrl,
          description_raw: this.sanitizeHtml(item.descriptionHtml ?? item.description ?? title),
          raw_payload: rawItem,
        };

        const validated = this.validateJob(candidate, stableId ?? title);
        if (validated) jobs.push(validated);
        else quarantined++;
      }

      return {
        sourceName: this.sourceName,
        success: page.records.length === 0 || jobs.length > 0,
        jobs,
        totalFetched: page.records.length,
        snapshotTotal: rawJobs.length,
        quarantined,
        quarantinedCandidates: this.getQuarantinedCandidates(),
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      };
    } catch (err: any) {
      const isTimeout = err?.name === "AbortError";
      return this.errorResult(
        isTimeout ? `Timeout after ${this.timeoutMs}ms` : (err.message || String(err))
      );
    }
  }
}

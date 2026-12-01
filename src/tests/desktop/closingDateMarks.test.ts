import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ApplicationList, JobDetail, JobList } from "../../App.js";
import type { ApplicationRecord, ShortlistRow } from "../../contracts/index.js";
import { CLOSING_DATE_MARK } from "../../desktop/viewModel.js";

// Renders the desktop components themselves with synthetic rows that carry only what they read.
const job = (passed: boolean) => ({
  canonical_job_id: "fixture-job",
  title: "Fixture role",
  company: "Fixture company",
  canonical_url: "https://example.test/posting",
  recommendation_outcome: "TRACK",
  pipeline_display_category: "COMPLETED",
  current_artifact_status: "CURRENT_OR_NOT_APPLICABLE",
  closing_date_passed: passed,
}) as unknown as ShortlistRow;

const application = (passed: boolean) => ({
  application_record_id: "fixture-record",
  title: "Fixture role",
  company: "Fixture company",
  application_status: "SUBMITTED",
  updated_at: "2026-09-08T00:00:00.000Z",
  closing_date_passed: passed,
}) as unknown as ApplicationRecord;

const noop = () => undefined;

describe("desktop passed closing date marks", () => {
  it.each([
    ["job list", (passed: boolean) => createElement(JobList, { jobs: [job(passed)], selectedJobId: null, onSelect: noop }), CLOSING_DATE_MARK],
    ["job detail", (passed: boolean) => createElement(JobDetail, { job: job(passed), hasApplication: false, onCreateApplication: noop }), "Closing date passed:"],
    ["application list", (passed: boolean) => createElement(ApplicationList, { applications: [application(passed)], onStatusChange: noop }), CLOSING_DATE_MARK],
  ])("marks a passed job in the %s, and only a passed one", (_name, render, mark) => {
    expect(renderToStaticMarkup(render(true))).toContain(mark);
    expect(renderToStaticMarkup(render(false))).not.toContain(mark);
  });
});

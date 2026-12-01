import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { ApplicationList, JobDetail, JobList, OverviewMetrics } from "../../App.js";
import type { ApplicationRecord, ShortlistRow } from "../../contracts/index.js";
import { CLOSING_DATE_MARK, summarizeDesktopCounts } from "../../desktop/viewModel.js";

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

describe("desktop overview cards", () => {
  const rows = <T>(count: number, row: Record<string, unknown>) =>
    Array.from({ length: count }, () => row as unknown as T);
  const applications = (status: string, count: number, marks: Record<string, boolean>) =>
    rows<ApplicationRecord>(count, { application_status: status, ...marks });
  const card = (html: string, label: string) =>
    new RegExp(`<span>${label}</span><strong>(\\d+)</strong><small>([^<]*)</small>`).exec(html)?.slice(1);

  it("marks the Applications value and its submitted number each from their own rows", () => {
    // Each of the four marked sets has its own size, so a mark taken from the wrong set shows another number.
    const counts = summarizeDesktopCounts([], [
      ...applications("INTERVIEW", 1, { awaiting_rematch: true }),
      ...applications("READY_TO_APPLY", 2, { closing_date_passed: true }),
      ...applications("SUBMITTED", 3, { awaiting_rematch: true }),
      ...applications("SUBMITTED", 4, { closing_date_passed: true }),
      ...applications("CLOSED", 5, { awaiting_rematch: true, closing_date_passed: true }),
    ], [], []);
    const html = renderToStaticMarkup(createElement(OverviewMetrics, { counts }));
    expect(card(html, "Applications")).toEqual([
      "3",
      "7 submitted (3 awaiting re-match) (4 past closing date); 1 awaiting re-match; 2 past closing date",
    ]);
  });

  it("marks each job card from the jobs it counts, and leaves an unmarked card plain", () => {
    const counts = summarizeDesktopCounts([
      ...rows<ShortlistRow>(1, { requires_user_action: true, awaiting_rematch: true }),
      ...rows<ShortlistRow>(2, { requires_user_action: true, closing_date_passed: true }),
      ...rows<ShortlistRow>(3, { pipeline_display_category: "TECHNICAL_ERROR", awaiting_rematch: true }),
    ], [], [], []);
    const html = renderToStaticMarkup(createElement(OverviewMetrics, { counts }));
    expect(card(html, "User action")).toEqual(["3", "open verified questions only; 1 awaiting re-match; 2 past closing date"]);
    expect(card(html, "Technical errors")).toEqual(["3", "support follow-up; 3 awaiting re-match"]);
    expect(card(html, "Processing automatically")).toEqual(["0", "no user action needed"]);
    expect(card(html, "Applications")).toEqual(["0", "0 submitted"]);
  });
});

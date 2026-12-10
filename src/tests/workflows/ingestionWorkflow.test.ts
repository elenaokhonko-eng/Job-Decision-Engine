import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

describe("discovery ingestion workflow", () => {
  it("drains available pipeline work when discovery runs and surfaces upstream source failures", () => {
    const workflow = readFileSync(resolve(".github/workflows/ingest.yml"), "utf8");

    expect(workflow).toContain("needs: [gmail_ingestion, public_source_ingestion]");
    expect(workflow).toContain("needs.gmail_ingestion.result == 'success' || needs.public_source_ingestion.result == 'success'");
    expect(workflow).toContain("Check ingestion completeness");
    expect(workflow).toContain("needs.gmail_ingestion.result != 'skipped'");
    expect(workflow).toContain("needs.public_source_ingestion.result != 'success'");
    expect(workflow).toContain("PIPELINE_TASK_WORKER_EXIT_ON_RETRY_WAIT: 'false'");
    expect(workflow).toContain("PIPELINE_TASK_WORKER_MAX_SEED_PER_TYPE: ${{ vars.PIPELINE_TASK_WORKER_MAX_SEED_PER_TYPE || '200' }}");
    const gmailCleanupStep = workflow.split("name: Reconcile terminal Gmail job alerts")[1] ?? "";
    expect(gmailCleanupStep.slice(0, 220)).toContain("timeout-minutes: 20");
    expect(gmailCleanupStep).toContain("GMAIL_RECONCILIATION_LIMIT: ${{ vars.GMAIL_RECONCILIATION_LIMIT || '2000' }}");
    expect(workflow).toContain("timeout-minutes: 95");
    expect(workflow).toContain('PIPELINE_TASK_WORKER_STAGE_MAX_TASKS');
    expect(workflow).toContain("PIPELINE_TASK_WORKER_STAGE_QUANTUM: ${{ vars.PIPELINE_TASK_WORKER_STAGE_QUANTUM || '1' }}");
    expect(workflow).toContain('pipeline-task-reconciliation-ingestion-${{ github.run_id }}');
    expect(workflow).toContain('id: process_pipeline_worker');
    expect(workflow).toContain("PIPELINE_TASK_WORKER_STALE_PENDING_RECONCILIATION_LIMIT: ${{ vars.PIPELINE_TASK_WORKER_STALE_PENDING_RECONCILIATION_LIMIT || '100' }}");
    expect(workflow).toContain("PIPELINE_TASK_WORKER_STALE_PENDING_RECONCILIATION_BUDGET_MS: ${{ vars.PIPELINE_TASK_WORKER_STALE_PENDING_RECONCILIATION_BUDGET_MS || '10000' }}");
    expect(workflow).toContain('PIPELINE_TASK_WORKER_DEAD_LETTER_REPORT_FILE: pipeline-dead-letter-health.json');
    expect(workflow).toContain('pipeline-dead-letter-health-ingestion-${{ github.run_id }}');
    expect(workflow).toContain('scripts/report_pipeline_status.ts');
    expect(workflow).toContain('PIPELINE_DEAD_LETTERED_THIS_RUN: ${{ steps.process_pipeline_worker.outputs.dead_lettered_this_run }}');
    expect(workflow.match(/REQUIREMENTS_PRIMARY_PROVIDER: gemini/g)).toHaveLength(2);
    const worker = workflow.slice(workflow.indexOf('name: Process discovery pipeline'));
    expect(worker).toContain("PIPELINE_TASK_WORKER_INCLUDE_QUOTED_REQUIREMENTS: ${{ vars.REQUIREMENTS_ENABLE_QUOTED == 'true' && 'true' || 'false' }}");
  });

  describe("Gmail switch", () => {
    const doc = load(readFileSync(resolve(".github/workflows/ingest.yml"), "utf8")) as {
      jobs: Record<string, { if?: string; needs?: string[]; steps: Array<{ name?: string; if?: string; run?: string }> }>;
    };
    const SWITCH = "vars.GMAIL_INGEST_ENABLED == 'true'";

    it("runs the Gmail job only when GMAIL_INGEST_ENABLED is true and keeps the other guards", () => {
      const gate = doc.jobs.gmail_ingestion.if ?? "";
      expect(topLevelAndTerms(gate)).toContain(SWITCH);
      expect(gate).toContain("vars.WORKFLOW_KILL_SWITCH");
      expect(gate).toContain("vars.PILOT_MODE");
      expect(gate).toContain("refs/heads/main");
    });

    it("does not condition the source job on the Gmail switch or the Gmail job", () => {
      const source = doc.jobs.public_source_ingestion;
      expect(source.if ?? "").not.toContain("GMAIL");
      expect(source.needs ?? []).toEqual([]);
    });

    it("lets the pipeline run and not fail when the Gmail job is skipped", () => {
      const pipeline = doc.jobs.process_pipeline;
      expect(pipeline.if).toContain("!cancelled()");
      expect(pipeline.if).toContain("needs.public_source_ingestion.result == 'success'");
      const completeness = pipeline.steps.find((s) => s.name === "Check ingestion completeness");
      expect(completeness?.if).toContain("needs.gmail_ingestion.result != 'skipped'");
    });

    it("gates every Gmail step and runs no Gmail script outside the switch", () => {
      for (const [jobName, job] of Object.entries(doc.jobs)) {
        for (const step of job.steps) {
          if (!/ingest_gmail|parse_emails|cleanup_gmail/.test(step.run ?? "")) continue;
          const gated = jobName === "gmail_ingestion" ? (job.if ?? "") : (step.if ?? "");
          expect(topLevelAndTerms(gated), `${jobName}: ${step.name}`).toContain(SWITCH);
        }
      }
    });
  });

  describe("Gmail switch across every workflow", () => {
    const SWITCH = "vars.GMAIL_INGEST_ENABLED == 'true'";
    const GMAIL_SCRIPT = /ingest_gmail|parse_emails|email:parse|cleanup_gmail|delete_processed_emails/;
    const GMAIL_SECRET = /GMAIL_OAUTH_/;
    // A step that runs Gmail code only when a person starts it AND turns on its own explicit
    // switch, and that is given no Gmail credentials, may skip the GMAIL_INGEST_ENABLED term.
    // None exists today; add "<file>:<job>:<step name>" here with the reason if one is needed.
    const EXEMPT = new Set<string>([]);

    type Step = { name?: string; if?: string; run?: string; env?: unknown; with?: unknown };
    type Job = { if?: string; env?: unknown; steps?: Step[] };
    const dir = resolve(".github/workflows");
    const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));

    it("finds the workflow files", () => {
      expect(files).toContain("ingest.yml");
      expect(files).toContain("process_backlog.yml");
    });

    it("conditions every step or job that runs a Gmail script or receives Gmail secrets on the switch", () => {
      const found: string[] = [];
      for (const file of files) {
        const doc = load(readFileSync(resolve(dir, file), "utf8")) as { jobs?: Record<string, Job> };
        for (const [jobName, job] of Object.entries(doc.jobs ?? {})) {
          const jobUsesGmail = GMAIL_SECRET.test(JSON.stringify(job.env ?? {}));
          for (const step of job.steps ?? []) {
            const stepText = JSON.stringify({ run: step.run, env: step.env, with: step.with });
            const usesGmail = jobUsesGmail || GMAIL_SCRIPT.test(step.run ?? "") || GMAIL_SECRET.test(stepText);
            if (!usesGmail) continue;
            const id = `${file}:${jobName}:${step.name}`;
            if (EXEMPT.has(id)) continue;
            found.push(id);
            const stepGated = topLevelAndTerms(step.if ?? "").includes(SWITCH);
            const jobGated = topLevelAndTerms(job.if ?? "").includes(SWITCH);
            expect(stepGated || jobGated, `${id} must be ANDed with ${SWITCH} at the top level`).toBe(true);
          }
        }
      }
      // Guards against the scan silently matching nothing.
      expect(found.some((id) => id.startsWith("ingest.yml:"))).toBe(true);
      expect(found.some((id) => id.startsWith("process_backlog.yml:") && id.endsWith("Reconcile terminal Gmail job alerts"))).toBe(true);
    });

    it("recognises only a top-level AND term, not one inside an OR or a group", () => {
      expect(topLevelAndTerms("${{ always() && vars.GMAIL_INGEST_ENABLED == 'true' && x }}")).toContain(SWITCH);
      expect(topLevelAndTerms("${{ a || vars.GMAIL_INGEST_ENABLED == 'true' }}")).not.toContain(SWITCH);
      expect(topLevelAndTerms("${{ (x || vars.GMAIL_INGEST_ENABLED == 'true') && y }}")).not.toContain(SWITCH);
      expect(topLevelAndTerms("${{ vars.GMAIL_INGEST_ENABLED == 'true' || y }}")).not.toContain(SWITCH);
    });
  });
});

/**
 * Terms ANDed together at the top level of a GitHub expression. Returns [] when the top level
 * contains an `||` (then no single term is required) so a switch inside an OR never counts.
 * Parentheses and quoted strings are skipped when looking for the operators.
 */
function topLevelAndTerms(condition: string): string[] {
  const expr = condition.trim().replace(/^\$\{\{/, "").replace(/\}\}$/, "").trim();
  const terms: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = "";
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
    else if (depth === 0 && expr.startsWith("||", i)) return [];
    else if (depth === 0 && expr.startsWith("&&", i)) {
      terms.push(current.trim());
      current = "";
      i++;
      continue;
    }
    current += ch;
  }
  terms.push(current.trim());
  return terms.filter(Boolean);
}

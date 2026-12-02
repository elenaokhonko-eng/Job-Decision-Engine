import fs from "fs";
import path from "path";
import { load } from "js-yaml";
import { describe, expect, it } from "vitest";

const SWITCHED = ["REQUIREMENTS_ENABLE_QUOTED", "PIPELINE_TASK_WORKER_INCLUDE_QUOTED_REQUIREMENTS"];
// The workflow check is case-insensitive: TRUE or True turns it on (the owner sets lowercase true).
// A GitHub expression compares strings without regard to case and yields only 'true' or 'false' here, so the
// worker (which would also read "1" or "yes" as true) and the preflight (exactly "true") always agree.
const FROM_VARIABLE = "${{ vars.REQUIREMENTS_ENABLE_QUOTED == 'true' && 'true' || 'false' }}";

type Env = Record<string, unknown>;
interface Workflow {
  env?: Env;
  jobs?: Record<string, { env?: Env; steps?: Array<{ name?: string; env?: Env }> }>;
}

describe("quoted extraction switch in the workflows", () => {
  it("every place that sets quoted extraction takes it from the one repository variable, default off", () => {
    const directory = path.resolve(".github/workflows");
    const found: string[] = [];
    for (const file of fs.readdirSync(directory)) {
      const workflow = load(fs.readFileSync(path.join(directory, file), "utf8")) as Workflow;
      const jobs = Object.values(workflow.jobs ?? {});
      const blocks: Array<[string, Env | undefined]> = [
        ["workflow", workflow.env],
        ...jobs.map((job): [string, Env | undefined] => ["job", job.env]),
        ...jobs.flatMap((job) => (job.steps ?? []).map((step): [string, Env | undefined] => [step.name ?? "step", step.env])),
      ];
      for (const [where, env] of blocks) {
        for (const name of SWITCHED) {
          if (env?.[name] === undefined) continue;
          expect(env[name], `${file} / ${where} / ${name}`).toBe(FROM_VARIABLE);
          found.push(`${file} / ${where} / ${name}`);
        }
      }
    }
    expect(found.sort()).toEqual([
      "ingest.yml / Process discovery pipeline / PIPELINE_TASK_WORKER_INCLUDE_QUOTED_REQUIREMENTS",
      "ingest.yml / Process discovery pipeline / REQUIREMENTS_ENABLE_QUOTED",
      "ingest.yml / Verify configured model routes / REQUIREMENTS_ENABLE_QUOTED",
      "process_backlog.yml / Process saved discovery backlog / PIPELINE_TASK_WORKER_INCLUDE_QUOTED_REQUIREMENTS",
      "process_backlog.yml / Process saved discovery backlog / REQUIREMENTS_ENABLE_QUOTED",
      "process_backlog.yml / Verify configured model routes / REQUIREMENTS_ENABLE_QUOTED",
    ]);
  });
});

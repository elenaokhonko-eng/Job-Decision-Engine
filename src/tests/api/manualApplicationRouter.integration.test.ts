import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import crypto from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import JSZip from "jszip";
import pg from "pg";

import {
  createManualApplicationRouter,
  loadManualProfileEvidence,
  manualRequirementsFingerprint,
  manualQuotedRequirementMode,
} from "../../api/v2/manualApplicationRouter.js";
import { COVER_LETTER_CLOSING, type CoverLetterWriter, type CoverLetterWriterInput, type SummaryWriter } from "../../documents/manualCoverLetter.js";
import { runMigrations } from "../../db/migrate.js";
import { ManualDocumentJobResponseSchema } from "../../contracts/manualApplication.js";
import { ModelCallDeadlineError, ModelRateLimitedError } from "../../services/modelCallResilience.js";
import { isLocalPostgresConnectionString, pgConnectionConfig } from "../../db/pgSsl.js";
import { importLoadedProfile, type ProfileImportSummary } from "../../profile/importer.js";
import { loadProfile } from "../../profile/loader.js";
import { resolveWorkspaceContext, type WorkspaceContext } from "../../workspace/context.js";
import { SYSTEMATIC_TRADING_PRODUCT_LEAD_DESCRIPTION } from "../fixtures/systematicTradingProductLead.js";
import type { EvidencePairer, EvidencePairingInput } from "../../documents/manualEvidencePairing.js";
import { resetManualDocuments } from "../../../scripts/reset_manual_documents.js";
import { ManualFlowError, prepareComparisonForExistingJobVersion } from "../../documents/manualExistingJobComparison.js";
import { runNormalization } from "../../pipeline/normalize.js";
import { runRequirementsExtraction, type QuotedExtractorInvocation, type QuotedExtractorResult } from "../../pipeline/requirementsExtractor.js";
import { runZeroChecks } from "../../tasks/integrityZeroChecks.js";

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL || "";
const skipReal = !databaseUrl || !isLocalPostgresConnectionString(databaseUrl);
const routerPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../api/v2/manualApplicationRouter.ts");
const MODEL_KEY_ENV = [
  "GEMINI_API_KEY", "GEMINI_FLASH_API_KEY", "DOCUMENT_GEMINI_API_KEY", "GEMINI_BACKEND", "GOOGLE_CLOUD_PROJECT",
  "OPENAI_API_KEY", "REQUIREMENTS_ENABLE_QUOTED", "MANUAL_COVER_LETTER_AI",
] as const;
const FULL_DESCRIPTION = [
  "About the role: Example Bank is hiring a Derivatives Operating Model Lead in Singapore.",
  "Responsibilities: design target operating models and lead front office transformation programmes.",
  "Requirements: at least 8 years of experience in derivatives operations or investment technology.",
  "You must have a bachelor's degree in finance, economics or computer science.",
  "Strong Python skills are preferred.",
];

// loadCurrentInputs is private, so its job query is read from the router source.
function currentInputsJobQuery(): string {
  const query = /const jobResult = await client\.query<JobRow>\(\s*`([\s\S]*?)`/.exec(readFileSync(routerPath, "utf8"))?.[1];
  if (!query) throw new Error("manualApplicationRouter.ts current-inputs job query was not found.");
  return query;
}

async function importFixtureProfile(pool: pg.Pool, context: WorkspaceContext): Promise<ProfileImportSummary> {
  const profileDir = mkdtempSync(path.join(tmpdir(), "manual-router-profile-"));
  const write = (name: string, body: object) =>
    writeFileSync(path.join(profileDir, name), JSON.stringify({ schema_version: "2.0", profile_key: "manual_router_it", ...body }));
  const engagement = (key: string, role: string, start: string, end: string | null) => ({
    engagement_key: key, organization_legal_name: "Example Org", role_title: role, engagement_type: "EMPLOYEE",
    experience_class: "PROFESSIONAL_PRODUCTION", start_date: start, ...(end ? { end_date: end } : {}), is_current: end === null,
    summary: `${role} engagement summary.`, verification_status: "SELF_ATTESTED",
  });
  const fact = (key: string, engagementKey: string, statement: string, isCurrent: boolean) => ({
    fact_key: key, engagement_key: engagementKey, fact_type: "ACHIEVEMENT", statement, evidence_tier: "PROFESSIONAL_PRODUCTION",
    verification_status: "SELF_ATTESTED", is_current: isCurrent, confidentiality: "PUBLIC",
  });
  const contact = (key: string, kind: string, value: string) => ({
    fact_key: key, fact_type: "CONTACT", statement: `Contact ${kind} for application documents.`,
    structured_value: { kind, value }, evidence_tier: "KNOWLEDGE_ONLY",
    verification_status: "SELF_ATTESTED", is_current: true, confidentiality: "PRIVATE_INTERNAL",
  });
  try {
    write("profile.json", { profile_version: 1, display_name: "Evidence Candidate", status: "ACTIVE" });
    write("engagements.json", { engagements: [
      engagement("eng.current", "Current Architect", "2024-01-01", null),
      engagement("eng.past", "Past Program Lead", "2015-03-01", "2019-06-30"),
    ] });
    write("facts.json", { facts: [
      fact("fact.current.platform", "eng.current", "Designs the current agentic platform architecture in Python.", true),
      fact("fact.past.derivatives", "eng.past", "Led the derivatives operating model programme for a $25B portfolio.", false),
      fact("fact.past.degree", "eng.past", "Holds a bachelor's degree qualification in finance, completed in 2004.", false),
      contact("contact_full_name", "name", "Evidence Candidate"),
      contact("contact_phone", "phone", "+65 6000 0000"),
    ] });
    write("credentials.json", { credentials: [] });
    return await importLoadedProfile(await loadProfile(profileDir), [], pool, { context });
  } finally {
    rmSync(profileDir, { recursive: true, force: true });
  }
}

/** An anonymised profile shaped like the real one: concurrent recent ventures, a course, one major past role. */
async function importShapedProfile(pool: pg.Pool, context: WorkspaceContext): Promise<ProfileImportSummary> {
  const profileDir = mkdtempSync(path.join(tmpdir(), "manual-router-shaped-"));
  const write = (name: string, body: object) =>
    writeFileSync(path.join(profileDir, name), JSON.stringify({ schema_version: "2.0", profile_key: "manual_router_shaped", ...body }));
  const engagement = (key: string, organization: string, role: string, type: string, experienceClass: string, start: string, end: string | null) => ({
    engagement_key: key, organization_legal_name: organization, role_title: role, engagement_type: type, experience_class: experienceClass,
    start_date: start, ...(end ? { end_date: end } : {}), is_current: end === null, summary: `${role} at ${organization}.`, verification_status: "SELF_ATTESTED",
  });
  const fact = (key: string, engagementKey: string | null, factType: string, statement: string) => ({
    fact_key: key, ...(engagementKey ? { engagement_key: engagementKey } : {}), fact_type: factType, statement,
    evidence_tier: "PROFESSIONAL_PRODUCTION", verification_status: "SELF_ATTESTED", is_current: true, confidentiality: "PUBLIC",
  });
  const contact = (key: string, kind: string, value: string) => ({
    fact_key: key, fact_type: "CONTACT", statement: `Contact ${kind} for application documents.`, structured_value: { kind, value },
    evidence_tier: "KNOWLEDGE_ONLY", verification_status: "SELF_ATTESTED", is_current: true, confidentiality: "PRIVATE_INTERNAL",
  });
  try {
    write("profile.json", { profile_version: 1, display_name: "Shaped Candidate", status: "ACTIVE" });
    write("engagements.json", { engagements: [
      { ...engagement("eng.lab", "Neurodiversity Research Lab", "Founder", "RESEARCHER", "APPLIED_PROJECT", "2026-05-01", null), document_layout: "ONE_LINE" },
      engagement("eng.campus", "City University", "Founder in Residence", "FOUNDER_OPERATOR", "PROFESSIONAL_PRODUCTION", "2026-01-01", null),
      { ...engagement("eng.venture", "Venture AI", "Founder and AI Architect", "FOUNDER_OPERATOR", "PROFESSIONAL_PRODUCTION", "2025-08-01", null), document_layout: "FULL" },
      engagement("eng.sprint", "Strategy Consultancy", "Certification Sprint", "RESEARCHER", "COURSE_PROJECT", "2025-07-01", "2025-08-31"),
      engagement("eng.aim", "Insurer Investment Management", "Program Lead", "EMPLOYEE", "PROFESSIONAL_PRODUCTION", "2023-04-01", "2025-04-30"),
      engagement("eng.import", "Trading House", "Coordinator", "EMPLOYEE", "PROFESSIONAL_PRODUCTION", "2000-01-01", "2002-12-31"),
    ] });
    write("facts.json", { facts: [
      fact("fact.aim.front_office", "eng.aim", "ACHIEVEMENT", "Led front office transformation of order management and trade lifecycle workflows for a multi-asset investment management platform."),
      fact("fact.aim.derivatives", "eng.aim", "ACHIEVEMENT", "Designed the derivatives operating model and portfolio management data flows for a $25B investment portfolio."),
      fact("fact.venture.agentic", "eng.venture", "PROJECT", "Architects agentic AI and machine learning tooling on a governed data platform for financial advisers."),
      fact("fact.lab.research", "eng.lab", "PROJECT", "Runs participatory research studies on neurodivergent learning."),
      fact("fact.sprint.change", "eng.sprint", "PROJECT", "Completed a digital transformation and change management certification sprint."),
      fact("fact.domain.capital_markets.5", null, "DOMAIN", "Capital Markets domain expertise (Self-rating: 5/5): institutional trading, derivatives and market data."),
      fact("fact.research.policy.not_target", null, "SKILL", "Pure public policy research: foundational knowledge; not a target work activity."),
      fact("fact.python_sql", null, "TECHNOLOGY", "Uses Python and SQL for data analysis and pipeline prototypes."),
      fact("fact.overview.years", null, "SKILL", "Has 12 years of investment technology and transformation delivery experience."),
      contact("contact_full_name", "name", "Shaped Candidate"),
      contact("contact_phone", "phone", "+65 6000 0001"),
    ] });
    write("credentials.json", { credentials: [
      { credential_key: "cred.msc", credential_name: "Master of Science in Finance", issuer: "Example University", credential_type: "DEGREE", status: "ACTIVE", verification_status: "SELF_ATTESTED" },
      { credential_key: "cred.cloud", credential_name: "Professional Cloud Architect", issuer: "Example Cloud", credential_type: "CERTIFICATION", status: "IN_PROGRESS", verification_status: "SELF_ATTESTED" },
      { credential_key: "cred.cfa_level_1", credential_name: "Passed Level I of the CFA Program", issuer: "CFA Institute", credential_type: "COURSE", status: "ACTIVE", verification_status: "SELF_ATTESTED", always_include_in_documents: true },
    ] });
    return await importLoadedProfile(await loadProfile(profileDir), [], pool, { context });
  } finally {
    rmSync(profileDir, { recursive: true, force: true });
  }
}

let pool: pg.Pool | undefined;
let server: Server | undefined;
let baseUrl = "";
let schemaName = "";
let context: WorkspaceContext | undefined;
let profile: ProfileImportSummary | undefined;
let pairerImpl: EvidencePairer | undefined;
const pairerCalls: EvidencePairingInput[] = [];
let writerImpl: CoverLetterWriter | undefined;
const writerCalls: CoverLetterWriterInput[] = [];
let quotedImpl: ((input: QuotedExtractorInvocation) => Promise<QuotedExtractorResult | null>) | undefined;
const quotedCalls: QuotedExtractorInvocation[] = [];
let summaryImpl: SummaryWriter | undefined;
const summaryCalls: CoverLetterWriterInput[] = [];

async function withModelEnv<T>(env: Partial<Record<(typeof MODEL_KEY_ENV)[number], string>>, run: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(MODEL_KEY_ENV.map((key) => [key, process.env[key]]));
  for (const key of MODEL_KEY_ENV) delete process.env[key];
  Object.assign(process.env, env);
  try {
    return await run();
  } finally {
    for (const key of MODEL_KEY_ENV) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

/**
 * POST /:draftId/documents starts a durable job; this polls it to the end and returns what the
 * synchronous endpoint used to: the documents response, or the API error with its HTTP status.
 */
async function generateDocuments(route: string, body: object, expectedStatus = 200): Promise<Record<string, any>> {
  const response = await fetch(`${baseUrl}${route}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const started = await response.json() as Record<string, any>;
  if (response.status >= 400) {
    expect(response.status, JSON.stringify(started)).toBe(expectedStatus);
    return started;
  }
  expect([200, 202], JSON.stringify(started)).toContain(response.status);
  let job = ManualDocumentJobResponseSchema.parse(started).job;
  const draftId = route.split("/")[1];
  for (let poll = 0; poll < 1200 && (job.status === "QUEUED" || job.status === "RUNNING"); poll++) {
    await new Promise((resolve) => setTimeout(resolve, 25));
    const polled = await fetch(`${baseUrl}/${draftId}/document-jobs/${job.job_id}`);
    const polledBody = await polled.json() as Record<string, any>;
    expect(polled.status, JSON.stringify(polledBody)).toBe(200);
    job = ManualDocumentJobResponseSchema.parse(polledBody).job;
  }
  if (job.status === "SUCCEEDED") {
    expect(200, "document job succeeded").toBe(expectedStatus);
    return job.result as Record<string, any>;
  }
  expect(job.status).toBe("FAILED");
  expect(job.error?.http_status ?? 500, JSON.stringify(job.error)).toBe(expectedStatus);
  return { ok: false, code: job.error?.code, error: job.error?.code, message: job.error?.message };
}

async function post(route: string, body: object, expectedStatus = 200): Promise<Record<string, any>> {
  if (route.endsWith("/documents")) return generateDocuments(route, body, expectedStatus);
  const response = await fetch(`${baseUrl}${route}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const text = await response.text();
  if (!text.startsWith("{")) throw new Error(`${route} -> ${response.status}: ${text.slice(0, 300)}`);
  const json = JSON.parse(text) as Record<string, any>;
  expect(response.status, JSON.stringify(json)).toBe(expectedStatus);
  return json;
}

function posting(url: string, description: string[], title = "Derivatives Operating Model Lead") {
  if (!profile) throw new Error("The manual router fixture profile is not imported.");
  return {
    schema_version: "manual_application_v1",
    candidate_profile_id: profile.candidateProfileId,
    source_kind: "PASTED",
    title,
    company: "Example Bank",
    url,
    location: "Singapore",
    description: description.join("\n"),
  };
}

async function compareApproveGenerate(url: string, title: string, generateOptions: Record<string, unknown> = {}) {
  const compared = await post("/compare", posting(url, FULL_DESCRIPTION, title));
  const approved = await post(`/${compared.draft_id}/approve`, { approved: true, comparison_fingerprint: compared.comparison_fingerprint });
  const generated = await post(`/${compared.draft_id}/documents`, { approval_id: approved.approval_id, ...generateOptions });
  return { compared, approved, generated };
}

/** A job as ingestion stores it: a raw observation from a public source, normalised by the pipeline. */
async function ingestPipelineJob(db: pg.Pool, ctx: WorkspaceContext, externalId: string, url: string, title: string, description: string[]) {
  const run = await db.query<{ id: string }>(
    `INSERT INTO source_runs (workspace_id, status, total_fetched, total_new) VALUES ($1, 'COMPLETED', 1, 1) RETURNING id`, [ctx.workspaceId]);
  const payload = JSON.stringify({ source: "PIPELINE_FIXTURE", externalId, description });
  const observation = await db.query<{ id: string }>(
    `INSERT INTO raw_job_observations (
       workspace_id, source_run_id, source_name, source_external_id, source_url, retrieved_at,
       company_name, title, description_raw, location_raw, workplace_type_raw, employment_type_raw,
       compensation_raw, canonical_apply_url, source_lane, search_plan_version, raw_payload, raw_payload_hash
     ) VALUES ($1,$2,'GREENHOUSE',$3,$4,NOW(),'Example Bank',$5,$6,'Singapore',
       'UNKNOWN','UNKNOWN','UNKNOWN',$4,'UNKNOWN','pipeline_fixture_v1',$7::jsonb,$8) RETURNING id`,
    [ctx.workspaceId, run.rows[0].id, externalId, url, title, description.join("\n"),
      payload, crypto.createHash("sha256").update(payload).digest("hex")]);
  const normalized = await runNormalization(db, { context: ctx, observationIds: [observation.rows[0].id], limit: 1 });
  const detail = normalized.details.find((item) => item.observationId === observation.rows[0].id);
  if (!detail?.versionId || !detail.canonicalJobId) throw new Error(`Fixture normalisation failed: ${detail?.error ?? "no detail"}`);
  return { canonicalJobId: detail.canonicalJobId, jobVersionId: detail.versionId, observationId: observation.rows[0].id };
}

async function documentXml(draftId: string, type: "cv" | "cover_letter"): Promise<string | undefined> {
  const download = await fetch(`${baseUrl}/${draftId}/documents/${type}/docx`);
  expect(download.status).toBe(200);
  const payload = await download.json() as { content_base64: string };
  return (await JSZip.loadAsync(Buffer.from(payload.content_base64, "base64"))).file("word/document.xml")?.async("string");
}

async function letterRun(approvalId: string) {
  if (!pool) throw new Error("The manual router test pool is not initialized.");
  const run = await pool.query<{ id: string; generator_version: string; output_manifest: Record<string, any> }>(
    `SELECT id,generator_version,output_manifest FROM manual_application_document_runs WHERE approval_id=$1 AND document_type='COVER_LETTER'`,
    [approvalId]);
  const claims = await pool.query<{ claim_text: string; evidence_ids: string[]; requirement_keys: string[] }>(
    `SELECT claim_text,evidence_ids,requirement_keys FROM manual_application_document_claims WHERE manual_document_run_id=$1`,
    [run.rows[0].id]);
  return { ...run.rows[0], claims: claims.rows };
}

describe.skipIf(skipReal)("manual application router (PostgreSQL)", () => {
  beforeAll(async () => {
    schemaName = `manual_router_${crypto.randomUUID().replaceAll("-", "")}`;
    pool = new pg.Pool({ ...pgConnectionConfig(databaseUrl), options: `-c search_path=${schemaName},public` });
    await pool.query(`CREATE SCHEMA ${schemaName}`);
    const client = await pool.connect();
    try {
      await runMigrations(client);
      context = await resolveWorkspaceContext(client);
    } finally {
      client.release();
    }
    profile = await importFixtureProfile(pool, context);
    const workspace = context;
    const app = express();
    app.use(express.json({ limit: "1mb" }));
    app.use(createManualApplicationRouter({
      pool,
      resolveContext: () => workspace,
      evidencePairer: async (input) => {
        pairerCalls.push(input);
        if (!pairerImpl) throw new Error("No evidence pairer is configured for this test.");
        return pairerImpl(input);
      },
      quotedRequirementExtractor: async (input) => {
        quotedCalls.push(input);
        if (!quotedImpl) throw new Error("No quoted requirement extractor is configured for this test.");
        return quotedImpl(input);
      },
      summaryWriter: async (input) => {
        summaryCalls.push(input);
        if (!summaryImpl) throw new Error("No summary writer is configured for this test.");
        return summaryImpl(input);
      },
      coverLetterWriter: async (input) => {
        writerCalls.push(input);
        if (!writerImpl) throw new Error("No cover letter writer is configured for this test.");
        return writerImpl(input);
      },
    }));
    server = app.listen(0);
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    if (pool && schemaName) await pool.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => undefined);
    await pool?.end();
    pool = undefined;
  });

  it("reads readiness columns from a view that exposes them", async () => {
    if (!pool || !context) throw new Error("The manual router test pool is not initialized.");
    const result = await pool.query(currentInputsJobQuery(), [
      context.workspaceId,
      crypto.randomUUID(),
      crypto.randomUUID(),
      crypto.randomUUID(),
      "a".repeat(64),
    ]);
    const columns = result.fields.map((field) => field.name);

    expect(columns).toEqual(expect.arrayContaining(["readiness_status", "readiness_reason_codes", "recommendation_outcome"]));
  });

  it("offers past-role facts as evidence, linked to their engagement, with plain dates", async () => {
    if (!pool || !context || !profile) throw new Error("The manual router test pool is not initialized.");
    const evidence = await loadManualProfileEvidence(pool, context.workspaceId, profile.profileVersionId);
    const pastRole = evidence.find((item) => item.evidence_type === "ENGAGEMENT" && item.label === "Past Program Lead at Example Org");
    const pastFact = evidence.find((item) => item.statement === "Led the derivatives operating model programme for a $25B portfolio.");

    expect(pastRole?.statement).toContain("(2015-03-01–2019-06-30)");
    expect(pastFact).toMatchObject({ evidence_type: "FACT", engagement_id: pastRole?.id });
    expect(evidence.some((item) => item.statement === "Designs the current agentic platform architecture in Python.")).toBe(true);
    expect(evidence.some((item) => item.statement.includes("+65 6000 0000"))).toBe(false);
  });

  it("goes from a pasted job description to a tailored CV DOCX, warning when AI extraction did not run", async () => {
    await withModelEnv({}, async () => {
      process.env.OPENAI_API_KEY = "configured-for-mode-check";
      expect(manualQuotedRequirementMode()).toBe("with_quoted");
      process.env.REQUIREMENTS_ENABLE_QUOTED = "false";
      expect(manualQuotedRequirementMode()).toBe("deterministic_only");
      for (const key of MODEL_KEY_ENV) delete process.env[key];
      expect(manualQuotedRequirementMode()).toBe("deterministic_only");

      // A description without recognisable sections is refused with guidance, not a 500.
      const thin = await post("/compare", posting("https://careers.example.test/thin-posting", [
        "Example Bank is hiring a Derivatives Operating Model Lead in Singapore to work on derivatives.",
        "The successful candidate will join a growing function and partner with many stakeholders across the bank.",
      ]), 422);
      expect(thin.code).toBe("DESCRIPTION_INSUFFICIENT");
      expect(thin.message).toContain("responsibilities");

      // The match section is optional; this run asks for it to check the job's own wording.
      const { compared, generated } = await compareApproveGenerate("https://careers.example.test/derivatives-lead", "Derivatives Operating Model Lead", { include_match_section: true });
      expect(compared.document_contact_ready).toBe(true);
      expect(compared.comparison.suitability_warnings.join(" ")).toContain("AI requirement extraction did not run");
      expect(generated.preview.cv).toContain("### Past Program Lead at Example Org | Mar 2015 – Jun 2019");
      expect(generated.preview.cv).toContain("Led the derivatives operating model programme for a $25B portfolio.");
      // Without a model key the letter is assembled from statements, and the response says so.
      expect(generated.cover_letter).toMatchObject({ mode: "DETERMINISTIC" });
      expect(generated.cover_letter.reason).toContain("did not run");
      expect(writerCalls).toHaveLength(0);

      const cvXml = await documentXml(compared.draft_id, "cv");
      expect(cvXml).toContain("Past Program Lead at Example Org | Mar 2015 – Jun 2019");
      // Each requirement the CV pairs with evidence is written in the job's own words.
      const matched = (compared.comparison.rows as Array<{ requirement: string; evidence: unknown[] }>).filter((row) => row.evidence.length > 0);
      expect(matched.length).toBeGreaterThan(0);
      for (const row of matched.slice(0, 8)) {
        expect(cvXml).toContain(row.requirement.trim().replace(/[.;:]+$/, "").replace(/&/g, "&amp;").replace(/'/g, "&apos;"));
      }
    });
  });

  it("uses an AI-written summary and cover letter whose every sentence cites approved evidence, and stores them for re-download", async () => {
    await withModelEnv({ OPENAI_API_KEY: "configured-for-mode-check", REQUIREMENTS_ENABLE_QUOTED: "false" }, async () => {
      writerCalls.length = 0;
      summaryCalls.length = 0;
      summaryImpl = async (input) => {
        const fact = input.allowedEvidence.find((item) => item.statement.includes("degree qualification"));
        const derivatives = input.allowedEvidence.find((item) => item.statement.includes("$25B"));
        const pair = input.pairs.find((candidate) => candidate.evidence.some((item) => item.id === fact?.id));
        if (!fact || !pair) throw new Error("The degree fact was not offered to the summary writer as an approved pair.");
        // Identity, proof, then fit: the last sentence names the requirement it addresses.
        return {
          provider: "test", model: "fixture-summary", attempts: 1, fallbackUsed: false,
          sentences: [
            { text: "Finance-trained programme lead with a bachelor's degree qualification in finance.", evidence_ids: [fact.id], requirement_keys: [] },
            { text: "Brings operating model design experience to derivatives work.", evidence_ids: [derivatives?.id ?? fact.id], requirement_keys: [] },
            { text: "Grounds delivery in documented finance training completed in 2004.", evidence_ids: [fact.id], requirement_keys: [pair.requirement_key] },
          ],
        };
      };
      writerImpl = async (input) => {
        const fact = input.allowedEvidence.find((item) => item.statement.includes("degree qualification"));
        const pair = input.pairs.find((candidate) => candidate.evidence.some((item) => item.id === fact?.id));
        if (!fact || !pair) throw new Error("The degree fact was not offered to the writer as an approved pair.");
        const gap = input.uncoveredMust?.[0];
        return {
          provider: "test", model: "fixture-writer", attempts: 1, fallbackUsed: false,
          opening: { text: "Its focus on operating model design is the work I most want to do next.", requirement_keys: [pair.requirement_key] },
          gapNote: gap ? { text: "One stated requirement is not yet something I have done directly.", requirement_keys: [gap.requirement_key] } : null,
          paragraphs: [
            [{ text: "I hold a bachelor's degree qualification in finance, completed in 2004.", evidence_ids: [fact.id], requirement_keys: [pair.requirement_key] }],
            [{ text: "That finance grounding underpins the operating model work this role describes.", evidence_ids: [fact.id], requirement_keys: [] }],
          ],
        };
      };
      try {
        // The candidate chose to leave the candid gap note out.
        const { compared, approved, generated } = await compareApproveGenerate(
          "https://careers.example.test/derivatives-lead-ai", "Derivatives Operating Model Lead AI", { include_gap_note: false });
        expect(writerCalls).toHaveLength(1);
        expect(writerCalls[0].uncoveredMust?.length ?? 0).toBeGreaterThan(0);
        expect(writerCalls[0].jobDescriptionExcerpt).toContain("Responsibilities: design target operating models");
        expect(writerCalls[0].pairs.length).toBeGreaterThan(0);

        // The summary is one written paragraph, each sentence traced to approved evidence.
        expect(summaryCalls).toHaveLength(1);
        expect(generated.summary).toMatchObject({ mode: "AI_WRITTEN", reason: null });
        expect(generated.summary.sentences).toHaveLength(3);
        expect(generated.preview.cv).toContain("## Summary\nFinance-trained programme lead with a bachelor's degree qualification in finance. Brings operating model");
        const cvRun = await pool!.query<{ generator_version: string; output_manifest: Record<string, any> }>(
          `SELECT generator_version, output_manifest FROM manual_application_document_runs WHERE approval_id=$1 AND document_type='CV'`, [approved.approval_id]);
        expect(cvRun.rows[0]).toMatchObject({ generator_version: "manual_summary_ai_v2", output_manifest: { summary_mode: "AI_WRITTEN", summary_model: "fixture-summary" } });

        expect(generated.cover_letter).toMatchObject({ mode: "AI_WRITTEN", reason: null });
        expect(generated.cover_letter.sentences[0].evidence[0].statement).toBe("Holds a bachelor's degree qualification in finance, completed in 2004.");
        expect(generated.preview.cover_letter).toContain([
          "Dear Example Bank Hiring Team,", "",
          "I am applying for the Derivatives Operating Model Lead AI role at Example Bank. Its focus on operating model design is the work I most want to do next.", "",
          "I hold a bachelor's degree qualification in finance, completed in 2004.",
        ].join("\n"));
        expect(generated.preview.cover_letter).toContain(`${COVER_LETTER_CLOSING}\n\nSincerely,`);
        expect(generated.preview.cover_letter).not.toContain("not yet something I have done");
        // The review lists the framing sentences, which cite no evidence, and marks the gap note as left out.
        expect((generated.cover_letter.framing as Array<{ kind: string; included: boolean }>).map((item) => [item.kind, item.included]))
          .toEqual([["OPENING", true], ["GAP_NOTE", false], ["CLOSING", true]]);

        const evidenceIds = new Set((compared.comparison.evidence as Array<{ id: string }>).map((item) => item.id));
        const run = await letterRun(approved.approval_id);
        expect(run.generator_version).toBe("manual_cover_letter_ai_v2");
        expect(run.output_manifest).toMatchObject({ cover_letter_mode: "AI_WRITTEN", factual_template: false, model: "fixture-writer", include_gap_note: false });
        expect(run.claims.map((claim) => claim.claim_text).sort()).toEqual([
          "I hold a bachelor's degree qualification in finance, completed in 2004.",
          "That finance grounding underpins the operating model work this role describes.",
        ]);
        expect(run.claims.every((claim) => claim.evidence_ids.length > 0 && claim.evidence_ids.every((id) => evidenceIds.has(id)))).toBe(true);
        expect(await documentXml(compared.draft_id, "cover_letter")).toContain("I hold a bachelor&apos;s degree qualification in finance, completed in 2004.");

        // Asking again returns the stored letter without another model call.
        const again = await post(`/${compared.draft_id}/documents`, { approval_id: approved.approval_id });
        expect(writerCalls).toHaveLength(1);
        expect(summaryCalls).toHaveLength(1);
        expect(again.preview.cover_letter).toBe(generated.preview.cover_letter);
        expect(again.preview.cv).toBe(generated.preview.cv);
        expect(again.cover_letter).toEqual(generated.cover_letter);
        expect(again.summary).toEqual(generated.summary);
      } finally {
        writerImpl = undefined;
        summaryImpl = undefined;
      }
    });
  });

  it("applies the candidate's review corrections: reject a pair, choose another fact, drop a row, write a gap sentence", async () => {
    await withModelEnv({ REQUIREMENTS_ENABLE_QUOTED: "false" }, async () => {
      const compared = await post("/compare", posting("https://careers.example.test/derivatives-lead-review", FULL_DESCRIPTION, "Derivatives Operating Model Lead Review"));
      const rows = compared.comparison.rows as Array<{ requirement_key: string; requirement: string; evidence: Array<{ id: string; statement: string }> }>;
      const evidence = compared.comparison.evidence as Array<{ id: string; evidence_type: string; fact_type?: string; statement: string }>;
      const reviewed = rows.find((row) => row.evidence.length > 0)!;
      const rejected = reviewed.evidence[0];
      const others = rows.filter((row) => row !== reviewed);
      expect(others.length).toBeGreaterThanOrEqual(2);
      const [dropped, gap] = others;
      const replacement = evidence.find((item) => item.evidence_type === "FACT" && ["ACHIEVEMENT", "PROJECT", "RESPONSIBILITY"].includes(item.fact_type ?? "")
        && !reviewed.evidence.some((linked) => linked.id === item.id))!;
      expect(replacement).toBeDefined();
      const engagement = evidence.find((item) => item.evidence_type === "ENGAGEMENT")!;
      const gapSentence = "I have not yet run a derivatives desk myself, though I designed its operating model.";
      const corrections = [
        { requirement_key: reviewed.requirement_key, status: "ACCEPTED", evidence_ids: [replacement.id] },
        { requirement_key: dropped.requirement_key, status: "NOT_APPLICABLE", evidence_ids: [] },
        { requirement_key: gap.requirement_key, status: "GAP", evidence_ids: [], gap_sentence: gapSentence },
      ];

      // Corrections must name this comparison's rows and document-eligible evidence.
      const unknownRow = await post(`/${compared.draft_id}/approve`, {
        approved: true, comparison_fingerprint: compared.comparison_fingerprint,
        corrections: [{ requirement_key: "P-999", status: "GAP", evidence_ids: [] }],
      }, 400);
      expect(unknownRow.message).toContain("P-999 is not a requirement in this comparison");
      const roleAsEvidence = await post(`/${compared.draft_id}/approve`, {
        approved: true, comparison_fingerprint: compared.comparison_fingerprint,
        corrections: [{ requirement_key: reviewed.requirement_key, status: "ACCEPTED", evidence_ids: [engagement.id] }],
      }, 400);
      expect(roleAsEvidence.message).toContain("not a document-eligible fact or credential");

      const approved = await post(`/${compared.draft_id}/approve`, { approved: true, comparison_fingerprint: compared.comparison_fingerprint, corrections });
      expect(approved.corrections_fingerprint).toMatch(/^[a-f0-9]{64}$/);
      expect(approved.revision).toBe(1);
      // The same review approves once; a plain approval of the same comparison is a different approval.
      const again = await post(`/${compared.draft_id}/approve`, { approved: true, comparison_fingerprint: compared.comparison_fingerprint, corrections: [...corrections].reverse() });
      expect(again.approval_id).toBe(approved.approval_id);
      const uncorrected = await post(`/${compared.draft_id}/approve`, { approved: true, comparison_fingerprint: compared.comparison_fingerprint });
      expect(uncorrected.approval_id).not.toBe(approved.approval_id);
      expect(uncorrected.corrections_fingerprint).toBe("");

      const generated = await post(`/${compared.draft_id}/documents`, { approval_id: approved.approval_id, include_match_section: true });
      expect(generated).toMatchObject({ revision: 1, corrections_applied: 3 });
      const matchSection = generated.preview.cv.split("## How my experience matches this role\n")[1]?.split("\n## ")[0] ?? "";
      const requirementLabel = reviewed.requirement.replace(/[.;:]+$/, "");
      expect(matchSection).toContain(`${requirementLabel}: ${replacement.statement}`);
      expect(matchSection).not.toContain(`${requirementLabel}: ${rejected.statement}`);
      // The row marked not applicable leaves both documents; the gap sentence is the candidate's own words.
      expect(generated.preview.cv).not.toContain(dropped.requirement.replace(/[.;:]+$/, ""));
      expect(generated.preview.cover_letter).not.toContain(dropped.requirement.replace(/[.;:]+$/, ""));
      expect(generated.preview.cover_letter).toContain(gapSentence);

      const stored = await pool!.query<{ corrections: unknown; corrections_fingerprint: string; revision: number }>(
        `SELECT corrections, corrections_fingerprint, revision FROM manual_application_preparation_approvals WHERE id=$1`, [approved.approval_id]);
      expect(stored.rows[0]).toMatchObject({ corrections_fingerprint: approved.corrections_fingerprint, revision: 1 });
      expect((stored.rows[0].corrections as Array<{ requirement_key: string }>).map((row) => row.requirement_key))
        .toEqual([reviewed.requirement_key, dropped.requirement_key, gap.requirement_key].sort());
      const cvRun = await pool!.query<{ id: string; output_manifest: Record<string, any> }>(
        `SELECT id, output_manifest FROM manual_application_document_runs WHERE approval_id=$1 AND document_type='CV'`, [approved.approval_id]);
      expect(cvRun.rows[0].output_manifest).toMatchObject({ revision: 1, corrections_fingerprint: approved.corrections_fingerprint });
      const claims = await pool!.query<{ claim_text: string; evidence_ids: string[]; requirement_keys: string[] }>(
        `SELECT claim_text, evidence_ids, requirement_keys FROM manual_application_document_claims WHERE manual_document_run_id=$1 AND section_label='Role requirements'`,
        [cvRun.rows[0].id]);
      expect(claims.rows.find((claim) => claim.requirement_keys.includes(reviewed.requirement_key))?.evidence_ids).toEqual([replacement.id]);
    });
  });

  it("retries only the AI summary in a new revision, keeping the stored AI letter", async () => {
    await withModelEnv({ OPENAI_API_KEY: "configured-for-mode-check", REQUIREMENTS_ENABLE_QUOTED: "false" }, async () => {
      writerCalls.length = 0;
      summaryCalls.length = 0;
      let summaryFails = true;
      summaryImpl = async (input) => {
        if (summaryFails) throw new Error("All model API calls failed: gemini 504 DEADLINE_EXCEEDED");
        const fact = input.allowedEvidence.find((item) => item.statement.includes("degree qualification"))!;
        const pair = input.pairs.find((candidate) => candidate.evidence.some((item) => item.id === fact.id))!;
        return {
          provider: "test", model: "fixture-summary", attempts: 1, fallbackUsed: false,
          sentences: [
            { text: "Finance-trained programme lead with a bachelor's degree qualification in finance.", evidence_ids: [fact.id], requirement_keys: [] },
            { text: "Brings documented finance training to operating model work.", evidence_ids: [fact.id], requirement_keys: [] },
            { text: "Grounds this role's delivery in that finance training.", evidence_ids: [fact.id], requirement_keys: [pair.requirement_key] },
          ],
        };
      };
      writerImpl = async (input) => {
        const fact = input.allowedEvidence.find((item) => item.statement.includes("degree qualification"))!;
        const pair = input.pairs.find((candidate) => candidate.evidence.some((item) => item.id === fact.id))!;
        return {
          provider: "test", model: "fixture-writer", attempts: 1, fallbackUsed: false,
          opening: { text: "Its focus on operating model design is the work I most want to do next.", requirement_keys: [pair.requirement_key] },
          gapNote: null,
          paragraphs: [
            [{ text: "I hold a bachelor's degree qualification in finance, completed in 2004.", evidence_ids: [fact.id], requirement_keys: [pair.requirement_key] }],
            [{ text: "That finance grounding underpins the operating model work this role describes.", evidence_ids: [fact.id], requirement_keys: [] }],
          ],
        };
      };
      try {
        const { compared, approved, generated } = await compareApproveGenerate("https://careers.example.test/derivatives-lead-retry", "Derivatives Operating Model Lead Retry");
        expect(generated.summary.mode).toBe("DETERMINISTIC");
        expect(generated.summary.reason).toContain("504 DEADLINE_EXCEEDED");
        expect(generated.cover_letter.mode).toBe("AI_WRITTEN");

        summaryFails = false;
        const retried = await post(`/${compared.draft_id}/approve`, { approved: true, comparison_fingerprint: compared.comparison_fingerprint, new_revision: true });
        expect(retried.revision).toBe(2);
        expect(retried.approval_id).not.toBe(approved.approval_id);
        const regenerated = await post(`/${compared.draft_id}/documents`, { approval_id: retried.approval_id, reuse_cover_letter_from: approved.approval_id });
        expect(summaryCalls).toHaveLength(2);
        expect(writerCalls).toHaveLength(1);
        expect(regenerated.summary.mode).toBe("AI_WRITTEN");
        expect(regenerated.preview.cv).toContain("Finance-trained programme lead");
        expect(regenerated.preview.cover_letter).toBe(generated.preview.cover_letter);
        expect(regenerated.cover_letter).toEqual(generated.cover_letter);
        const run = await letterRun(retried.approval_id);
        expect(run.output_manifest).toMatchObject({ cover_letter_mode: "AI_WRITTEN", reused_cover_letter_from: approved.approval_id, revision: 2 });
        expect(run.claims).toHaveLength(2);
        // The first revision's documents stay as they were.
        const first = await post(`/${compared.draft_id}/documents`, { approval_id: approved.approval_id });
        expect(first.summary.mode).toBe("DETERMINISTIC");

        // A letter can only be kept from an earlier revision of the same comparison and corrections.
        const other = await compareApproveGenerate("https://careers.example.test/derivatives-lead-retry-other", "Derivatives Operating Model Lead Other");
        const otherRetry = await post(`/${other.compared.draft_id}/approve`, { approved: true, comparison_fingerprint: other.compared.comparison_fingerprint, new_revision: true });
        await post(`/${other.compared.draft_id}/documents`, { approval_id: otherRetry.approval_id, reuse_cover_letter_from: approved.approval_id }, 400);
      } finally {
        writerImpl = undefined;
        summaryImpl = undefined;
      }
    });
  });

  it("falls back to the assembled letter, and records why, when a written sentence is not grounded", async () => {
    await withModelEnv({ OPENAI_API_KEY: "configured-for-mode-check", REQUIREMENTS_ENABLE_QUOTED: "false" }, async () => {
      writerImpl = async (input) => ({
        provider: "test", model: "fixture-writer", attempts: 1, fallbackUsed: false,
        opening: { text: "The role is the one I most want to do next.", requirement_keys: [input.pairs[0].requirement_key] },
        gapNote: null,
        paragraphs: [
          [{ text: "I have 15 years of derivatives leadership.", evidence_ids: [input.allowedEvidence[0].id], requirement_keys: [] }],
          [{ text: "I am a natural fit for this team.", evidence_ids: [input.allowedEvidence[0].id], requirement_keys: [] }],
        ],
      });
      try {
        const { approved, generated } = await compareApproveGenerate("https://careers.example.test/derivatives-lead-ungrounded", "Derivatives Operating Model Lead Ungrounded");
        expect(generated.cover_letter.mode).toBe("DETERMINISTIC");
        expect(generated.cover_letter.reason).toContain("numbers its cited evidence does not contain (15)");
        // No summary writer is configured here: the summary falls back on its own, with its reason.
        expect(generated.summary).toMatchObject({ mode: "DETERMINISTIC" });
        expect(generated.summary.reason).toContain("No summary writer is configured");
        expect(generated.preview.cover_letter).not.toContain("15 years");
        expect(generated.artifacts).toHaveLength(4);
        const run = await letterRun(approved.approval_id);
        expect(run.generator_version).toBe("manual_preparation_v1");
        expect(run.output_manifest.cover_letter_reason).toContain("(15)");
      } finally {
        writerImpl = undefined;
      }
    });
  });

  it("produces documents without placeholders or self-ratings, with the major past role ahead of minor ventures", async () => {
    if (!pool || !context) throw new Error("The manual router test pool is not initialized.");
    const shaped = await importShapedProfile(pool, context);
    const savedEnv = Object.fromEntries(MODEL_KEY_ENV.map((key) => [key, process.env[key]]));
    // No model key: requirement extraction is deterministic only, as in the failed baseline run.
    for (const key of MODEL_KEY_ENV) delete process.env[key];
    try {
      const post = async (route: string, body: object, expectedStatus = 200) => {
        if (route.endsWith("/documents")) return generateDocuments(route, body, expectedStatus);
        const response = await fetch(`${baseUrl}${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        const json = await response.json() as Record<string, any>;
        expect(response.status, JSON.stringify(json)).toBe(expectedStatus);
        return json;
      };
      const compared = await post("/compare", {
        schema_version: "manual_application_v1", candidate_profile_id: shaped.candidateProfileId, source_kind: "PASTED",
        title: "Product Lead - Systematic Commodity Trading", company: "Example Commodities",
        url: "https://careers.example.test/systematic-trading-product-lead", location: "Singapore",
        description: SYSTEMATIC_TRADING_PRODUCT_LEAD_DESCRIPTION,
      });
      const requirementTexts = (compared.comparison.rows as Array<{ requirement: string }>).map((row) => row.requirement);
      expect(requirementTexts).toContain("Working knowledge of derivatives, portfolio management and trade lifecycle operations.");
      expect(requirementTexts.join(" ")).not.toMatch(/Role specifies|Role includes a target|Role requires/);
      expect(JSON.stringify(compared.comparison.evidence)).not.toMatch(/Self-rating|not a target/i);

      // The review screen gets every role with its default layout; courses are not offered as roles.
      const plan = compared.role_plan as Array<{ engagement_id: string; label: string; kind: string; default_layout: string; default_source: string }>;
      const role = (label: string) => plan.find((item) => item.label === label);
      expect(role("Program Lead at Insurer Investment Management")).toMatchObject({ kind: "EMPLOYMENT", default_layout: "FULL" });
      // Profile-level layouts are the defaults, labelled as coming from the profile.
      expect(role("Founder at Neurodiversity Research Lab")).toMatchObject({ kind: "VENTURE", default_layout: "ONE_LINE", default_source: "PROFILE" });
      expect(role("Founder and AI Architect at Venture AI")).toMatchObject({ default_layout: "FULL", default_source: "PROFILE" });
      expect(role("Program Lead at Insurer Investment Management")?.default_source).toBe("AUTOMATIC");
      expect(role("Coordinator at Trading House")?.default_layout).toBe("SUMMARISED");
      expect(plan.some((item) => item.label.includes("Certification Sprint"))).toBe(false);

      const approved = await post(`/${compared.draft_id}/approve`, { approved: true, comparison_fingerprint: compared.comparison_fingerprint });
      const unknownRole = await post(`/${compared.draft_id}/documents`, { approval_id: approved.approval_id, role_layout: { "not-a-role": "HIDDEN" } }, 400);
      expect(JSON.stringify(unknownRole)).toContain("not in the approved comparison");
      const generated = await post(`/${compared.draft_id}/documents`, {
        approval_id: approved.approval_id,
        role_layout: { [role("Founder at Neurodiversity Research Lab")!.engagement_id]: "HIDDEN", [role("Founder in Residence at City University")!.engagement_id]: "HIDDEN" },
      });
      const cv = generated.preview.cv as string;
      for (const text of [cv, generated.preview.cover_letter as string]) {
        expect(text).not.toMatch(/Role specifies|Role includes a target|Self-rating|\/5\b|not a target/i);
      }
      const major = cv.indexOf("### Program Lead at Insurer Investment Management | Apr 2023 – Apr 2025");
      expect(major).toBeGreaterThan(-1);
      expect(cv.indexOf("### Founder and AI Architect at Venture AI")).toBeGreaterThan(major);
      // The candidate hid these two ventures.
      expect(cv).not.toContain("Neurodiversity Research Lab");
      expect(cv).not.toContain("City University");
      expect(cv).not.toContain("Certification Sprint");
      const summary = /## Summary\n([^\n]+)\n\n/.exec(cv);
      expect(summary?.[1]).toBeTruthy();
      // The institution is listed with the degree (this fixture has no issue date).
      expect(cv).toMatch(/## Education\n- Master of Science in Finance, Example University(\n|$)/);
      expect(cv).not.toContain("Professional Cloud Architect");
      // Pinned in the profile, so listed regardless of relevance to the job.
      expect(cv).toMatch(/## Certifications\n(- .*\n)*- Passed Level I of the CFA Program/);
      // A course is never evidence that a job requirement is met.
      expect(cv).not.toContain("certification sprint");

      // The test-database reset clears this draft's stored documents, so the same approval generates anew.
      const runIds = async () => (await pool!.query<{ id: string }>(
        "SELECT id FROM manual_application_document_runs WHERE approval_id = $1 ORDER BY id", [approved.approval_id])).rows.map((row) => row.id);
      const before = await runIds();
      const resetClient = await pool!.connect();
      try {
        expect(await resetManualDocuments(resetClient, context!, { draftId: compared.draft_id })).toMatchObject({ runs: 2, artifacts: 4 });
      } finally {
        resetClient.release();
      }
      expect(await runIds()).toEqual([]);
      const regenerated = await post(`/${compared.draft_id}/documents`, { approval_id: approved.approval_id });
      expect(regenerated.artifacts).toHaveLength(4);
      const after = await runIds();
      expect(after).toHaveLength(2);
      expect(after.some((id) => before.includes(id))).toBe(false);
    } finally {
      for (const key of MODEL_KEY_ENV) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    }
  });

  it("tells the candidate to paste LinkedIn postings instead of reporting a fetch failure", async () => {
    const response = await fetch(`${baseUrl}/fetch-description`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "https://www.linkedin.com/jobs/view/1234567890/", title: "Product Lead", company: "Example Commodities" }),
    });
    const body = await response.json() as { code?: string; message?: string };
    expect(response.status).toBe(422);
    expect(body.message).toContain("LinkedIn job pages can't be fetched");
    expect(body.message).toContain("paste it instead");
  });

  it("keeps generated documents downloadable after the posting gets a new version, but not regenerable", async () => {
    if (!profile) throw new Error("The manual router fixture profile is not imported.");
    const candidateProfileId = profile.candidateProfileId;
    const savedEnv = Object.fromEntries(MODEL_KEY_ENV.map((key) => [key, process.env[key]]));
    for (const key of MODEL_KEY_ENV) delete process.env[key];
    try {
      const post = async (route: string, body: object, expectedStatus = 200) => {
        if (route.endsWith("/documents")) return generateDocuments(route, body, expectedStatus);
        const response = await fetch(`${baseUrl}${route}`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        });
        const json = await response.json() as Record<string, any>;
        expect(response.status, JSON.stringify(json)).toBe(expectedStatus);
        return json;
      };
      const description = [
        "About the role: Example Bank is hiring a Risk Platform Lead in Singapore.",
        "Responsibilities: design target operating models and lead front office transformation programmes.",
        "Requirements: at least 8 years of experience in derivatives operations or investment technology.",
        "You must have a bachelor's degree in finance, economics or computer science.",
      ];
      const posting = (lines: string[]) => ({
        schema_version: "manual_application_v1", candidate_profile_id: candidateProfileId, source_kind: "PASTED",
        title: "Risk Platform Lead", company: "Example Bank", url: "https://careers.example.test/risk-platform-lead",
        location: "Singapore", description: lines.join("\n"),
      });

      const first = await post("/compare", posting(description));
      const approved = await post(`/${first.draft_id}/approve`, { approved: true, comparison_fingerprint: first.comparison_fingerprint });
      await post(`/${first.draft_id}/documents`, { approval_id: approved.approval_id });

      // Re-pasting the posting with an edited description makes a new job version current.
      const second = await post("/compare", posting([...description, "Experience with regulatory reporting is a plus."]));
      expect(second.comparison.canonical_job_id).toBe(first.comparison.canonical_job_id);
      expect(second.comparison.job_version_id).not.toBe(first.comparison.job_version_id);

      for (const [type, format] of [["cv", "docx"], ["cover_letter", "pdf"]]) {
        const download = await fetch(`${baseUrl}/${first.draft_id}/documents/${type}/${format}`);
        const body = await download.json() as Record<string, any>;
        expect(download.status, JSON.stringify(body)).toBe(200);
        expect(crypto.createHash("sha256").update(Buffer.from(body.content_base64, "base64")).digest("hex")).toBe(body.sha256);
      }
      // Currentness still guards generation: the old approval cannot produce new documents.
      const regenerate = await post(`/${first.draft_id}/documents`, { approval_id: approved.approval_id }, 409);
      expect(JSON.stringify(regenerate)).toMatch(/JOB_VERSION_CHANGED|APPROVAL_STALE/);
    } finally {
      for (const key of MODEL_KEY_ENV) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    }
  });

  it("stores one model pairing per comparison, reuses it through approve and generate, and records failures", async () => {
    if (!pool || !profile) throw new Error("The manual router test pool is not initialized.");
    const candidateProfileId = profile.candidateProfileId;
    const savedEnv = Object.fromEntries(MODEL_KEY_ENV.map((key) => [key, process.env[key]]));
    for (const key of MODEL_KEY_ENV) delete process.env[key];
    process.env.OPENAI_API_KEY = "configured-for-mode-check";
    process.env.REQUIREMENTS_ENABLE_QUOTED = "false";
    try {
      const post = async (route: string, body: object, expectedStatus = 200) => {
        if (route.endsWith("/documents")) return generateDocuments(route, body, expectedStatus);
        const response = await fetch(`${baseUrl}${route}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
        const json = await response.json() as Record<string, any>;
        expect(response.status, JSON.stringify(json)).toBe(expectedStatus);
        return json;
      };
      const posting = (url: string, title: string) => ({
        schema_version: "manual_application_v1", candidate_profile_id: candidateProfileId, source_kind: "PASTED",
        title, company: "Example Bank", url, location: "Singapore",
        description: [
          "Responsibilities: lead the derivatives operating model for front office portfolios.",
          "Requirements: hands-on experience operating Azure cloud infrastructure today.",
          "Experience leading derivatives operating model programmes for large portfolios is required.",
        ].join("\n"),
      });

      // The model pairs the derivatives programme with the operating-model requirement only.
      pairerCalls.length = 0;
      pairerImpl = async (input) => {
        const derivatives = input.evidence.find((item) => item.statement.includes("derivatives operating model"));
        const requirement = input.requirements.find((item) => item.requirement_text.includes("derivatives operating model programmes"));
        const cloud = input.requirements.find((item) => item.requirement_text.includes("Azure"));
        if (!derivatives || !requirement || !cloud) throw new Error("Expected requirement or evidence missing from the pairing input.");
        return { provider: "test", model: "fixture-pairer", pairs: [
          { requirement_key: requirement.requirement_key, evidence_id: derivatives.id, confidence: 0.92, justification: "Led a derivatives operating model programme." },
          { requirement_key: cloud.requirement_key, evidence_id: derivatives.id, confidence: 0.3, justification: "Not cloud work." },
        ] };
      };
      const compared = await post("/compare", posting("https://careers.example.test/pairing-ok", "Derivatives Operating Model Programme Lead"));
      expect(pairerCalls).toHaveLength(1);
      expect(pairerCalls[0].evidence.every((item) => item.evidence_type !== "ENGAGEMENT")).toBe(true);
      const rows = compared.comparison.rows as Array<{ requirement: string; evidence: Array<{ statement: string; confidence?: number; justification?: string }>; comparison_method: string }>;
      const derivativesRow = rows.find((row) => row.requirement.includes("derivatives operating model programmes"))!;
      expect(derivativesRow.evidence[0]).toMatchObject({ confidence: 0.92, justification: "Led a derivatives operating model programme." });
      expect(rows.find((row) => row.requirement.includes("Azure"))!.evidence).toEqual([]);
      expect(rows.every((row) => row.comparison_method === "model-judged pairing; advisory evidence only")).toBe(true);
      expect(compared.comparison.fit).toMatchObject({ verdict: expect.any(String), must_total: expect.any(Number) });
      expect(compared.comparison.suitability_warnings.join(" ")).not.toContain("AI evidence pairing");
      const stored = await pool.query("SELECT status, model, jsonb_array_length(pairs) AS pairs FROM manual_evidence_pairings WHERE job_version_id = $1",
        [compared.comparison.job_version_id]);
      expect(stored.rows).toEqual([{ status: "COMPLETED", model: "fixture-pairer", pairs: 1 }]);

      // Approve and generate rebuild the same comparison from the stored pairs, without calling the model again.
      const approved = await post(`/${compared.draft_id}/approve`, { approved: true, comparison_fingerprint: compared.comparison_fingerprint });
      const generated = await post(`/${compared.draft_id}/documents`, { approval_id: approved.approval_id });
      expect(generated.preview.cv).toContain("Led the derivatives operating model programme for a $25B portfolio.");
      expect(generated.preview.cv).not.toContain("Azure");
      const again = await post("/compare", posting("https://careers.example.test/pairing-ok", "Derivatives Operating Model Programme Lead"));
      expect(again.comparison_fingerprint).toBe(compared.comparison_fingerprint);
      expect(pairerCalls).toHaveLength(1);

      // A failed pairing is recorded, shown as a warning, and the comparison falls back to word matching.
      pairerImpl = async () => { throw new Error("provider unavailable"); };
      const failed = await post("/compare", posting("https://careers.example.test/pairing-failed", "Derivatives Operating Model Programme Lead Failed"));
      expect(failed.comparison.suitability_warnings.join(" ")).toContain("AI evidence pairing failed (provider unavailable)");
      expect((failed.comparison.rows as Array<{ comparison_method: string }>).every((row) => row.comparison_method === "distinctive-term overlap; potential evidence only")).toBe(true);
      const failedRow = await pool.query("SELECT status, error_message FROM manual_evidence_pairings WHERE job_version_id = $1", [failed.comparison.job_version_id]);
      expect(failedRow.rows[0]).toMatchObject({ status: "FAILED", error_message: "provider unavailable" });
    } finally {
      pairerImpl = undefined;
      for (const key of MODEL_KEY_ENV) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    }
  });

  it("keys the stored pairing on requirement content and never stores an empty pairing as completed", async () => {
    if (!pool || !context || !profile) throw new Error("The manual router test pool is not initialized.");
    const db = pool;
    const ctx = context;
    const candidateProfileId = profile.candidateProfileId;
    const savedEnv = Object.fromEntries(MODEL_KEY_ENV.map((key) => [key, process.env[key]]));
    for (const key of MODEL_KEY_ENV) delete process.env[key];
    process.env.OPENAI_API_KEY = "configured-for-mode-check";
    process.env.REQUIREMENTS_ENABLE_QUOTED = "false";
    try {
      // A posting whose description yields no requirement lines, so its set starts empty.
      const job = await ingestPipelineJob(db, ctx, "pairing-fingerprint-1", "https://careers.example.test/pairing-fingerprint",
        "Pairing Keying Analyst", [
          "About the role: Example Bank is hiring an analyst in Singapore to join a friendly, growing team.",
          "The team sits in the head office and works with colleagues across several departments each day.",
          "We offer a collaborative culture, regular learning sessions and a central city location.",
        ]);
      // The fixture states the description as complete so that extraction runs and yields an empty set.
      await db.query(`UPDATE canonical_jobs SET description_quality_status = 'COMPLETE' WHERE workspace_id = $1 AND id = $2`, [ctx.workspaceId, job.canonicalJobId]);
      await runRequirementsExtraction(db, { context: ctx, jobVersionIds: [job.jobVersionId], quotedMode: "deterministic_only" });
      const setId = (await db.query<{ id: string }>(
        `SELECT active_requirement_set_id AS id FROM job_versions WHERE workspace_id = $1 AND id = $2`, [ctx.workspaceId, job.jobVersionId])).rows[0].id;
      const setRequirements = async () => (await db.query<{ n: string }>(
        `SELECT count(*) AS n FROM job_requirements WHERE workspace_id = $1 AND requirement_set_id = $2 AND status <> 'REJECTED'`, [ctx.workspaceId, setId])).rows[0].n;
      expect(await setRequirements()).toBe("0");
      const storedRows = () => db.query(
        `SELECT * FROM manual_evidence_pairings WHERE workspace_id = $1 AND job_version_id = $2 ORDER BY created_at, id`, [ctx.workspaceId, job.jobVersionId]);
      const pairEveryRequirement = async (input: EvidencePairingInput) => {
        const evidence = input.evidence[0];
        return { provider: "test", model: "fixture-pairer", pairs: input.requirements.map((requirement) => ({
          requirement_key: requirement.requirement_key, evidence_id: evidence.id, confidence: 0.9, justification: "Fixture pairing.",
        })) };
      };
      const compareExisting = () => prepareComparisonForExistingJobVersion(db, ctx, { ...job, candidateProfileId }, {
        evidencePairer: async (input) => { pairerCalls.push(input); return pairEveryRequirement(input); },
      });
      pairerImpl = pairEveryRequirement;
      pairerCalls.length = 0;

      // (a) The set has no requirements: the comparison runs, nothing is stored, the pairer is not called.
      const empty = await compareExisting();
      expect(empty.comparison.requirements).toEqual([]);
      expect(pairerCalls).toHaveLength(0);
      expect((await storedRows()).rows).toEqual([]);
      const emptyWarnings = empty.comparison.suitability_warnings.join(" ");
      expect(emptyWarnings).toContain("no requirements to match");
      expect(emptyWarnings).not.toContain("AI evidence pairing has not run");

      // Requirements are added to the SAME set: the pairer now runs and its pairs are stored.
      for (const [index, text] of ["Experience leading derivatives operating model programmes.", "A bachelor's degree in finance or economics."].entries()) {
        await db.query(
          `INSERT INTO job_requirements (workspace_id, canonical_job_id, job_version_id, requirement_set_id, requirement_key, requirement_type,
             importance, requirement_text, quote_text, quote_start_offset, quote_end_offset, extractor_type, extractor_version, confidence, status)
           VALUES ($1,$2,$3,$4,$5,'DOMAIN','MUST',$6,$6,0,$7,'LLM_QUOTED','fixture',0.9,'VALIDATED')`,
          [ctx.workspaceId, job.canonicalJobId, job.jobVersionId, setId, `FIXTURE_REQ_${index + 1}`, text, text.length]);
      }
      const filled = await compareExisting();
      expect(filled.comparison.requirements.length).toBeGreaterThan(0);
      expect(pairerCalls).toHaveLength(1);
      const afterFill = (await storedRows()).rows;
      expect(afterFill).toHaveLength(1);
      expect(afterFill[0]).toMatchObject({ status: "COMPLETED", model: "fixture-pairer", requirement_set_id: setId });
      expect(afterFill[0].requirements_fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect((afterFill[0].pairs as unknown[]).length).toBeGreaterThan(0);

      // (c) The same requirements again reuse the stored pairing.
      const reused = await compareExisting();
      expect(reused.comparisonFingerprint).toBe(filled.comparisonFingerprint);
      expect(pairerCalls).toHaveLength(1);
      expect((await storedRows()).rows).toHaveLength(1);

      // (b) A COMPLETED row from before the fingerprint existed is left untouched and no longer matches.
      await db.query(`DELETE FROM manual_evidence_pairings WHERE workspace_id = $1 AND job_version_id = $2`, [ctx.workspaceId, job.jobVersionId]);
      const legacy = (await db.query(
        `INSERT INTO manual_evidence_pairings
           (workspace_id, job_version_id, requirement_set_id, profile_version_id, method, status, pairs)
         SELECT $1, $2, $3, profile_version_id, method, 'COMPLETED', '[]'::jsonb
         FROM (SELECT $4::uuid AS profile_version_id, $5::text AS method) fixed
         RETURNING *`,
        [ctx.workspaceId, job.jobVersionId, setId, filled.comparison.profile_version_id, (afterFill[0] as { method: string }).method])).rows[0];
      expect(legacy.requirements_fingerprint).toBeNull();
      pairerCalls.length = 0;
      await compareExisting();
      expect(pairerCalls).toHaveLength(1);
      const both = (await storedRows()).rows;
      expect(both).toHaveLength(2);
      const legacyAfter = both.find((row) => row.id === legacy.id);
      expect(legacyAfter).toEqual(legacy);
      expect(both.find((row) => row.id !== legacy.id)!.requirements_fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(manualRequirementsFingerprint([])).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      pairerImpl = undefined;
      for (const key of MODEL_KEY_ENV) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    }
  });

  it("computes the same requirements fingerprint whatever the order, and a different one when the text changes", () => {
    const first = { requirement_key: "R1", requirement_type: "SKILL", importance: "MUST", requirement_text: "Experience with SQL." };
    const second = { requirement_key: "R2", requirement_type: "SKILL", importance: "NICE", requirement_text: "Experience with Python." };
    expect(manualRequirementsFingerprint([first, second])).toBe(manualRequirementsFingerprint([second, first]));
    expect(manualRequirementsFingerprint([first, second])).not.toBe(manualRequirementsFingerprint([first, { ...second, requirement_text: "Experience with R." }]));
    expect(manualRequirementsFingerprint([first])).not.toBe(manualRequirementsFingerprint([first, second]));
  });

  it("checks download membership without a read-only transaction error", async () => {
    const response = await fetch(`${baseUrl}/${crypto.randomUUID()}/documents/CV/DOCX`);
    const body = await response.json() as { error?: { code?: string } | string };

    expect(response.status).toBe(404);
    expect(JSON.stringify(body)).toContain("NOT_FOUND");
  });

  it("prepares a comparison for a job the pipeline already holds, idempotently, ready to approve and generate", async () => {
    if (!pool || !context || !profile) throw new Error("The manual router test pool is not initialized.");
    const db = pool;
    const ctx = context;
    const candidateProfileId = profile.candidateProfileId;
    const ingest = (description: string[]) => ingestPipelineJob(db, ctx, "pipeline-ref-data-1",
      "https://careers.example.test/pipeline/reference-data-lead", "Reference Data Platform Lead", description);
    const description = [
      "About the role: Example Bank is hiring a Reference Data Platform Lead in Singapore.",
      "Responsibilities: design target operating models and lead front office transformation programmes.",
      "Requirements: at least 8 years of experience in derivatives operations or investment technology.",
      "You must have a bachelor's degree in finance, economics or computer science.",
    ];
    const savedEnv = Object.fromEntries(MODEL_KEY_ENV.map((key) => [key, process.env[key]]));
    for (const key of MODEL_KEY_ENV) delete process.env[key];
    try {
      const job = await ingest(description);
      const observationCount = async () => Number((await db.query<{ n: string }>(
        `SELECT count(*) AS n FROM raw_job_observations WHERE workspace_id = $1`, [ctx.workspaceId])).rows[0].n);
      const before = await observationCount();

      const first = await prepareComparisonForExistingJobVersion(db, ctx, { ...job, candidateProfileId });
      expect(first).toMatchObject({
        comparisonId: first.draftId, reused: false, canonicalJobId: job.canonicalJobId, jobVersionId: job.jobVersionId,
        sourceObservationId: job.observationId, candidateProfileId,
      });
      expect(first.comparison.job_version_id).toBe(job.jobVersionId);
      expect(first.comparison.requirements.length).toBeGreaterThan(0);
      expect(first.selectableEvidence.length).toBeGreaterThan(0);
      // No posting content is staged: the pipeline's observation is cited as it is.
      expect(await observationCount()).toBe(before);

      const again = await prepareComparisonForExistingJobVersion(db, ctx, { ...job, candidateProfileId });
      expect(again).toMatchObject({ comparisonId: first.comparisonId, comparisonFingerprint: first.comparisonFingerprint, reused: true });
      const drafts = await db.query(`SELECT id FROM manual_application_drafts WHERE workspace_id = $1 AND job_version_id = $2`, [ctx.workspaceId, job.jobVersionId]);
      expect(drafts.rowCount).toBe(1);

      // The comparison id drives the existing approve and generate routes unchanged.
      const approved = await post(`/${first.comparisonId}/approve`, { approved: true, comparison_fingerprint: first.comparisonFingerprint });
      const generated = await post(`/${first.comparisonId}/documents`, { approval_id: approved.approval_id });
      expect(generated.ok).toBe(true);

      // Refusals carry the same codes as the manual route.
      const refusal = (request: Parameters<typeof prepareComparisonForExistingJobVersion>[2]) =>
        prepareComparisonForExistingJobVersion(db, ctx, request).then(() => null, (error: unknown) => error as ManualFlowError);
      expect(await refusal({ canonicalJobId: job.canonicalJobId, jobVersionId: crypto.randomUUID(), candidateProfileId }))
        .toMatchObject({ status: 404, code: "NOT_FOUND" });
      // Two candidates have active profiles by now, so the caller must say which one.
      expect(await refusal({ canonicalJobId: job.canonicalJobId, jobVersionId: job.jobVersionId }))
        .toMatchObject({ status: 400, code: "INVALID_REQUEST" });

      const newer = await ingest([...description, "Experience with regulatory reporting is a plus."]);
      expect(newer.canonicalJobId).toBe(job.canonicalJobId);
      expect(await refusal({ ...job, candidateProfileId })).toMatchObject({ status: 409, code: "JOB_VERSION_CHANGED" });
    } finally {
      for (const key of MODEL_KEY_ENV) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    }
  });

  describe("AI quoted extraction for a job whose active requirement set is rules-only", () => {
    const DESCRIPTION = (role: string) => [
      `About the role: Example Bank is hiring a ${role} in Singapore.`,
      "Responsibilities: lead market and reference data programmes across trading and risk.",
      "Requirements: at least 8 years of experience in market data or investment technology.",
      "You must have a bachelor's degree in finance, economics or computer science.",
    ];
    const QUOTE_ONE = "lead market and reference data programmes across trading and risk";
    const QUOTE_TWO = "at least 8 years of experience in market data or investment technology";
    const quotedPayload = (quotes: string[]) => ({
      schema_version: "2.2.0",
      requirements: quotes.map((quote, index) => ({
        requirement_key: `R-${String(index + 1).padStart(3, "0")}`, requirement_type: "FUNCTION", importance: "MUST",
        requirement_text: `Invented requirement ${index + 1}`, quote_text: quote, confidence: 0.9,
      })),
    });
    const validProvider = (quotes = [QUOTE_ONE, QUOTE_TWO]) => async (): Promise<QuotedExtractorResult> =>
      ({ payload: quotedPayload(quotes), provider: "fake-provider", model: "fake-model" });

    async function pipelineJob(externalId: string, role: string) {
      const job = await ingestPipelineJob(pool!, context!, externalId, `https://careers.example.test/pipeline/${externalId}`, role, DESCRIPTION(role));
      // The pipeline's deterministic stage, which its match and Apply Now currentness are tied to.
      await runRequirementsExtraction(pool!, { context: context!, jobVersionIds: [job.jobVersionId], quotedMode: "deterministic_only" });
      return job;
    }
    /** Every row the pipeline owns for the version: the active pointer, its set, runs, requirements, stage state, events, the job row. */
    async function pipelineRecords(job: { canonicalJobId: string; jobVersionId: string }) {
      const db = pool!;
      const ws = context!.workspaceId;
      const version = (await db.query<{ active_requirement_set_id: string }>(
        `SELECT active_requirement_set_id FROM job_versions WHERE workspace_id = $1 AND id = $2`, [ws, job.jobVersionId])).rows[0];
      const rows = async (sql: string, params: unknown[]) => (await db.query(sql, params)).rows;
      return {
        activeSetId: version.active_requirement_set_id,
        set: await rows(`SELECT * FROM requirement_sets WHERE workspace_id = $1 AND id = $2`, [ws, version.active_requirement_set_id]),
        runs: await rows(`SELECT * FROM requirement_extraction_runs WHERE workspace_id = $1 AND requirement_set_id = $2 ORDER BY id`, [ws, version.active_requirement_set_id]),
        requirements: await rows(`SELECT * FROM job_requirements WHERE workspace_id = $1 AND requirement_set_id = $2 ORDER BY requirement_key`, [ws, version.active_requirement_set_id]),
        pipelineState: await rows(`SELECT * FROM job_version_pipeline_state WHERE workspace_id = $1 AND job_version_id = $2 ORDER BY current_stage`, [ws, job.jobVersionId]),
        events: await rows(`SELECT id FROM pipeline_stage_events WHERE workspace_id = $1 AND job_version_id = $2 ORDER BY id`, [ws, job.jobVersionId]),
        jobVersion: await rows(`SELECT * FROM job_versions WHERE workspace_id = $1 AND id = $2`, [ws, job.jobVersionId]),
        job: await rows(`SELECT * FROM canonical_jobs WHERE workspace_id = $1 AND id = $2`, [ws, job.canonicalJobId]),
      };
    }
    const zeroChecks = async () => (await runZeroChecks(pool!, context!.workspaceId))
      .map((check) => ({ name: check.name, total: check.total, sample: check.sample }));
    const compareExisting = (job: { canonicalJobId: string; jobVersionId: string }) => post("/compare-existing", {
      schema_version: "manual_application_v1", canonical_job_id: job.canonicalJobId, job_version_id: job.jobVersionId,
      candidate_profile_id: profile!.candidateProfileId,
    });
    const quotedRuns = async (jobVersionId: string) => (await pool!.query<{ requirement_set_id: string; status: string; provider: string | null }>(
      `SELECT requirement_set_id, status, provider FROM requirement_extraction_runs
       WHERE workspace_id = $1 AND job_version_id = $2 AND run_type = 'LLM_QUOTED' ORDER BY started_at, id`,
      [context!.workspaceId, jobVersionId])).rows;
    const aiWarning = (comparison: { suitability_warnings: string[] }) => comparison.suitability_warnings.find((line) => line.startsWith("AI requirement extraction"));

    it("runs the AI extraction into a new set the draft binds to, leaves every pipeline record as it was, and does not run twice", async () => {
      await withModelEnv({ GEMINI_API_KEY: "test-key-never-sent" }, async () => {
        const job = await pipelineJob("pipeline-quoted-1", "Market Data Lead");
        const before = await pipelineRecords(job);
        const zeroBefore = await zeroChecks();
        expect(manualQuotedRequirementMode()).toBe("with_quoted");
        expect(before.requirements.every((row: any) => row.extractor_type === "DETERMINISTIC")).toBe(true);
        quotedCalls.length = 0;
        quotedImpl = validProvider();

        const first = await compareExisting(job);
        expect(quotedCalls).toHaveLength(1);
        expect(quotedCalls[0]).toMatchObject({ jobVersionId: job.jobVersionId, interactive: true });
        const boundSetId = first.comparison.requirement_set_id as string;
        expect(boundSetId).not.toBe(before.activeSetId);
        const shown = first.comparison.requirements.map((row: { requirement_text: string }) => row.requirement_text).join("\n");
        expect(shown).toContain("Invented requirement 1");
        expect(shown).toContain("Invented requirement 2");
        expect(aiWarning(first.comparison)).toBeUndefined();

        // The new set and its audit rows, beside the pipeline's.
        const stored = await pool!.query<{ extractor_type: string; n: string }>(
          `SELECT extractor_type, count(*) AS n FROM job_requirements WHERE workspace_id = $1 AND requirement_set_id = $2 GROUP BY extractor_type`,
          [context!.workspaceId, boundSetId]);
        expect(Object.fromEntries(stored.rows.map((row) => [row.extractor_type, Number(row.n)]))).toMatchObject({ LLM_QUOTED: 2 });
        expect(await quotedRuns(job.jobVersionId)).toEqual([{ requirement_set_id: boundSetId, status: "COMPLETED", provider: "fake-provider" }]);
        const identity = await pool!.query<{ quoted_extractor_version: string; quoted_enabled: boolean }>(
          `SELECT ri.quoted_extractor_version, ri.quoted_enabled FROM requirement_sets rs
           JOIN requirement_set_identities ri ON ri.id = rs.requirement_identity_id WHERE rs.id = $1`, [boundSetId]);
        expect(identity.rows[0]).toMatchObject({ quoted_enabled: true });
        expect(identity.rows[0].quoted_extractor_version).toMatch(/^manual_quoted_provider_/);

        // The pipeline's pointer, set, runs, requirements, stage state, events and job rows are as before,
        // so no stage treats the job as stale and the zero checks read the same.
        expect(await pipelineRecords(job)).toEqual(before);
        expect(await zeroChecks()).toEqual(zeroBefore);

        // A second comparison reuses the draft and the set; no second extraction, no second set.
        const second = await compareExisting(job);
        expect(quotedCalls).toHaveLength(1);
        expect(second.draft_id).toBe(first.draft_id);
        expect(second.comparison.requirement_set_id).toBe(boundSetId);
        expect(await quotedRuns(job.jobVersionId)).toHaveLength(1);
        const sets = await pool!.query(`SELECT id FROM requirement_sets WHERE workspace_id = $1 AND job_version_id = $2`, [context!.workspaceId, job.jobVersionId]);
        expect(sets.rowCount).toBe(2);

        // Approve and generate re-derive the same bound set from stored rows.
        const approved = await post(`/${first.draft_id}/approve`, { approved: true, comparison_fingerprint: first.comparison_fingerprint });
        expect((await generateDocuments(`/${first.draft_id}/documents`, { approval_id: approved.approval_id })).ok).toBe(true);
        // The draft, the approval and the document run each persist the set they used: the new set, not the pipeline's.
        for (const table of ["manual_application_drafts", "manual_application_preparation_approvals", "manual_application_document_runs"]) {
          const used = await pool!.query<{ requirement_set_id: string }>(
            `SELECT DISTINCT requirement_set_id FROM ${table} WHERE workspace_id = $1 AND job_version_id = $2`, [context!.workspaceId, job.jobVersionId]);
          expect(used.rows.map((row) => row.requirement_set_id), table).toEqual([boundSetId]);
        }
        expect(await pipelineRecords(job)).toEqual(before);
        expect(await zeroChecks()).toEqual(zeroBefore);
      });
    });

    it("honours REQUIREMENTS_ENABLE_QUOTED=false: no AI call, the deterministic set, the existing warning", async () => {
      await withModelEnv({ GEMINI_API_KEY: "test-key-never-sent", REQUIREMENTS_ENABLE_QUOTED: "false" }, async () => {
        const job = await pipelineJob("pipeline-quoted-optout", "Market Data Analyst");
        const before = await pipelineRecords(job);
        quotedCalls.length = 0;
        quotedImpl = validProvider();
        expect(manualQuotedRequirementMode()).toBe("deterministic_only");
        const opened = await compareExisting(job);
        expect(quotedCalls).toHaveLength(0);
        expect(opened.comparison.requirement_set_id).toBe(before.activeSetId);
        expect(aiWarning(opened.comparison)).toContain("did not run");
        expect(await quotedRuns(job.jobVersionId)).toHaveLength(0);
        expect(await pipelineRecords(job)).toEqual(before);
      });
    });

    // A posting the rules read as rich (five or more posting items) whose lines documents cannot use:
    // location, permit, language and travel conditions are judged by the gates, never matched against evidence.
    const WORKABILITY_ONLY = [
      "About the role: Example Bank is hiring a Reference Data Analyst in Singapore.",
      "Requirements:",
      "- Must be based in Singapore",
      "- Valid work permit required to work in Singapore",
      "- Fluent English required",
      "- Fluency in Mandarin is required",
      "- Willing to travel up to 30% of the time",
      "- Must work onsite five days a week",
      "- Right to work in Singapore is required",
      "- Visa sponsorship is not available",
    ];
    // A posting whose own requirement lines are enough for the documents without AI.
    const USABLE_LINES = [
      "About the role: Example Bank is hiring a Vendor Data Manager in Singapore.",
      "Requirements:",
      "- Strong knowledge of market data vendors and feeds",
      "- Experience with reference data governance programmes",
      "- Proficiency in SQL and Python for analysis",
      "- Experience managing vendor contracts and budgets",
      "- Knowledge of derivatives and fixed income products",
      "- Excellent stakeholder communication across desks",
    ];
    const rawJob = (externalId: string, role: string, lines: string[]) =>
      ingestPipelineJob(pool!, context!, externalId, `https://careers.example.test/pipeline/${externalId}`, role, lines)
        .then(async (job) => {
          await runRequirementsExtraction(pool!, { context: context!, jobVersionIds: [job.jobVersionId], quotedMode: "deterministic_only" });
          return job;
        });
    const shownTexts = (comparison: { requirements: Array<{ requirement_text: string }> }) => comparison.requirements.map((row) => row.requirement_text).join("\n");
    const noRequirementsWarning = (comparison: { suitability_warnings: string[] }) =>
      comparison.suitability_warnings.find((line) => line.startsWith("This comparison has no requirements to match"));

    it("asks the AI when the rules found posting items the documents cannot use, and shows its requirements", async () => {
      await withModelEnv({ GEMINI_API_KEY: "test-key-never-sent" }, async () => {
        const job = await rawJob("pipeline-quoted-workability", "Reference Data Analyst", WORKABILITY_ONLY);
        const before = await pipelineRecords(job);
        const zeroBefore = await zeroChecks();
        // The old rule saw enough items (5 or more) and would have skipped the AI.
        const items = await pool!.query<{ n: string }>(
          `SELECT count(*) AS n FROM job_requirements WHERE workspace_id = $1 AND requirement_set_id = $2`, [context!.workspaceId, before.activeSetId]);
        expect(Number(items.rows[0].n)).toBeGreaterThanOrEqual(5);
        quotedCalls.length = 0;
        quotedImpl = validProvider(["Must be based in Singapore", "Fluent English required"]);
        const opened = await compareExisting(job);
        expect(quotedCalls).toHaveLength(1);
        expect(shownTexts(opened.comparison)).toContain("Invented requirement 1");
        expect(aiWarning(opened.comparison)).toBeUndefined();
        expect(noRequirementsWarning(opened.comparison)).toBeUndefined();
        expect((await quotedRuns(job.jobVersionId)).map((run) => run.status)).toEqual(["COMPLETED"]);
        expect(await pipelineRecords(job)).toEqual(before);
        expect(await zeroChecks()).toEqual(zeroBefore);
      });
    });

    it("does not call the AI when the posting's own lines give enough usable requirements", async () => {
      await withModelEnv({ GEMINI_API_KEY: "test-key-never-sent" }, async () => {
        const job = await rawJob("pipeline-quoted-enough", "Vendor Data Manager", USABLE_LINES);
        const before = await pipelineRecords(job);
        quotedCalls.length = 0;
        quotedImpl = validProvider();
        const opened = await compareExisting(job);
        expect(quotedCalls).toHaveLength(0);
        expect(opened.comparison.requirements.length).toBeGreaterThanOrEqual(5);
        expect(aiWarning(opened.comparison)).toBeUndefined();
        expect(noRequirementsWarning(opened.comparison)).toBeUndefined();
        const runs = await pool!.query<{ provider: string; model: string; status: string }>(
          `SELECT provider, model, status FROM requirement_extraction_runs
           WHERE workspace_id = $1 AND job_version_id = $2 AND run_type = 'LLM_QUOTED'`, [context!.workspaceId, job.jobVersionId]);
        expect(runs.rows).toEqual([{ provider: "RULES", model: "AI_NOT_NEEDED", status: "COMPLETED" }]);
        // A second comparison does not ask either, and the pipeline's records are unchanged.
        await compareExisting(job);
        expect(quotedCalls).toHaveLength(0);
        expect(await pipelineRecords(job)).toEqual(before);
      });
    });

    it("warns when the AI returns no requirements, whether the payload is empty or missing; it never passes silently", async () => {
      await withModelEnv({ GEMINI_API_KEY: "test-key-never-sent" }, async () => {
        // Empty requirement list: rejected by the strict schema, recorded FAILED, shown as a warning.
        const emptyJob = await rawJob("pipeline-quoted-empty", "Reference Data Analyst", WORKABILITY_ONLY);
        quotedCalls.length = 0;
        quotedImpl = async () => ({ payload: { schema_version: "2.2.0", requirements: [] }, provider: "fake-provider", model: "fake-model" });
        const empty = await compareExisting(emptyJob);
        expect(quotedCalls).toHaveLength(1);
        expect(aiWarning(empty.comparison)).toContain("AI requirement extraction failed");
        expect(noRequirementsWarning(empty.comparison)).toBeDefined();

        // No payload at all: recorded COMPLETED with zero requirements (the #345 reviewer's case), and still warned.
        const nullJob = await rawJob("pipeline-quoted-null", "Reference Data Associate", WORKABILITY_ONLY);
        quotedImpl = async () => null;
        const nothing = await compareExisting(nullJob);
        expect((await quotedRuns(nullJob.jobVersionId)).map((run) => run.status)).toEqual(["COMPLETED"]);
        expect(aiWarning(nothing.comparison)).toContain("returned no requirements");
        expect(noRequirementsWarning(nothing.comparison)).toBeDefined();
        expect(nothing.comparison.requirements).toEqual([]);

        // A null payload on a posting whose lines still give some requirements: the AI warning alone.
        const someJob = await rawJob("pipeline-quoted-null-some", "Reference Data Lead", DESCRIPTION("Reference Data Lead"));
        const some = await compareExisting(someJob);
        expect(aiWarning(some.comparison)).toContain("returned no requirements");
        expect(some.comparison.requirements.length).toBeGreaterThan(0);
        expect(noRequirementsWarning(some.comparison)).toBeUndefined();
      });
    });

    it("re-runs the AI for an earlier AI_NOT_NEEDED manual set that gives no usable requirements, and keeps a real completed run", async () => {
      await withModelEnv({ GEMINI_API_KEY: "test-key-never-sent" }, async () => {
        const job = await rawJob("pipeline-quoted-legacy", "Reference Data Analyst", WORKABILITY_ONLY);
        const before = await pipelineRecords(job);
        // The state the earlier rule left: a manual set whose only AI run is "AI not needed".
        quotedCalls.length = 0;
        quotedImpl = async () => { throw new Error("provider unavailable"); };
        await compareExisting(job);
        await pool!.query(
          `UPDATE requirement_extraction_runs SET status = 'COMPLETED', provider = 'RULES', model = 'AI_NOT_NEEDED',
             error_message = NULL, response_payload = '{"skipped":"rules_found_enough_items"}'::jsonb
           WHERE workspace_id = $1 AND job_version_id = $2 AND run_type = 'LLM_QUOTED'`, [context!.workspaceId, job.jobVersionId]);
        const legacySet = (await quotedRuns(job.jobVersionId))[0].requirement_set_id;
        quotedCalls.length = 0;

        // The opt-out is honoured: no AI call, and the empty comparison says so.
        await withModelEnv({ GEMINI_API_KEY: "test-key-never-sent", REQUIREMENTS_ENABLE_QUOTED: "false" }, async () => {
          const skipped = await compareExisting(job);
          expect(quotedCalls).toHaveLength(0);
          expect(noRequirementsWarning(skipped.comparison)).toBeDefined();
        });

        quotedImpl = validProvider(["Must be based in Singapore", "Fluent English required"]);
        const rerun = await compareExisting(job);
        expect(quotedCalls).toHaveLength(1);
        expect(rerun.comparison.requirement_set_id).toBe(legacySet);
        expect(shownTexts(rerun.comparison)).toContain("Invented requirement 1");
        expect(noRequirementsWarning(rerun.comparison)).toBeUndefined();
        expect((await quotedRuns(job.jobVersionId)).map((run) => [run.status, run.provider])).toEqual([["COMPLETED", "RULES"], ["COMPLETED", "fake-provider"]]);

        // A real completed AI run is not repeated.
        await compareExisting(job);
        expect(quotedCalls).toHaveLength(1);
        expect(await pipelineRecords(job)).toEqual(before);
      });
    });

    it("records a provider failure as a FAILED run and the existing warning; the job keeps its state and the next comparison retries on the same set", async () => {
      await withModelEnv({ GEMINI_API_KEY: "test-key-never-sent" }, async () => {
        const job = await pipelineJob("pipeline-quoted-fail", "Reference Data Lead");
        const before = await pipelineRecords(job);
        const zeroBefore = await zeroChecks();
        quotedCalls.length = 0;
        quotedImpl = async () => { throw new Error("provider unavailable"); };
        const failed = await compareExisting(job);
        expect(quotedCalls).toHaveLength(1);
        expect(aiWarning(failed.comparison)).toContain("AI requirement extraction failed");
        // The deterministic requirements are still shown; nothing about the job is rejected or changed.
        expect(failed.comparison.requirements.length).toBeGreaterThan(0);
        const afterFailure = await pipelineRecords(job);
        expect(afterFailure).toEqual(before);
        expect(afterFailure.job[0].processing_state).not.toBe("HARD_REJECTED");
        expect(await zeroChecks()).toEqual(zeroBefore);
        const failedRuns = await quotedRuns(job.jobVersionId);
        expect(failedRuns).toHaveLength(1);
        expect(failedRuns[0].status).toBe("FAILED");

        // A schema-invalid payload is a failure too, not an error.
        quotedImpl = async () => ({ payload: { requirements: [] }, provider: "fake-provider", model: "fake-model" });
        expect(aiWarning((await compareExisting(job)).comparison)).toContain("AI requirement extraction failed");
        // A quote that is not in the posting fails validation: nothing from it is stored.
        quotedImpl = async () => ({ payload: quotedPayload(["this sentence is not anywhere in the posting"]), provider: "fake-provider", model: "fake-model" });
        const invalidQuote = await compareExisting(job);
        expect(aiWarning(invalidQuote.comparison)).toContain("AI requirement extraction failed");
        expect(invalidQuote.comparison.requirements.map((row: { requirement_text: string }) => row.requirement_text).join("\n")).not.toContain("Invented requirement");

        // The provider recovers: the same manual set gets its quoted requirements.
        quotedImpl = validProvider();
        const recovered = await compareExisting(job);
        expect(aiWarning(recovered.comparison)).toBeUndefined();
        const runs = await quotedRuns(job.jobVersionId);
        expect(runs.map((run) => run.status)).toEqual(["FAILED", "FAILED", "FAILED", "COMPLETED"]);
        expect(new Set(runs.map((run) => run.requirement_set_id)).size).toBe(1);
        expect(recovered.comparison.requirement_set_id).toBe(runs[0].requirement_set_id);
        expect(await pipelineRecords(job)).toEqual(before);
        expect(await zeroChecks()).toEqual(zeroBefore);
      });
    });

    it("does not extract again when the pipeline's own active set already has a completed AI run", async () => {
      await withModelEnv({ GEMINI_API_KEY: "test-key-never-sent" }, async () => {
        const job = await ingestPipelineJob(pool!, context!, "pipeline-quoted-active", "https://careers.example.test/pipeline/quoted-active",
          "Data Governance Lead", DESCRIPTION("Data Governance Lead"));
        await runRequirementsExtraction(pool!, { context: context!, jobVersionIds: [job.jobVersionId], quotedMode: "with_quoted", quotedExtractor: validProvider() });
        const before = await pipelineRecords(job);
        expect((await quotedRuns(job.jobVersionId)).map((run) => run.status)).toEqual(["COMPLETED"]);
        quotedCalls.length = 0;
        quotedImpl = validProvider();
        const opened = await compareExisting(job);
        expect(quotedCalls).toHaveLength(0);
        expect(opened.comparison.requirement_set_id).toBe(before.activeSetId);
        expect(await pipelineRecords(job)).toEqual(before);
      });
    });
  });

  it("opens a pipeline job in the review screens over HTTP; concurrent first calls are retryable, a changed version is final", async () => {
    if (!pool || !context || !profile) throw new Error("The manual router test pool is not initialized.");
    const description = [
      "About the role: Example Bank is hiring a Collateral Data Lead in Singapore.",
      "Responsibilities: lead collateral and derivatives data programmes across front office and operations.",
      "Requirements: at least 8 years of experience in derivatives operations or investment technology.",
      "You must have a bachelor's degree in finance, economics or computer science.",
    ];
    const ingest = (lines: string[]) => ingestPipelineJob(pool!, context!, "pipeline-collateral-1",
      "https://careers.example.test/pipeline/collateral-data-lead", "Collateral Data Lead", lines);
    const savedEnv = Object.fromEntries(MODEL_KEY_ENV.map((key) => [key, process.env[key]]));
    for (const key of MODEL_KEY_ENV) delete process.env[key];
    try {
      const job = await ingest(description);
      const body = {
        schema_version: "manual_application_v1",
        canonical_job_id: job.canonicalJobId,
        job_version_id: job.jobVersionId,
        candidate_profile_id: profile.candidateProfileId,
      };
      const call = async () => {
        const response = await fetch(`${baseUrl}/compare-existing`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
        });
        return { status: response.status, retryAfter: response.headers.get("retry-after"), json: await response.json() as Record<string, any> };
      };

      // Two first clicks at once: one stages the draft; the other either gets the same draft or is told to retry.
      const racing = await Promise.all([call(), call()]);
      const staged = racing.filter((result) => result.status === 200);
      expect(staged.length, JSON.stringify(racing.map((result) => result.json))).toBeGreaterThan(0);
      for (const result of racing.filter((item) => item.status !== 200)) {
        expect(result).toMatchObject({ status: 409, json: { code: "CONCURRENT_UPDATE" } });
        expect(Number(result.retryAfter)).toBeGreaterThan(0);
      }
      const retried = await post("/compare-existing", body);
      expect(retried.draft_id).toBe(staged[0].json.draft_id);
      expect(retried.selected_job).toMatchObject({
        canonicalJobId: job.canonicalJobId, jobVersionId: job.jobVersionId, sourceObservationId: job.observationId,
        title: "Collateral Data Lead", company: "Example Bank",
        source: { source_kind: "PIPELINE", source_content_status: "PIPELINE_OBSERVED", source_name: "GREENHOUSE" },
      });
      const drafts = await pool.query(`SELECT id FROM manual_application_drafts WHERE workspace_id = $1 AND job_version_id = $2`,
        [context.workspaceId, job.jobVersionId]);
      expect(drafts.rowCount).toBe(1);

      const approved = await post(`/${retried.draft_id}/approve`, { approved: true, comparison_fingerprint: retried.comparison_fingerprint });
      const generated = await post(`/${retried.draft_id}/documents`, { approval_id: approved.approval_id });
      expect(generated.ok).toBe(true);

      expect(await post("/compare-existing", { ...body, job_version_id: "not-a-uuid" }, 400)).toMatchObject({ code: "INVALID_REQUEST" });
      await ingest([...description, "Experience with regulatory reporting is a plus."]);
      expect(await post("/compare-existing", body, 409)).toMatchObject({ code: "JOB_VERSION_CHANGED" });
    } finally {
      for (const key of MODEL_KEY_ENV) {
        if (savedEnv[key] === undefined) delete process.env[key];
        else process.env[key] = savedEnv[key];
      }
    }
  });

  it("links documents to the tracker only on request, pinned by run and hash, append-only, never as a submission", async () => {
    if (!pool || !context) throw new Error("The manual router test pool is not initialized.");
    const db = pool;
    const ctx = context;
    await withModelEnv({ REQUIREMENTS_ENABLE_QUOTED: "false" }, async () => {
      const { compared, approved, generated } = await compareApproveGenerate(
        "https://careers.example.test/derivatives-lead-tracker", "Derivatives Operating Model Lead Tracker");
      const job = compared.selected_job;
      const applications = async () => (await db.query<{ id: string; status: string; submitted_at: string | null }>(
        `SELECT id, status, submitted_at FROM application_records WHERE workspace_id=$1 AND canonical_job_id=$2 AND job_version_id=$3`,
        [ctx.workspaceId, job.canonicalJobId, job.jobVersionId])).rows;
      // Generating documents links nothing by itself.
      expect(generated.ok).toBe(true);
      expect(await applications()).toEqual([]);

      const use = (approvalId: string, expected = 200) =>
        post(`/${compared.draft_id}/use-for-application`, { schema_version: "manual_application_v1", approval_id: approvalId }, expected);
      const first = await use(approved.approval_id);
      // The hashes of the stored file bytes for this approval.
      const stored = await db.query<{ key: string; sha256: string }>(
        `SELECT document_type || ':' || format AS key, encode(sha256(content), 'hex') AS sha256
         FROM manual_application_document_artifacts WHERE workspace_id=$1 AND approval_id=$2`,
        [ctx.workspaceId, approved.approval_id]);
      const artifactHashes = Object.fromEntries(stored.rows.map((row) => [row.key, row.sha256]));
      expect(Object.keys(artifactHashes).sort()).toEqual(["COVER_LETTER:DOCX", "COVER_LETTER:PDF", "CV:DOCX", "CV:PDF"]);
      expect(first).toMatchObject({
        application_created: true, already_selected: false, application_status: "INTENT",
        selection: {
          approval_id: approved.approval_id,
          // A pasted posting is never a pipeline Apply Now decision, so the link is flagged as the user's own choice.
          pipeline_readiness: "USER_SELECTED",
          cv_docx_sha256: artifactHashes["CV:DOCX"], cv_pdf_sha256: artifactHashes["CV:PDF"],
          cover_letter_docx_sha256: artifactHashes["COVER_LETTER:DOCX"], cover_letter_pdf_sha256: artifactHashes["COVER_LETTER:PDF"],
        },
      });
      const [application] = await applications();
      expect(application).toMatchObject({ id: first.selection.application_record_id, status: "INTENT", submitted_at: null });

      // Choosing the same pair again records nothing new.
      expect(await use(approved.approval_id)).toMatchObject({ already_selected: true, application_created: false,
        selection: { selection_id: first.selection.selection_id } });

      // A corrected review is a new approval and a new version of the documents; linking it adds a row.
      const rows = compared.comparison.rows as Array<{ requirement_key: string }>;
      const corrected = await post(`/${compared.draft_id}/approve`, {
        approved: true, comparison_fingerprint: compared.comparison_fingerprint,
        corrections: [{ requirement_key: rows[rows.length - 1].requirement_key, status: "NOT_APPLICABLE", evidence_ids: [] }],
      });
      expect(corrected.approval_id).not.toBe(approved.approval_id);
      await post(`/${compared.draft_id}/documents`, { approval_id: corrected.approval_id });
      const second = await use(corrected.approval_id);
      expect(second).toMatchObject({ application_created: false, already_selected: false, selection: { approval_id: corrected.approval_id } });
      const history = await db.query<{ approval_id: string }>(
        `SELECT approval_id FROM application_document_selections WHERE workspace_id=$1 AND application_record_id=$2 ORDER BY selected_at, id`,
        [ctx.workspaceId, application.id]);
      expect(history.rows.map((row) => row.approval_id)).toEqual([approved.approval_id, corrected.approval_id]);
      const current = await db.query(`SELECT selection_id FROM v_application_document_selection_current WHERE workspace_id=$1 AND application_record_id=$2`,
        [ctx.workspaceId, application.id]);
      expect(current.rows).toEqual([{ selection_id: second.selection.selection_id }]);

      // The first choice still opens exactly the files chosen then.
      const download = await fetch(`${baseUrl}/selections/${first.selection.selection_id}/documents/cv/docx`);
      expect(download.status).toBe(200);
      const file = await download.json() as { sha256: string; content_base64: string };
      expect(file.sha256).toBe(artifactHashes["CV:DOCX"]);
      expect(crypto.createHash("sha256").update(Buffer.from(file.content_base64, "base64")).digest("hex")).toBe(artifactHashes["CV:DOCX"]);

      // History: created once, linked twice, never submitted; the status is untouched.
      const events = await db.query<{ event_type: string; to_status: string | null }>(
        `SELECT event_type, to_status FROM application_events WHERE workspace_id=$1 AND application_record_id=$2 ORDER BY created_at, id`,
        [ctx.workspaceId, application.id]);
      expect(events.rows.map((row) => row.event_type).sort()).toEqual(["CREATED", "DOCUMENT_LINKED", "DOCUMENT_LINKED"]);
      expect((await applications())[0]).toMatchObject({ status: "INTENT", submitted_at: null });

      // Rows are append-only, and a row must pin the chosen approval's exact stored files.
      await expect(db.query(`UPDATE application_document_selections SET pipeline_readiness='APPLY_NOW_READY' WHERE id=$1`,
        [first.selection.selection_id])).rejects.toThrow(/append-only/);
      await expect(db.query(`DELETE FROM application_document_selections WHERE id=$1`, [first.selection.selection_id]))
        .rejects.toThrow(/append-only/);
      await expect(db.query(
        `INSERT INTO application_document_selections (workspace_id, user_id, application_record_id, canonical_job_id, job_version_id,
           approval_id, cv_document_run_id, cover_letter_document_run_id, cv_docx_sha256, cv_pdf_sha256,
           cover_letter_docx_sha256, cover_letter_pdf_sha256, pipeline_readiness)
         SELECT workspace_id, user_id, application_record_id, canonical_job_id, job_version_id, approval_id, cv_document_run_id,
                cover_letter_document_run_id, $2, cv_pdf_sha256, cover_letter_docx_sha256, cover_letter_pdf_sha256, pipeline_readiness
         FROM application_document_selections WHERE id=$1`,
        [first.selection.selection_id, "0".repeat(64)])).rejects.toThrow(/hashes do not match/);

      // Refusals: an unknown approval, and documents not generated yet.
      expect(await use(crypto.randomUUID(), 404)).toMatchObject({ code: "NOT_FOUND" });
      const ungenerated = await post(`/${compared.draft_id}/approve`, {
        approved: true, comparison_fingerprint: compared.comparison_fingerprint,
        corrections: [{ requirement_key: rows[0].requirement_key, status: "NOT_APPLICABLE", evidence_ids: [] }],
      });
      expect(await use(ungenerated.approval_id, 409)).toMatchObject({ code: "APPROVAL_STALE" });
    });
  });

  it("refuses an existing job whose stored description is too thin, leaving the job untouched", async () => {
    if (!pool || !context || !profile) throw new Error("The manual router test pool is not initialized.");
    const run = await pool.query<{ id: string }>(
      `INSERT INTO source_runs (workspace_id, status, total_fetched, total_new) VALUES ($1, 'COMPLETED', 1, 1) RETURNING id`, [context.workspaceId]);
    const payload = JSON.stringify({ source: "PIPELINE_FIXTURE", thin: true });
    const observation = await pool.query<{ id: string }>(
      `INSERT INTO raw_job_observations (
         workspace_id, source_run_id, source_name, source_external_id, source_url, retrieved_at,
         company_name, title, description_raw, location_raw, workplace_type_raw, employment_type_raw,
         compensation_raw, canonical_apply_url, source_lane, search_plan_version, raw_payload, raw_payload_hash
       ) VALUES ($1,$2,'GREENHOUSE','pipeline-thin-1',$3,NOW(),'Example Bank','Data Analyst',$4,'Singapore',
         'UNKNOWN','UNKNOWN','UNKNOWN',$3,'UNKNOWN','pipeline_fixture_v1',$5::jsonb,$6) RETURNING id`,
      [context.workspaceId, run.rows[0].id, "https://careers.example.test/pipeline/thin", "Example Bank is hiring a Data Analyst in Singapore.",
        payload, crypto.createHash("sha256").update(payload).digest("hex")]);
    const normalized = await runNormalization(pool, { context, observationIds: [observation.rows[0].id], limit: 1 });
    const detail = normalized.details.find((item) => item.observationId === observation.rows[0].id);
    if (!detail?.versionId || !detail.canonicalJobId) throw new Error(`Fixture normalisation failed: ${detail?.error ?? "no detail"}`);

    const error = await prepareComparisonForExistingJobVersion(pool, context, {
      canonicalJobId: detail.canonicalJobId, jobVersionId: detail.versionId, candidateProfileId: profile.candidateProfileId,
    }).then(() => null, (failure: unknown) => failure as ManualFlowError);
    expect(error).toMatchObject({ status: 422, code: "DESCRIPTION_INSUFFICIENT" });
    expect(error?.message).toContain("remains in the pipeline unchanged");
    const drafts = await pool.query(`SELECT id FROM manual_application_drafts WHERE workspace_id = $1 AND job_version_id = $2`, [context.workspaceId, detail.versionId]);
    expect(drafts.rowCount).toBe(0);
  });
  it("runs generation as one durable job per approval: progress steps, a 429 recorded as RATE_LIMITED, no duplicates, interrupted jobs fail and can be retried", async () => {
    if (!pool) throw new Error("The manual router test pool is not initialized.");
    await withModelEnv({ OPENAI_API_KEY: "configured-for-mode-check", REQUIREMENTS_ENABLE_QUOTED: "false" }, async () => {
      summaryCalls.length = 0;
      writerCalls.length = 0;
      let releaseSummary: () => void = () => undefined;
      const summaryGate = new Promise<void>((resolve) => { releaseSummary = resolve; });
      // The summary model is rate limited (after the test lets it run); the letter writer fails too.
      summaryImpl = async () => {
        await summaryGate;
        throw new ModelRateLimitedError("Gemini gemini-3.8-flash rate limited (429 RESOURCE_EXHAUSTED) after 1 attempt(s)",
          { provider: "gemini", model: "gemini-3.8-flash", retryAfterMs: 2000, attempts: 1 });
      };
      writerImpl = async () => { throw new ModelCallDeadlineError("call deadline passed", { model: "gemini-3.1-flash-lite", deadlineMs: 60000, rateLimited: false, retryAfterMs: null }); };
      try {
        const compared = await post("/compare", posting("https://careers.example.test/async-documents", FULL_DESCRIPTION, "Async Documents Lead"));
        const approved = await post(`/${compared.draft_id}/approve`, { approved: true, comparison_fingerprint: compared.comparison_fingerprint });
        const route = `/${compared.draft_id}/documents`;
        const start = async () => {
          const response = await fetch(`${baseUrl}${route}`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ approval_id: approved.approval_id }),
          });
          return { status: response.status, body: ManualDocumentJobResponseSchema.parse(await response.json()) };
        };
        // Two requests for the same approval share one job.
        const [first, second] = await Promise.all([start(), start()]);
        expect(first.status).toBe(202);
        expect(second.status).toBe(202);
        expect(second.body.job.job_id).toBe(first.body.job.job_id);
        const jobs = await pool!.query(`SELECT id FROM manual_document_generation_jobs WHERE approval_id = $1`, [approved.approval_id]);
        expect(jobs.rowCount).toBe(1);

        // While the summary is running the job reports it.
        const jobUrl = `${baseUrl}/${compared.draft_id}/document-jobs/${first.body.job.job_id}`;
        let job = first.body.job;
        for (let poll = 0; poll < 400 && job.steps[0].status !== "RUNNING"; poll++) {
          await new Promise((resolve) => setTimeout(resolve, 10));
          job = ManualDocumentJobResponseSchema.parse(await (await fetch(jobUrl)).json()).job;
        }
        expect(job.status).toBe("RUNNING");
        expect(job.steps.map((step) => [step.step, step.status])).toEqual([["SUMMARY", "RUNNING"], ["LETTER", "PENDING"], ["FILES", "PENDING"]]);
        releaseSummary();

        const generated = await generateDocuments(route, { approval_id: approved.approval_id });
        expect(summaryCalls).toHaveLength(1);
        expect(generated.summary).toMatchObject({ mode: "DETERMINISTIC" });
        const finished = ManualDocumentJobResponseSchema.parse(await (await fetch(jobUrl)).json()).job;
        expect(finished.status).toBe("SUCCEEDED");
        expect(finished.steps.map((step) => [step.step, step.status, step.failure_kind])).toEqual([
          ["SUMMARY", "FALLBACK", "RATE_LIMITED"], ["LETTER", "FALLBACK", "TIMEOUT"], ["FILES", "COMPLETED", null],
        ]);
        expect(finished.result?.artifacts).toHaveLength(4);
        // Nothing was recorded as submitted.
        const applications = await pool!.query(`SELECT 1 FROM application_records WHERE job_version_id = $1`, [compared.comparison.job_version_id]);
        expect(applications.rowCount).toBe(0);

        // A job left RUNNING by a restarted API is reported FAILED once past its deadline; generating again is allowed.
        const revision = await post(`/${compared.draft_id}/approve`, {
          approved: true, comparison_fingerprint: compared.comparison_fingerprint, new_revision: true,
        });
        const orphan = await pool!.query<{ id: string }>(
          `INSERT INTO manual_document_generation_jobs (workspace_id, user_id, draft_id, approval_id, comparison_fingerprint,
             status, steps, deadline_at, started_at)
           SELECT workspace_id, user_id, draft_id, id, comparison_fingerprint, 'RUNNING',
             '[{"step":"SUMMARY","status":"RUNNING","started_at":null,"finished_at":null,"elapsed_ms":null,"provider":null,"model":null,"failure_kind":null}]'::jsonb,
             NOW() - INTERVAL '1 minute', NOW() - INTERVAL '6 minutes'
           FROM manual_application_preparation_approvals WHERE id = $1 RETURNING id`, [revision.approval_id]);
        const interrupted = ManualDocumentJobResponseSchema.parse(
          await (await fetch(`${baseUrl}/${compared.draft_id}/document-jobs/${orphan.rows[0].id}`)).json()).job;
        expect(interrupted.status).toBe("FAILED");
        expect(interrupted.error).toMatchObject({ code: "GENERATION_INTERRUPTED", http_status: 503 });
        expect(interrupted.steps[0].status).toBe("FAILED");
        const retried = await generateDocuments(route, { approval_id: revision.approval_id });
        expect(retried.artifacts).toHaveLength(4);
        const revisionJobs = await pool!.query<{ status: string }>(
          `SELECT status FROM manual_document_generation_jobs WHERE approval_id = $1 ORDER BY created_at`, [revision.approval_id]);
        expect(revisionJobs.rows.map((row) => row.status)).toEqual(["FAILED", "SUCCEEDED"]);

        // An unknown job is a 404, not a guess.
        const missing = await fetch(`${baseUrl}/${compared.draft_id}/document-jobs/${crypto.randomUUID()}`);
        expect(missing.status).toBe(404);
      } finally {
        summaryImpl = undefined;
        writerImpl = undefined;
      }
    });
  });
});


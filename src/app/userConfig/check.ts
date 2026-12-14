/**
 * `npm run config:check -- <file>`: checks a user config file against the schema and the catalogues. It reads the
 * file and the engine's catalogues under config/ and opens no database connection. It prints field paths and fixed
 * messages, never the value of any field: not a bad value, not a key named like a secret, not a line of the file.
 *
 * Exit codes: 0 valid, 1 invalid, 2 the command could not run (usage, unreadable file, broken catalogue).
 */
import fs from "node:fs";
import path from "node:path";
import * as yaml from "js-yaml";
import type { ZodIssue } from "zod";

import { configPath } from "../../config/configPaths.js";
import { RoleKindCatalogueSchema } from "../../modules/decision/index.js";
import {
  IsoCountryCatalogueSchema,
  M49CatalogueSchema,
  RejectRuleCatalogueSchema,
  unknownMembers,
  workModeWarnings,
} from "../../modules/policy/index.js";
import { maskedKey, printPath } from "./keys.js";
import { OPAQUE_SECTION_SCHEMAS, buildUserConfigSchema, crossSectionProblems, crossSectionWarnings, findForbiddenKeyPaths, type UserConfigCatalogues } from "./schema.js";

export const MAX_CONFIG_BYTES = 1_000_000;

export interface CheckResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

function load(file: string): unknown {
  const text = fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  return file.endsWith(".json") ? JSON.parse(text) : yaml.load(text, { schema: yaml.JSON_SCHEMA });
}

function parseCatalogue<T>(schema: { safeParse(value: unknown): { success: boolean; data?: T } }, relative: string): T {
  const result = schema.safeParse(load(configPath(relative)));
  if (!result.success) throw new Error(`The catalogue ${relative} is invalid.`);
  return result.data as T;
}

/** Loads the engine's catalogues. Throws a message that names the file, never its content. */
export function loadCatalogues(): UserConfigCatalogues {
  const iso = parseCatalogue(IsoCountryCatalogueSchema, "reference/iso3166-1.json");
  const m49 = parseCatalogue(M49CatalogueSchema, "reference/m49-regions.json");
  if (unknownMembers(iso, m49).length > 0) throw new Error("The catalogues reference/iso3166-1.json and reference/m49-regions.json disagree.");
  const pluginDir = configPath("source-plugins");
  const sourcePluginKeys = fs.readdirSync(pluginDir).filter((name) => name.endsWith(".yml")).map((name) => {
    const manifest = load(path.join(pluginDir, name)) as { source_key?: unknown };
    if (typeof manifest?.source_key !== "string") throw new Error(`The source plugin ${name} has no source_key.`);
    return manifest.source_key;
  });
  const companies = load(configPath("companies.yml")) as { companies?: { id?: unknown }[] };
  const employerBoardIds = (companies.companies ?? []).map((company) => String(company.id));
  return {
    iso,
    m49,
    rejectRules: parseCatalogue(RejectRuleCatalogueSchema, "catalogues/reject_rules.yml"),
    roleKinds: parseCatalogue(RoleKindCatalogueSchema, "catalogues/role_types.yml"),
    sourcePluginKeys,
    employerBoardIds,
  };
}

/**
 * One line per issue. The wording is fixed or comes from this repository; it never repeats a value of the file. The
 * unknown keys of an issue are never named: each is written `<key #n>`, n being its position among the keys of its
 * object in the file (`objectKeys`).
 */
export function describeIssue(issue: ZodIssue, objectKeys: readonly string[] = []): string {
  switch (issue.code) {
    case "invalid_type":
      return /^Expected .*received/.test(issue.message) ? `expected ${issue.expected}, found ${issue.received}` : issue.message;
    case "invalid_enum_value":
      return `not an allowed value (allowed: ${issue.options.join(", ")})`;
    case "invalid_literal":
      return "not the required fixed value";
    case "unrecognized_keys":
      return `unknown key${issue.keys.length === 1 ? "" : "s"} (${issue.keys.length}): ${issue.keys.map((key) => maskedKey(key, objectKeys)).join(", ")}`;
    case "invalid_union":
    case "invalid_union_discriminator":
      return "does not match any allowed shape";
    default:
      return issue.message;
  }
}

function valueAt(document: unknown, path: readonly (string | number)[]): unknown {
  let current: unknown = document;
  for (const segment of path) {
    current = current !== null && typeof current === "object" ? (current as Record<string | number, unknown>)[segment] : undefined;
  }
  return current;
}

/** Checks parsed YAML or JSON. Pure given the catalogues. */
export function checkUserConfigDocument(document: unknown, catalogues: UserConfigCatalogues): CheckResult {
  const schema = buildUserConfigSchema(catalogues);
  const print = (path: readonly (string | number)[], maskLast = false) => printPath(path, document, schema, OPAQUE_SECTION_SCHEMAS, maskLast);
  const errors: string[] = findForbiddenKeyPaths(document).map(
    (path) => `${print(path, true)}: a key named like a secret or an address is not allowed in this file`,
  );
  const result = schema.safeParse(document);
  const warnings: string[] = [];
  if (!result.success) {
    errors.push(...result.error.issues.map((issue) => {
      const target = valueAt(document, issue.path);
      const keys = target !== null && typeof target === "object" && !Array.isArray(target) ? Object.keys(target) : [];
      return `${print(issue.path)}: ${describeIssue(issue, keys)}`;
    }));
  } else {
    errors.push(...crossSectionProblems(result.data).map((problem) => `${print(problem.path)}: ${problem.message}`));
    warnings.push(...workModeWarnings(result.data.work_mode), ...crossSectionWarnings(result.data));
  }
  return { ok: errors.length === 0, errors, warnings };
}

/** Checks the text of a file. A syntax error is reported by line and column only. */
export function checkUserConfigText(text: string, catalogues: UserConfigCatalogues): CheckResult {
  let document: unknown;
  try {
    // maxAliases: 0 is the parser's own switch for refusing every alias, so a cyclic or exploding alias never builds.
    document = yaml.load(text.replace(/^\uFEFF/, ""), { schema: yaml.JSON_SCHEMA, maxAliases: 0 });
  } catch (error) {
    const mark = (error as { mark?: { line?: number; column?: number } }).mark;
    const where = mark?.line === undefined ? "" : ` at line ${mark.line + 1}, column ${(mark.column ?? 0) + 1}`;
    const alias = /maxAliases/.test(String((error as { reason?: unknown }).reason ?? ""));
    const what = alias ? "YAML anchors and aliases are not allowed" : "the file is not valid YAML";
    return { ok: false, errors: [`(file): ${what}${where}`], warnings: [] };
  }
  return checkUserConfigDocument(document, catalogues);
}

export interface CheckIo {
  out(line: string): void;
  err(line: string): void;
}

/**
 * The command. Returns the exit code; the script sets it: 0 valid, 1 invalid, 2 the command could not run. Nothing
 * thrown inside leaves this function: an unexpected failure is exit 2 with a fixed message, never a stack trace and
 * never a pattern or a value of the file.
 */
export function runUserConfigCheck(argv: readonly string[], io: CheckIo): number {
  try {
    return runChecked(argv, io);
  } catch {
    io.err("The check stopped unexpectedly. Nothing from the file is shown.");
    return 2;
  }
}

function runChecked(argv: readonly string[], io: CheckIo): number {
  const files = argv.filter((arg) => !arg.startsWith("--"));
  if (files.length !== 1 || argv.some((arg) => arg.startsWith("--"))) {
    io.err("Usage: npm run config:check -- <user config file>");
    return 2;
  }
  const file = files[0]!;
  let text: string;
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_CONFIG_BYTES) {
      io.err(`Cannot check the file: it is not a regular file of at most ${MAX_CONFIG_BYTES} bytes.`);
      return 2;
    }
    text = fs.readFileSync(file, "utf8");
  } catch {
    io.err("Cannot read the file.");
    return 2;
  }
  let catalogues: UserConfigCatalogues;
  try {
    catalogues = loadCatalogues();
  } catch (error) {
    io.err(error instanceof Error ? error.message : "The catalogues could not be loaded.");
    return 2;
  }
  const result = checkUserConfigText(text, catalogues);
  for (const warning of result.warnings) io.out(`warning: ${warning}`);
  if (result.ok) {
    io.out("The user config is valid.");
    return 0;
  }
  for (const error of result.errors) io.err(`error: ${error}`);
  io.err(`The user config is invalid: ${result.errors.length} problem${result.errors.length === 1 ? "" : "s"}.`);
  return 1;
}

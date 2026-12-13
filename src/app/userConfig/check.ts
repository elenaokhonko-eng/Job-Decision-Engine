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
import { buildUserConfigSchema, findForbiddenKeys, printableKey, type UserConfigCatalogues } from "./schema.js";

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

/** A path with each key name masked unless it is plain; a masked key carries its position among its siblings. */
function render(path: readonly (string | number)[], document: unknown): string {
  if (path.length === 0) return "(file)";
  let current: unknown = document;
  const parts: string[] = [];
  for (const segment of path) {
    if (typeof segment === "number") {
      parts.push(String(segment));
    } else {
      const siblings = current !== null && typeof current === "object" ? Object.keys(current) : [];
      parts.push(printableKey(segment, siblings.indexOf(segment) + 1 || undefined));
    }
    current = current !== null && typeof current === "object" ? (current as Record<string | number, unknown>)[segment] : undefined;
  }
  return parts.join(".");
}

/**
 * One line per issue. The wording is fixed or comes from this repository; it never repeats a value of the file. A key
 * name of the file is printed only when it is a plain identifier of at most 64 characters that is not named like a
 * secret; any other key is written `<key>` (with its position among the unknown keys of the issue).
 */
export function describeIssue(issue: ZodIssue): string {
  switch (issue.code) {
    case "invalid_type":
      return /^Expected .*received/.test(issue.message) ? `expected ${issue.expected}, found ${issue.received}` : issue.message;
    case "invalid_enum_value":
      return `not an allowed value (allowed: ${issue.options.join(", ")})`;
    case "invalid_literal":
      return "not the required fixed value";
    case "unrecognized_keys":
      return `unknown key${issue.keys.length === 1 ? "" : "s"} (${issue.keys.length}): ${issue.keys.map((key, index) => printableKey(key, index + 1)).join(", ")}`;
    case "invalid_union":
    case "invalid_union_discriminator":
      return "does not match any allowed shape";
    default:
      return issue.message;
  }
}

/** Checks parsed YAML or JSON. Pure given the catalogues. */
export function checkUserConfigDocument(document: unknown, catalogues: UserConfigCatalogues): CheckResult {
  const errors: string[] = findForbiddenKeys(document).map((where) => `${where}: a key named like a secret or an address is not allowed in this file`);
  const result = buildUserConfigSchema(catalogues).safeParse(document);
  const warnings: string[] = [];
  if (!result.success) {
    errors.push(...result.error.issues.map((issue) => `${render(issue.path, document)}: ${describeIssue(issue)}`));
  } else {
    warnings.push(...workModeWarnings(result.data.work_mode));
  }
  return { ok: errors.length === 0, errors, warnings };
}

/** Checks the text of a file. A syntax error is reported by line and column only. */
export function checkUserConfigText(text: string, catalogues: UserConfigCatalogues): CheckResult {
  let document: unknown;
  try {
    document = yaml.load(text.replace(/^\uFEFF/, ""), { schema: yaml.JSON_SCHEMA });
  } catch (error) {
    const mark = (error as { mark?: { line?: number; column?: number } }).mark;
    const where = mark?.line === undefined ? "" : ` at line ${mark.line + 1}, column ${(mark.column ?? 0) + 1}`;
    return { ok: false, errors: [`(file): the file is not valid YAML${where}`], warnings: [] };
  }
  return checkUserConfigDocument(document, catalogues);
}

export interface CheckIo {
  out(line: string): void;
  err(line: string): void;
}

/** The command. Returns the exit code; the script sets it. */
export function runUserConfigCheck(argv: readonly string[], io: CheckIo): number {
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

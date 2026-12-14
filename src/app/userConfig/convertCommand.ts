/**
 * `npm run config:convert`: the one-off converter command (ADR 0002, plan row 2). It reads the legacy private sources
 * and writes ONE user config file. It opens no database connection and loads no environment file.
 *
 *   npm run config:convert -- --work-preferences <file> --ranking-design <file> --out <file>
 *       [--lane-preferences <file>] [--title-rules <file>] [--config-name <label>] [--overwrite]
 *
 * It refuses to write anywhere that is not inside a folder named `private` (the real path is resolved and checked, so a
 * link cannot lead out of it). It prints field paths, fixed texts and counts, never a value of any source.
 *
 * Exit codes: 0 converted and the file passes the same check as `npm run config:check`; 1 the file was written and the
 * check reports problems (the list says which; edit the file and run `config:check`); 2 nothing was written (usage, an
 * unreadable or invalid source, or a refused output path).
 */
import fs from "node:fs";
import path from "node:path";
import * as yaml from "js-yaml";

import { loadCatalogues } from "./check.js";
import { convertLegacySources, formatReport, type ConvertOptions, type LegacySources } from "./convert.js";
import type { CheckIo } from "./check.js";
import type { UserConfigCatalogues } from "./schema.js";

export const MAX_SOURCE_BYTES = 2_000_000;
export const OUTPUT_FOLDER_NAME = "private";

const FLAGS_WITH_VALUE = ["--work-preferences", "--ranking-design", "--lane-preferences", "--title-rules", "--config-name", "--out"] as const;
const FLAGS_ALONE = ["--overwrite"] as const;

export interface ConvertArgs {
  workPreferences: string;
  rankingDesign: string;
  lanePreferences?: string;
  titleRules?: string;
  configName?: string;
  out: string;
  overwrite: boolean;
}

export function parseConvertArgs(argv: readonly string[]): ConvertArgs | string {
  const values = new Map<string, string>();
  let overwrite = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if ((FLAGS_ALONE as readonly string[]).includes(arg)) {
      overwrite = true;
    } else if ((FLAGS_WITH_VALUE as readonly string[]).includes(arg)) {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith("--") || values.has(arg)) return `The flag ${arg} needs one value and may be given once.`;
      values.set(arg, value);
      index += 1;
    } else {
      return "Unknown argument.";
    }
  }
  const workPreferences = values.get("--work-preferences");
  const rankingDesign = values.get("--ranking-design");
  const out = values.get("--out");
  if (workPreferences === undefined || rankingDesign === undefined || out === undefined) {
    return "Usage: npm run config:convert -- --work-preferences <file> --ranking-design <file> --out <file> [--lane-preferences <file>] [--title-rules <file>] [--config-name <label>] [--overwrite]";
  }
  const result: ConvertArgs = { workPreferences, rankingDesign, out, overwrite };
  const lanePreferences = values.get("--lane-preferences");
  const titleRules = values.get("--title-rules");
  const configName = values.get("--config-name");
  if (lanePreferences !== undefined) result.lanePreferences = lanePreferences;
  if (titleRules !== undefined) result.titleRules = titleRules;
  if (configName !== undefined) result.configName = configName;
  return result;
}

/**
 * The real path the output would have, or a refusal. The folder it goes into must exist and, once links are resolved,
 * must be a folder named `private` or lie inside one. An existing output that is a link is refused. A path that equals
 * a source is refused.
 */
export function checkOutputPath(out: string, sources: readonly string[], overwrite: boolean): { ok: true; file: string } | { ok: false; why: string } {
  const absolute = path.resolve(out);
  const base = path.basename(absolute);
  if (!/\.ya?ml$/i.test(base)) return { ok: false, why: "The output file name must end in .yml or .yaml." };
  let directory: string;
  try {
    directory = fs.realpathSync(path.dirname(absolute));
  } catch {
    return { ok: false, why: "The output folder does not exist. It is not created for you." };
  }
  const inside = directory.split(path.sep).some((segment) => (process.platform === "win32" ? segment.toLowerCase() : segment) === OUTPUT_FOLDER_NAME);
  if (!inside) return { ok: false, why: `The output must be inside a folder named ${OUTPUT_FOLDER_NAME}. Nothing was written.` };
  const file = path.join(directory, base);
  try {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) return { ok: false, why: "The output file is a link. Nothing was written." };
    if (!stat.isFile()) return { ok: false, why: "The output path is not a regular file." };
    if (!overwrite) return { ok: false, why: "The output file exists. Pass --overwrite to replace it." };
  } catch {
    // It does not exist yet: fine.
  }
  const same = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
  for (const source of sources) {
    try {
      if (same(fs.realpathSync(source), file)) return { ok: false, why: "The output path is one of the source files." };
    } catch {
      // An unreadable source is reported when it is read.
    }
  }
  return { ok: true, file };
}

/** Reads one JSON or YAML file. The failure message is fixed: a parser's own message can quote the file. */
function readSource(file: string): { ok: true; value: unknown } | { ok: false } {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_SOURCE_BYTES) return { ok: false };
    const text = fs.readFileSync(file, "utf8").replace(/^﻿/, "");
    const value = /\.ya?ml$/i.test(file) ? yaml.load(text, { schema: yaml.JSON_SCHEMA, maxAliases: 0 }) : JSON.parse(text);
    return { ok: true, value };
  } catch {
    return { ok: false };
  }
}

export interface ConvertDeps {
  catalogues?: () => UserConfigCatalogues;
}

export function runConvert(argv: readonly string[], io: CheckIo, deps: ConvertDeps = {}): number {
  try {
    return runConvertChecked(argv, io, deps);
  } catch {
    io.err("The conversion stopped unexpectedly. Nothing from the files is shown.");
    return 2;
  }
}

function runConvertChecked(argv: readonly string[], io: CheckIo, deps: ConvertDeps): number {
  const args = parseConvertArgs(argv);
  if (typeof args === "string") {
    io.err(args);
    return 2;
  }
  const inputs = [args.workPreferences, args.rankingDesign, ...(args.lanePreferences ? [args.lanePreferences] : []), ...(args.titleRules ? [args.titleRules] : [])];
  const output = checkOutputPath(args.out, inputs, args.overwrite);
  if (!output.ok) {
    io.err(output.why);
    return 2;
  }

  const sources: LegacySources = {};
  const read = (label: string, file: string): unknown => {
    const result = readSource(file);
    if (!result.ok) throw new SourceUnreadable(label);
    return result.value;
  };
  try {
    sources.workPreferences = read("work-preferences", args.workPreferences);
    sources.rankingDesign = read("ranking-design", args.rankingDesign);
    if (args.lanePreferences) sources.lanePreferences = read("lane-preferences", args.lanePreferences);
    if (args.titleRules) sources.titleRules = read("title-rules", args.titleRules);
  } catch (error) {
    if (!(error instanceof SourceUnreadable)) throw error;
    io.err(`Cannot read the ${error.label} file: it is not a readable JSON or YAML file of at most ${MAX_SOURCE_BYTES} bytes. Nothing was written.`);
    return 2;
  }

  let catalogues: UserConfigCatalogues;
  try {
    catalogues = (deps.catalogues ?? loadCatalogues)();
  } catch (error) {
    io.err(error instanceof Error ? error.message : "The catalogues could not be loaded.");
    return 2;
  }

  const options: ConvertOptions = args.configName === undefined ? {} : { configName: args.configName };
  const result = convertLegacySources(sources, catalogues, options);
  if (!result.sourcesOk) {
    for (const problem of result.report.sourceProblems) io.err(`source problem: ${problem}`);
    io.err("A source is not valid. Nothing was written.");
    return 2;
  }

  const text = yaml.dump(result.document, { noRefs: true, lineWidth: -1, sortKeys: false });
  fs.writeFileSync(output.file, text, { encoding: "utf8", flag: args.overwrite ? "w" : "wx", mode: 0o600 });
  for (const line of formatReport(result.report)) io.out(line);
  io.out(`written: ${path.basename(output.file)} (${result.report.moved.length} moved, ${result.report.folded.length} rewritten, ${result.report.dropped.length} dropped)`);
  if (result.report.check.ok) {
    io.out("The converted user config passes the check.");
    return 0;
  }
  io.err(`The converted user config has ${result.report.check.errors.length} problem${result.report.check.errors.length === 1 ? "" : "s"} (listed above). Edit the file, then run: npm run config:check -- <file>`);
  return 1;
}

class SourceUnreadable extends Error {
  constructor(readonly label: string) {
    super("unreadable source");
  }
}

/**
 * One-off converter: reads the legacy private sources (work preferences, ranking design, lane preferences) and writes
 * one user config file, only inside a folder named `private`. Opens no database connection and loads no environment
 * file. Prints field paths and counts, never values.
 *   npm run config:convert -- --work-preferences <file> --ranking-design <file> --out <file> [--lane-preferences <file>] [--title-rules <file>] [--config-name <label>] [--overwrite]
 * Exit codes: 0 converted and valid, 1 written with problems, 2 nothing written. Rules: src/app/userConfig/convertCommand.ts.
 */
import { runConvert } from "../src/app/userConfig/convertCommand.js";

try {
  process.exitCode = runConvert(process.argv.slice(2), {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
} catch {
  console.error("The conversion stopped unexpectedly. Nothing from the files is shown.");
  process.exitCode = 2;
}

/**
 * Checks a user config file against the schema and the engine's catalogues. Reads the file and config/; opens no
 * database connection and loads no environment file. Prints field paths, never values.
 *   npm run config:check -- <file>
 * Exit codes: 0 valid, 1 invalid, 2 the command could not run. Rules: src/app/userConfig/.
 */
import { runUserConfigCheck } from "../src/app/userConfig/check.js";

try {
  process.exitCode = runUserConfigCheck(process.argv.slice(2), {
    out: (line) => console.log(line),
    err: (line) => console.error(line),
  });
} catch {
  console.error("The check stopped unexpectedly. Nothing from the file is shown.");
  process.exitCode = 2;
}

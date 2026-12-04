/**
 * Retired: this script drove a browser to LinkedIn with the owner's session to read and unsave saved jobs. No automated request goes to LinkedIn (owner
 * decision), so it refuses to run. It loads no settings and opens no database or browser.
 * Saved jobs come from the owner's own browser export (scripts/linkedin/export_saved_jobs.console.js) through
 * `npm run import:linkedin-saved`.
 */
console.error(
  "Refused: no automated request goes to LinkedIn. Use your own browser export (scripts/linkedin/export_saved_jobs.console.js) and npm run import:linkedin-saved.",
);
process.exit(1);
export {};

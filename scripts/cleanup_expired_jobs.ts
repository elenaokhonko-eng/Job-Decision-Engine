/**
 * Retired: this script drove a browser to LinkedIn to check whether postings had expired. No automated request goes to LinkedIn (owner
 * decision), so it refuses to run. It loads no settings and opens no database or browser.
 * Availability is checked by the pipeline's re-check, which never requests LinkedIn.
 */
console.error(
  "Refused: no automated request goes to LinkedIn. Posting availability is checked by the pipeline.",
);
process.exit(1);
export {};

# Gmail API setup

The discovery workflow reads job-alert messages through the Gmail REST API over HTTPS. It does not open an IMAP socket or use a Gmail app password.

## Google Cloud setup

1. Create or select a Google Cloud project.
2. Enable the Gmail API for that project.
3. Configure the OAuth consent screen for the account that owns the job-alert mailbox.
4. Create an OAuth 2.0 client and complete one interactive authorization to obtain a refresh token.

Use the least-privileged scope that matches the workflow:

- `https://www.googleapis.com/auth/gmail.readonly` when `GMAIL_READ_ONLY=true`.
- `https://www.googleapis.com/auth/gmail.modify` when the workflow must apply `GMAIL_PROCESSED_FOLDER` after database staging.

The API endpoint is `https://gmail.googleapis.com/gmail/v1/users/me`; GitHub Actions reaches it over standard HTTPS port `443`.

## GitHub configuration

Add these repository secrets:

- `GMAIL_OAUTH_CLIENT_ID`
- `GMAIL_OAUTH_CLIENT_SECRET`
- `GMAIL_OAUTH_REFRESH_TOKEN`

Gmail switch (repository variable, off by default):

- `GMAIL_INGEST_ENABLED` — set to `true` to let `ingest.yml` run Gmail ingestion and email parsing, and to let `ingest.yml` and `process_backlog.yml` run the "Reconcile terminal Gmail job alerts" step. GitHub compares the value without regard to case, so `true` in any case (for example `TRUE`) turns it on. Anything else, empty or unset keeps the Gmail job and both reconcile steps skipped; the public source job and the pipeline job still run, and a skipped Gmail job does not fail the run.

Optional repository variables:

- `GMAIL_FOLDER` — source label, default `Jobs-Alerts`.
- `GMAIL_PROCESSED_FOLDER` — destination label, default `Jobs-Alerts-Processed`.
- `GMAIL_READ_ONLY` — set to `true` to stop ingestion moving staged alerts to the in-processing label. It does not control the cleanup.
- `GMAIL_CLEANUP_ENABLED` — the cleanup switch, off unless exactly `true`. While off, the "Reconcile terminal Gmail job alerts" step only counts what it would do: no email is trashed, relabeled or marked read, and no database row changes. `scripts/delete_processed_emails.ts` (manual, permanent delete) also refuses to run. Ingestion's own relabeling is not affected. After switching it on, the next runs work through the whole accumulated backlog of finished alerts.
- `GMAIL_MAX_MESSAGES_PER_RUN` — maximum messages ingested per workflow run, default `250`.
- `GMAIL_PACING_DELAY_MS` — delay between message fetches/updates in milliseconds to respect burst limits, default `25`.
- `GMAIL_INGEST_MAX_ATTEMPTS` — outer retry attempts for ingestion, default `3`.

## Quota & rate-limiting architecture

Google enforces a quota of 6,000 cost units per minute per user. `messages.list`, `messages.get(format=raw)`, and `messages.modify` cost 5 units each:

1. **403 Rate Limit Backoff**: Google returns HTTP 403 with `rateLimitExceeded` / `RATE_LIMIT_EXCEEDED` on quota exhaustion. The client detects this and backs off for at least 60 seconds to allow the rolling 1-minute quota bucket to replenish.
2. **Pacing**: A 25ms delay between message requests ensures burst throughput stays below Google's 250 units/second burst ceiling.
3. **Batching**: Capping messages at `GMAIL_MAX_MESSAGES_PER_RUN=250` ensures that backlogged mailboxes are drained gracefully across scheduled runs rather than exceeding quota in a single execution.

## Processing guarantee

The collector first reads the source label and stages each raw message in `raw_email_alerts`. Only after the PostgreSQL transaction commits does it apply the processed label. If labeling fails, the message remains available for retry and the durable database record is not lost.

/**
 * Connection settings that can send a tool to a different database than the URL appears to name. node-postgres copies every
 * query key into its configuration (host, hostaddr, port, user, password, options), takes an empty URL host and any part
 * the URL omits from PGHOST, PGHOSTADDR, PGPORT, PGDATABASE and PGUSER, and libpq clients (Streamlit psycopg2) also read
 * service, passfile, sslpassfile, PGSERVICE, PGSERVICEFILE and PGPASSFILE. A tool that has checked one database must refuse
 * all of these before it opens a connection. Pure: reads nothing but its arguments. A refusal names the parameter or
 * variable, never its value.
 */

/** Query keys of a connection URL that redirect the connection or load a password file. Matched case-insensitively. */
export const REDIRECTING_QUERY_KEYS = /^(host|hostaddr|port|user|password|options|service|passfile|sslpassfile)$/i;

/** Environment variables the driver reads that select a service, a password file, or any part of the address the URL omits. */
export const REDIRECTING_ENVIRONMENT_VARIABLES = [
  "PGSERVICE", "PGSERVICEFILE", "PGPASSFILE", "PGHOST", "PGHOSTADDR", "PGPORT", "PGDATABASE", "PGUSER",
] as const;

/** The first redirecting query key of an already parsed URL (percent-decoded, lower case), or null. */
export function redirectingQueryKey(url: URL): string | null {
  for (const key of url.searchParams.keys()) if (REDIRECTING_QUERY_KEYS.test(key)) return key.toLowerCase();
  return null;
}

/**
 * The refusal text for a URL and an environment, or null when neither redirects. A string that is not a URL has no query to
 * read here; the caller's own parse reports it. An environment variable counts when it is set to anything non-empty.
 */
export function connectionRedirectRefusal(
  databaseUrl: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  label = "the database URL",
): string | null {
  const variable = REDIRECTING_ENVIRONMENT_VARIABLES.find((name) => (env[name] ?? "").trim() !== "");
  if (variable) return `Refusing to connect: the environment sets ${variable}, which can redirect the connection to another database.`;
  let parsed: URL;
  try {
    parsed = new URL(String(databaseUrl ?? "").trim());
  } catch {
    return null;
  }
  // An empty host makes the driver take PGHOST (or a socket) instead of the host the URL appears to name.
  if (parsed.hostname === "") return `Refusing to connect: ${label} has no host, so the driver would take it from the environment.`;
  const key = redirectingQueryKey(parsed);
  return key ? `Refusing to connect: ${label} must not set "${key}" in its query.` : null;
}

/** Throws the error `refuse` builds from the refusal text, before anything connects. */
export function assertNoConnectionRedirect(
  databaseUrl: string | undefined,
  env: Readonly<Record<string, string | undefined>>,
  refuse: (message: string) => Error,
  label?: string,
): void {
  const message = connectionRedirectRefusal(databaseUrl, env, label);
  if (message) throw refuse(message);
}

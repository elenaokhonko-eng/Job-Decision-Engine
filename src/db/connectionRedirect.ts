/**
 * Connection settings that can send a tool to a different database than the URL appears to name. node-postgres copies every
 * query key into its configuration (host, hostaddr, port, user, password, options), takes an empty URL host and any part
 * the URL omits from PGHOST, PGHOSTADDR, PGPORT, PGDATABASE and PGUSER, and libpq clients (Streamlit psycopg2) also read
 * service, passfile, sslpassfile, PGSERVICE, PGSERVICEFILE and PGPASSFILE. A tool that has checked one database must refuse
 * all of these before it opens a connection. Pure: reads nothing but its arguments. A refusal names the parameter or
 * variable, never its value.
 *
 * `options` sets session settings. A remote host never takes it, on any target. A strictly local host takes only a search
 * path and one simulated Neon branch id, once (how the integration tests isolate a schema and simulate a branch).
 */

/** Query keys of a connection URL that redirect the connection or load a password file. Matched case-insensitively. */
export const REDIRECTING_QUERY_KEYS = /^(host|hostaddr|port|user|password|service|passfile|sslpassfile)$/i;

/** Environment variables the driver reads that select a service, a password file, or any part of the address the URL omits. */
export const REDIRECTING_ENVIRONMENT_VARIABLES = [
  "PGSERVICE", "PGSERVICEFILE", "PGPASSFILE", "PGHOST", "PGHOSTADDR", "PGPORT", "PGDATABASE", "PGUSER",
] as const;

/** Loopback host names only (the URL parser has already lower-cased the host and kept the brackets of an IPv6 address). */
export function isStrictlyLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]" || host === "::1";
}

const OPTIONS_KEY = /^options$/i;
const IDENT = "[A-Za-z_][A-Za-z0-9_]*";
const LOCAL_OPTIONS_VALUE = new RegExp(
  "^-c +search_path=" + IDENT + "(?:," + IDENT + ")*(?: +-c +neon\\.branch_id=br-[A-Za-z0-9-]+)?$",
);

/** True when the decoded value is exactly the narrow session-setting form allowed on a local host. */
export function isAllowedLocalOptionsValue(value: string): boolean {
  return LOCAL_OPTIONS_VALUE.test(value);
}

/** The first redirecting query key of an already parsed URL (percent-decoded, lower case), or null. Includes `options`. */
export function redirectingQueryKey(url: URL): string | null {
  for (const key of url.searchParams.keys()) {
    if (REDIRECTING_QUERY_KEYS.test(key) || OPTIONS_KEY.test(key)) return key.toLowerCase();
  }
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
  for (const key of parsed.searchParams.keys()) {
    if (REDIRECTING_QUERY_KEYS.test(key)) return `Refusing to connect: ${label} must not set "${key.toLowerCase()}" in its query.`;
  }
  const options = [...parsed.searchParams.entries()].filter(([key]) => OPTIONS_KEY.test(key));
  if (options.length > 0) {
    if (!isStrictlyLocalHostname(parsed.hostname)) return `Refusing to connect: ${label} must not set "options" in its query.`;
    if (options.length > 1 || !isAllowedLocalOptionsValue(options[0]![1])) {
      return `Refusing to connect: "options" in ${label} is not an allowed form (only one search path and one branch id).`;
    }
  }
  return null;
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

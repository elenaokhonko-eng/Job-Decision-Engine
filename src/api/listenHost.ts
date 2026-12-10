/**
 * Host the development server (server.ts) listens on.
 *
 * Outside production no API token is required, so the default is loopback only.
 * Production keeps its all-interfaces default. API_HOST, then HOST, override either.
 */
export function resolveListenHost(env: Record<string, string | undefined>): string {
  const explicit = String(env.API_HOST || env.HOST || "").trim();
  if (explicit) return explicit;
  return env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1";
}

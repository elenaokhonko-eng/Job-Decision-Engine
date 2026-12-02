/** What the network guard of the production run lets through (pure; installed by networkGuard.ts). */
/** The same value as NETWORK_BLOCKED_EXIT_CODE of the stop rules (a test compares them). */
export const GUARD_EXIT_CODE = 97;
export const PROVIDER_HOST = "generativelanguage.googleapis.com";

export function allowedEmbeddingPaths(model: string): ReadonlySet<string> {
  const name = model.replace(/^models\//, "");
  return new Set(["v1", "v1beta", "v1alpha"].flatMap((version) =>
    [`/${version}/models/${name}:embedContent`, `/${version}/models/${name}:batchEmbedContents`]));
}

export function isAllowedRequest(url: URL, method: string, paths: ReadonlySet<string>): boolean {
  return url.protocol === "https:" && url.hostname === PROVIDER_HOST && url.port === "" && url.username === "" &&
    method.toUpperCase() === "POST" && paths.has(url.pathname);
}

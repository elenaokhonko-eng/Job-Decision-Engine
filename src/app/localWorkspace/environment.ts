/**
 * Child environments of `npm run workspace` (scripts/start_local_workspace.ts). Pure: no database, no clock, no process.env.
 *
 * Each child gets an ALLOW-LIST built from scratch, never a copy of the caller's environment. A name that is not listed is
 * not passed, whatever it is called, so a new secret in the shell or in .env cannot reach a child by accident.
 *
 * The API child gets: the operating-system basics, the database URL, the session token, host and port, the workspace keys, and
 * the model, provider and document-writer settings its document generation reads (src/services/agent.ts,
 * src/platform/config/geminiConfig.ts, src/services/openAiModelRoles.ts, src/documents/manual*.ts). Streamlit gets the
 * operating-system basics, the database URL (its read-only fallback), the API address and token, the names of the models it
 * displays, and no key of any provider.
 *
 * Both children load .env and .env.local themselves with "do not override" semantics (scripts/start_api_v2.ts through dotenv,
 * streamlit_app.py through setdefault). A name those files hold that the child may not have is therefore passed as an EMPTY
 * string, which both loaders keep; without that the allow-list would be undone by the files.
 */

/**
 * The names streamlit_app.py's own .env loader would set: it splits every line naively (strip, skip blanks and "#" lines,
 * split on the first "="), so a NAME= line inside a multi-line quoted value counts. dotenv.parse does not see those.
 */
export function naiveEnvFileNames(text: string): string[] {
  const names: string[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const name = line.slice(0, line.indexOf("=")).trim();
    if (name) names.push(name);
  }
  return names;
}

/** Names that must never reach either child. Used as a guard on the result, not as the filter (the allow-list is). */
export const FORBIDDEN_CHILD_ENV_PATTERNS: readonly RegExp[] = [
  /^AI_EVALUATION_/i,
  /^GMAIL_/i,
  /^SEARCHAPI_/i,
  /^LINKEDIN_/i,
  /^JOB_ARCHIVING_/i,
  /^GITHUB_/i,
  /^GH_TOKEN$/i,
  /^DATABASE_URL_UNPOOLED$/i,
  /^REPLAY_/i,
  /^(HTTP|HTTPS|ALL)_PROXY$/i,
];

/** Operating-system basics a child needs to start (Windows names are compared without case). */
export const OS_ENV_ALLOW_LIST: readonly string[] = [
  "PATH", "PATHEXT", "SYSTEMROOT", "WINDIR", "COMSPEC", "TEMP", "TMP", "TMPDIR",
  "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
  "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "PROGRAMW6432", "COMMONPROGRAMFILES",
  "OS", "NUMBER_OF_PROCESSORS", "PROCESSOR_ARCHITECTURE", "USERNAME", "USERDOMAIN", "COMPUTERNAME",
  "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TERM", "TZ",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
];

/** Python's own basics, for the Streamlit child only. */
export const PYTHON_ENV_ALLOW_LIST: readonly string[] = ["VIRTUAL_ENV", "CONDA_PREFIX", "PYTHONUTF8", "PYTHONIOENCODING"];

/** Who the workspace runs as. Both children read these. */
export const WORKSPACE_IDENTITY_ENV: readonly string[] = ["WORKSPACE_KEY", "WORKSPACE_USER_KEY", "USER_KEY"];

/** Model, provider and embedding settings that are not secrets. */
export const MODEL_SETTING_ENV: readonly string[] = [
  "DOCUMENT_PRIMARY_MODEL", "DOCUMENT_PRIMARY_PROVIDER", "DOCUMENT_SECONDARY_GEMINI_MODEL",
  "EVALUATION_PRIMARY_MODEL", "EVALUATION_PRIMARY_PROVIDER",
  "EXTRACTION_GEMINI_MODEL", "EXTRACTION_OPENAI_MODEL", "EXTRACTION_PRIMARY_PROVIDER",
  "REQUIREMENTS_GEMINI_MODEL", "REQUIREMENTS_OPENAI_MODEL", "REQUIREMENTS_PRIMARY_PROVIDER", "REQUIREMENTS_ENABLE_QUOTED",
  "EMBEDDING_PRIMARY_MODEL", "EMBEDDING_PRIMARY_PROVIDER", "EMBEDDING_PRIMARY_DIMENSIONS",
  "EMBEDDING_FALLBACK_MODEL", "EMBEDDING_FALLBACK_DIMENSIONS", "EMBEDDING_GEMINI_BATCH_SIZE", "EMBEDDING_REQUEST_TIMEOUT_MS",
  "GEMINI_MODEL", "GEMINI_API_VERSION", "GEMINI_BACKEND", "GEMINI_PIPELINE_FLEX", "GEMINI_ALLOW_REGIONAL_LOCATION",
  "GEMINI_MAX_CONCURRENCY", "GEMINI_MAX_REQUESTS_PER_MINUTE", "GEMINI_MAX_TOKENS_PER_MINUTE", "GEMINI_MODEL_LIMITS_JSON",
  "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION",
  "OPENAI_MODEL", "OLLAMA_API_BASE", "OLLAMA_MODEL", "FORCE_OPENAI",
  "MODEL_PRICING_JSON", "MODEL_REQUEST_MAX_RETRIES", "MODEL_REQUEST_TIMEOUT_MS",
];

/** Document-writer switches and limits of the manual application flow (src/documents/manual*.ts). */
export const DOCUMENT_WRITER_ENV: readonly string[] = [
  "MANUAL_COVER_LETTER_AI", "MANUAL_EVIDENCE_PAIRING_AI",
  "MANUAL_COVER_LETTER_TIMEOUT_MS", "MANUAL_SUMMARY_TIMEOUT_MS", "MANUAL_DOCUMENT_JOB_DEADLINE_MS",
];

/** Provider keys the document generation needs. API child only. */
export const PROVIDER_KEY_ENV: readonly string[] = ["GEMINI_API_KEY", "GEMINI_FLASH_API_KEY", "DOCUMENT_GEMINI_API_KEY", "OPENAI_API_KEY"];

/** Model names Streamlit displays. Names of models, not keys. */
export const STREAMLIT_MODEL_NAME_ENV: readonly string[] = ["EVALUATION_PRIMARY_MODEL", "GEMINI_MODEL", "OPENAI_MODEL"];

const API_ALLOW = new Set([
  ...OS_ENV_ALLOW_LIST, ...WORKSPACE_IDENTITY_ENV, ...MODEL_SETTING_ENV, ...DOCUMENT_WRITER_ENV, ...PROVIDER_KEY_ENV,
  "DATABASE_URL",
].map((name) => name.toUpperCase()));

const STREAMLIT_ALLOW = new Set([
  ...OS_ENV_ALLOW_LIST, ...PYTHON_ENV_ALLOW_LIST, ...WORKSPACE_IDENTITY_ENV, ...STREAMLIT_MODEL_NAME_ENV,
  "DATABASE_URL", "STREAMLIT_E2E_ALLOW_LOCAL_POSTGRES",
].map((name) => name.toUpperCase()));

export interface ChildEnvironmentInput {
  /** The caller's environment, then .env, then .env.local: the order dotenv applies (the first one that sets a name wins). */
  readonly source: Readonly<Record<string, string | undefined>>;
  /** Every name .env and .env.local define; the child's own loader would otherwise add the ones it may not have. */
  readonly fileNames: readonly string[];
  readonly token: string;
  readonly apiPort: number;
  readonly apiHost: string;
  readonly apiBaseUrl: string;
  readonly nodeEnv: string | undefined;
}

function pick(
  source: Readonly<Record<string, string | undefined>>,
  allow: ReadonlySet<string>,
): NodeJS.ProcessEnv {
  const picked: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (allow.has(name.toUpperCase())) picked[name] = value;
  }
  return picked;
}

function blankOtherFileNames(
  into: NodeJS.ProcessEnv,
  fileNames: readonly string[],
  allow: ReadonlySet<string>,
): void {
  const present = new Set(Object.keys(into).map((name) => name.toUpperCase()));
  for (const name of fileNames) {
    const upper = name.toUpperCase();
    if (allow.has(upper) || present.has(upper)) continue;
    into[name] = "";
    present.add(upper);
  }
}

/** Throws when a forbidden name carries a value. A defect guard: the allow-list should make it unreachable. */
export function assertNoForbiddenChildEnvironment(label: string, env: NodeJS.ProcessEnv): void {
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined || value === "") continue;
    if (FORBIDDEN_CHILD_ENV_PATTERNS.some((pattern) => pattern.test(name))) {
      throw new Error(`Refusing to start: ${name} would reach the ${label} environment.`);
    }
  }
}

export function buildApiEnvironment(input: ChildEnvironmentInput): NodeJS.ProcessEnv {
  const env = pick(input.source, API_ALLOW);
  Object.assign(env, {
    JDEC_API_TOKEN: input.token,
    // The API's legacy alias must not hold a different token than the one Streamlit sends.
    API_TOKEN: input.token,
    API_HOST: input.apiHost,
    PORT: String(input.apiPort),
    // The API binds to loopback only; NODE_ENV=production would default to 0.0.0.0.
    NODE_ENV: input.nodeEnv === "production" || !input.nodeEnv ? "development" : input.nodeEnv,
  });
  blankOtherFileNames(env, input.fileNames, API_ALLOW);
  assertNoForbiddenChildEnvironment("API", env);
  return env;
}

export function buildStreamlitEnvironment(input: ChildEnvironmentInput): NodeJS.ProcessEnv {
  const env = pick(input.source, STREAMLIT_ALLOW);
  Object.assign(env, {
    JDEC_API_TOKEN: input.token,
    API_TOKEN: input.token,
    JDEC_API_BASE_URL: input.apiBaseUrl,
    API_BASE_URL: input.apiBaseUrl,
    JDEC_RUNTIME_MODE: "local",
    // Streamlit talks to the loopback API only; a proxy variable could send that traffic elsewhere.
    NO_PROXY: "127.0.0.1,localhost",
    no_proxy: "127.0.0.1,localhost",
  });
  blankOtherFileNames(env, input.fileNames, new Set([
    ...STREAMLIT_ALLOW, "JDEC_API_TOKEN", "API_TOKEN", "JDEC_API_BASE_URL", "API_BASE_URL", "JDEC_RUNTIME_MODE", "NO_PROXY",
  ]));
  assertNoForbiddenChildEnvironment("Streamlit", env);
  return env;
}

/** Names only, never values: which model, provider and key variables each child received. */
export function describeChildConfiguration(apiEnv: NodeJS.ProcessEnv, streamlitEnv: NodeJS.ProcessEnv): string[] {
  const setNames = (env: NodeJS.ProcessEnv, names: readonly string[]) =>
    names.filter((name) => String(env[name] ?? "").trim() !== "");
  const list = (names: readonly string[]) => (names.length ? names.join(", ") : "none");
  return [
    `API model and provider settings set (names only): ${list(setNames(apiEnv, MODEL_SETTING_ENV))}`,
    `API document-writer settings set: ${list(setNames(apiEnv, DOCUMENT_WRITER_ENV))}`,
    `API provider keys present (names only): ${list(setNames(apiEnv, PROVIDER_KEY_ENV))}`,
    `Streamlit model names set: ${list(setNames(streamlitEnv, STREAMLIT_MODEL_NAME_ENV))}; Streamlit receives no provider key`,
    "Not passed to either process: evaluation, Gmail, search, LinkedIn, archiving and GitHub settings, workflow switches, the direct database URL, replay settings and proxy variables",
  ];
}

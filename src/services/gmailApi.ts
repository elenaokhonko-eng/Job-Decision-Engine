const GMAIL_API_ROOT = "https://gmail.googleapis.com/gmail/v1/users/me";
const GOOGLE_OAUTH_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";

export interface GmailApiCredentials {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
}

export interface GmailLabel {
  id: string;
  name: string;
  type?: string;
}

export interface GmailRawMessage {
  id: string;
  raw: string;
  subject: string;
  internalDate: string | null;
}

/**
 * The Gmail cleanup switch. Off unless the variable is exactly "true": unset, empty, "false",
 * "TRUE" and "1" are all off. While off, nothing may trash, delete or mark read an email, or
 * relabel one outside ingestion's move of a staged alert.
 */
export const GMAIL_CLEANUP_SWITCH = "GMAIL_CLEANUP_ENABLED";

export function isGmailCleanupEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[GMAIL_CLEANUP_SWITCH] === "true";
}

export class GmailCleanupDisabledError extends Error {
  constructor(operation: string) {
    super(
      `Gmail cleanup is off: refused to ${operation}. Set ${GMAIL_CLEANUP_SWITCH} to exactly "true" to allow it.`
    );
    this.name = "GmailCleanupDisabledError";
  }
}

/** True for a request that can remove mail: delete, trash, batch change, or a Trash/Spam label. */
function removesMail(path: string, init: RequestInit): boolean {
  const method = (init.method || "GET").toUpperCase();
  const route = path.split("?")[0];
  if (!/^\/(messages|threads)\//.test(route)) return false;
  if (method === "DELETE") return true;
  if (/\/(trash|batchDelete|batchModify)$/.test(route)) return true;
  if (!route.endsWith("/modify") || typeof init.body !== "string") return false;
  const { addLabelIds } = JSON.parse(init.body) as { addLabelIds?: string[] };
  return (addLabelIds || []).some((id) => id === "TRASH" || id === "SPAM");
}

export interface GmailApiOptions {
  /** Where the cleanup switch is read from. Defaults to the process environment. */
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  apiRoot?: string;
  tokenEndpoint?: string;
  maxAttempts?: number;
  retryBaseDelayMs?: number;
  rateLimitDelayMs?: number;
  pacingDelayMs?: number;
}

interface GmailMessageListResponse {
  messages?: Array<{ id: string; threadId?: string }>;
  nextPageToken?: string;
}

interface GmailMessageResponse {
  id: string;
  raw?: string;
  internalDate?: string;
}

interface GmailTokenResponse {
  access_token?: string;
  expires_in?: number;
  error?: string;
  error_description?: string;
}

interface GmailLabelsResponse {
  labels?: GmailLabel[];
}

type RetryAwareError = Error & { retryable?: boolean };

function decodeBase64Url(value: string): string {
  const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  return Buffer.from(padded, "base64").toString("utf8");
}

export function isGoogleRateLimitError(status: number, bodyText: string): boolean {
  if (status === 429) return true;
  if (status === 403) {
    return /rateLimitExceeded|userRateLimitExceeded|quotaExceeded|dailyLimitExceeded|RATE_LIMIT_EXCEEDED|quota_limit|totalQueryCost|total_query_cost|Units per minute|quota exceeded|rate limit/i.test(
      bodyText
    );
  }
  return false;
}

export function extractEmailSubject(rawMessage: string): string {
  const headerEnd = rawMessage.search(/\r?\n\r?\n/);
  const headerBlock = headerEnd >= 0 ? rawMessage.slice(0, headerEnd) : rawMessage;
  const unfoldedHeaders = headerBlock.replace(/\r?\n[ \t]+/g, " ");
  const subjectLine = unfoldedHeaders
    .split(/\r?\n/)
    .find((line) => /^subject:/i.test(line));

  return subjectLine?.replace(/^subject:\s*/i, "").trim() || "No Subject";
}

export function loadGmailApiCredentials(env: NodeJS.ProcessEnv = process.env): GmailApiCredentials {
  const credentials = {
    clientId: env.GMAIL_OAUTH_CLIENT_ID?.trim() || "",
    clientSecret: env.GMAIL_OAUTH_CLIENT_SECRET?.trim() || "",
    refreshToken: env.GMAIL_OAUTH_REFRESH_TOKEN?.trim() || "",
  };
  const environmentNames: Record<keyof GmailApiCredentials, string> = {
    clientId: "GMAIL_OAUTH_CLIENT_ID",
    clientSecret: "GMAIL_OAUTH_CLIENT_SECRET",
    refreshToken: "GMAIL_OAUTH_REFRESH_TOKEN",
  };
  const missing = Object.entries(credentials)
    .filter(([, value]) => !value)
    .map(([key]) => environmentNames[key as keyof GmailApiCredentials]);

  if (missing.length > 0) {
    throw new Error(
      `Missing Gmail OAuth configuration: ${missing.join(", ")}. ` +
        "Create an OAuth 2.0 refresh token for the Gmail API; IMAP app passwords are not used."
    );
  }

  return credentials;
}

export class GmailApiClient {
  private readonly fetchImpl: typeof fetch;
  private readonly apiRoot: string;
  private readonly tokenEndpoint: string;
  private readonly maxAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly rateLimitDelayMs: number;
  private readonly pacingDelayMs: number;
  private readonly env: NodeJS.ProcessEnv;
  private accessToken: string | null = null;
  private accessTokenExpiresAt = 0;
  private readonly labelCache = new Map<string, GmailLabel>();

  constructor(
    private readonly credentials: GmailApiCredentials,
    options: GmailApiOptions = {}
  ) {
    this.env = options.env || process.env;
    this.fetchImpl = options.fetchImpl || fetch;
    this.apiRoot = (options.apiRoot || GMAIL_API_ROOT).replace(/\/$/, "");
    this.tokenEndpoint = options.tokenEndpoint || GOOGLE_OAUTH_TOKEN_ENDPOINT;
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 3);
    this.retryBaseDelayMs = Math.max(0, options.retryBaseDelayMs ?? 1000);
    this.rateLimitDelayMs = Math.max(
      0,
      options.rateLimitDelayMs ?? (options.retryBaseDelayMs === 0 ? 0 : 60_000)
    );
    this.pacingDelayMs = Math.max(
      0,
      options.pacingDelayMs ?? (options.retryBaseDelayMs === 0 ? 0 : 25)
    );
  }

  async listLabels(): Promise<GmailLabel[]> {
    const response = await this.requestJson<GmailLabelsResponse>("/labels", {
      method: "GET",
    });
    return response.labels || [];
  }

  async resolveLabel(labelName: string): Promise<GmailLabel> {
    const cached = this.labelCache.get(labelName);
    if (cached) return cached;

    const label = (await this.listLabels()).find((candidate) => candidate.name === labelName);
    if (!label) {
      throw new Error(`Gmail label not found: ${labelName}`);
    }

    this.labelCache.set(labelName, label);
    return label;
  }

  async ensureLabel(labelName: string): Promise<GmailLabel> {
    const existing = (await this.listLabels()).find((candidate) => candidate.name === labelName);
    if (existing) {
      this.labelCache.set(labelName, existing);
      return existing;
    }

    const created = await this.requestJson<GmailLabel>("/labels", {
      method: "POST",
      body: JSON.stringify({
        name: labelName,
        labelListVisibility: "labelShow",
        messageListVisibility: "show",
      }),
    });
    this.labelCache.set(labelName, created);
    return created;
  }

  async listMessageIdsByLabel(labelId: string, maxMessages?: number): Promise<string[]> {
    const messageIds: string[] = [];
    let pageToken: string | undefined;

    do {
      const remaining = maxMessages !== undefined && maxMessages > 0 ? maxMessages - messageIds.length : 500;
      if (remaining <= 0) break;

      const pageSize = Math.min(500, Math.max(1, remaining));
      const query = new URLSearchParams({
        labelIds: labelId,
        maxResults: String(pageSize),
      });
      if (pageToken) query.set("pageToken", pageToken);

      const response = await this.requestJson<GmailMessageListResponse>(`/messages?${query.toString()}`, {
        method: "GET",
      });
      for (const message of response.messages || []) {
        if (message.id) {
          messageIds.push(message.id);
          if (maxMessages !== undefined && maxMessages > 0 && messageIds.length >= maxMessages) {
            break;
          }
        }
      }
      pageToken = response.nextPageToken;
    } while (pageToken && (maxMessages === undefined || maxMessages <= 0 || messageIds.length < maxMessages));

    return maxMessages !== undefined && maxMessages > 0 ? messageIds.slice(0, maxMessages) : messageIds;
  }

  async getRawMessage(messageId: string): Promise<GmailRawMessage> {
    const response = await this.requestJson<GmailMessageResponse>(
      `/messages/${encodeURIComponent(messageId)}?format=raw`,
      { method: "GET" }
    );
    if (!response.raw) {
      throw new Error(`Gmail message ${messageId} did not include a raw payload`);
    }

    const raw = decodeBase64Url(response.raw);
    return {
      id: response.id || messageId,
      raw,
      subject: extractEmailSubject(raw),
      internalDate: response.internalDate || null,
    };
  }

  async readMessagesByLabel(
    labelName: string,
    maxMessages?: number
  ): Promise<{ label: GmailLabel; messages: GmailRawMessage[] }> {
    const label = await this.resolveLabel(labelName);
    const messageIds = await this.listMessageIdsByLabel(label.id, maxMessages);
    const messages: GmailRawMessage[] = [];

    for (let i = 0; i < messageIds.length; i += 1) {
      const messageId = messageIds[i];
      if (i > 0 && this.pacingDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.pacingDelayMs));
      }
      messages.push(await this.getRawMessage(messageId));
    }

    return { label, messages };
  }

  async moveToInProcessing(
    messageId: string,
    options: {
      sourceLabelId?: string;
      inProcessingLabelName?: string;
      markAsRead?: boolean;
    } = {}
  ): Promise<void> {
    const targetLabelName = options.inProcessingLabelName || "Jobs-Alerts-In-Processing";
    const inProcessingLabel = await this.ensureLabel(targetLabelName);
    const addLabelIds = [inProcessingLabel.id];
    const removeLabelIds: string[] = [];

    if (options.sourceLabelId) {
      removeLabelIds.push(options.sourceLabelId);
    }
    if (options.markAsRead) {
      removeLabelIds.push("UNREAD");
    }

    await this.requestJson(`/messages/${encodeURIComponent(messageId)}/modify`, {
      method: "POST",
      body: JSON.stringify({
        addLabelIds,
        removeLabelIds,
      }),
    });
  }

  async markProcessed(messageId: string, sourceLabelId: string, processedLabelName: string): Promise<void> {
    await this.moveToInProcessing(messageId, {
      sourceLabelId,
      inProcessingLabelName: processedLabelName,
      markAsRead: false,
    });
  }

  async modifyMessageLabels(
    messageId: string,
    options: {
      addLabelIds?: string[];
      removeLabelIds?: string[];
    }
  ): Promise<void> {
    this.assertCleanupEnabled("change message labels");
    await this.requestJson(`/messages/${encodeURIComponent(messageId)}/modify`, {
      method: "POST",
      body: JSON.stringify({
        addLabelIds: options.addLabelIds || [],
        removeLabelIds: options.removeLabelIds || [],
      }),
    });
  }

  async markRead(messageId: string): Promise<void> {
    this.assertCleanupEnabled("mark a message read");
    await this.requestJson(`/messages/${encodeURIComponent(messageId)}/modify`, {
      method: "POST",
      body: JSON.stringify({
        removeLabelIds: ["UNREAD"],
      }),
    });
  }

  async trashMessage(messageId: string): Promise<void> {
    await this.requestJson(`/messages/${encodeURIComponent(messageId)}/trash`, {
      method: "POST",
    });
  }

  async deleteMessage(messageId: string): Promise<void> {
    await this.requestJson(`/messages/${encodeURIComponent(messageId)}`, {
      method: "DELETE",
    });
  }

  private assertCleanupEnabled(operation: string): void {
    if (!isGmailCleanupEnabled(this.env)) throw new GmailCleanupDisabledError(operation);
  }

  private async getAccessToken(): Promise<string> {
    if (this.accessToken && this.accessTokenExpiresAt > Date.now() + 60_000) {
      return this.accessToken;
    }

    const response = await this.fetchImpl(this.tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: this.credentials.clientId,
        client_secret: this.credentials.clientSecret,
        refresh_token: this.credentials.refreshToken,
        grant_type: "refresh_token",
      }).toString(),
    });
    const bodyText = await response.text();
    let body: GmailTokenResponse = {};
    try {
      body = bodyText ? (JSON.parse(bodyText) as GmailTokenResponse) : {};
    } catch {
      body = {};
    }

    if (!response.ok || !body.access_token) {
      const detail = body.error_description || body.error || `HTTP ${response.status}`;
      throw new Error(`Gmail OAuth token refresh failed: ${detail}`);
    }

    this.accessToken = body.access_token;
    this.accessTokenExpiresAt = Date.now() + (body.expires_in || 3600) * 1000;
    return this.accessToken;
  }

  private async requestJson<T>(path: string, init: RequestInit): Promise<T> {
    // Every Gmail request passes here, so a new method that removes mail is switched off too.
    if (removesMail(path, init)) this.assertCleanupEnabled("trash or delete mail");

    let lastError: Error | null = null;

    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      try {
        const accessToken = await this.getAccessToken();
        const response = await this.fetchImpl(`${this.apiRoot}${path}`, {
          ...init,
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${accessToken}`,
            ...(init.headers || {}),
          },
        });

        if (response.status === 401) {
          this.accessToken = null;
          this.accessTokenExpiresAt = 0;
        }

        const bodyText = await response.text();
        if (response.ok) {
          return (bodyText ? JSON.parse(bodyText) : {}) as T;
        }

        const detail = bodyText || `HTTP ${response.status}`;
        const isRateLimit = isGoogleRateLimitError(response.status, bodyText);
        const retryable = response.status === 401 || response.status === 429 || response.status >= 500 || isRateLimit;
        const requestError = Object.assign(
          new Error(`Gmail API request failed (${response.status}): ${detail}`),
          { retryable }
        );
        lastError = requestError;
        if (!retryable || attempt === this.maxAttempts) throw lastError;

        const retryAfterHeader = response.headers.get("retry-after");
        const retryAfter = retryAfterHeader === null ? Number.NaN : Number(retryAfterHeader);
        const baseDelay = isRateLimit
          ? Math.max(this.rateLimitDelayMs, this.retryBaseDelayMs)
          : this.retryBaseDelayMs;
        const delayMs = Number.isFinite(retryAfter)
          ? Math.max(0, retryAfter * 1000)
          : baseDelay * 2 ** (attempt - 1);
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      } catch (error) {
        lastError = error instanceof Error ? error : new Error(String(error));
        if ((lastError as RetryAwareError).retryable === false) throw lastError;
        if (attempt === this.maxAttempts) throw lastError;
        const delayMs = this.retryBaseDelayMs * 2 ** (attempt - 1);
        if (delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, delayMs));
        }
      }
    }

    throw lastError || new Error("Gmail API request failed without an error");
  }
}

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const geminiMock = vi.hoisted(() => ({
  embedContent: vi.fn(),
}));

vi.mock('@google/genai', async () => {
  const actual = await vi.importActual<typeof import('@google/genai')>('@google/genai');
  return {
    ApiError: actual.ApiError,
    GoogleGenAI: vi.fn(function GoogleGenAIMock(this: any) {
      this.models = { embedContent: geminiMock.embedContent };
    }),
    Type: {},
    FunctionDeclaration: vi.fn(),
  };
});

const ENV_KEYS = [
  'GEMINI_API_KEY', 'GEMINI_FLASH_API_KEY', 'GEMINI_BACKEND', 'GOOGLE_CLOUD_PROJECT', 'EMBEDDING_REQUEST_TIMEOUT_MS',
  'MODEL_REQUEST_TIMEOUT_MS', 'MODEL_REQUEST_MAX_RETRIES', 'MODEL_PIPELINE_CALL_DEADLINE_MS', 'MODEL_BACKOFF_BASE_MS',
  'MODEL_BACKOFF_CAP_MS', 'EMBEDDING_GEMINI_BATCH_SIZE', 'EMBEDDING_PRIMARY_DIMENSIONS', 'GEMINI_MAX_REQUESTS_PER_MINUTE',
  'GEMINI_MAX_CONCURRENCY', 'GEMINI_MODEL_LIMITS_JSON',
];
const savedEnv = new Map<string, string | undefined>();

describe('embedding provider request time limit', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    for (const key of ENV_KEYS) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    process.env.GEMINI_API_KEY = 'test-gemini-key';
    process.env.EMBEDDING_GEMINI_BATCH_SIZE = '1';
    process.env.MODEL_BACKOFF_BASE_MS = '1000';
    process.env.MODEL_BACKOFF_CAP_MS = '4000';
    process.env.GEMINI_MAX_REQUESTS_PER_MINUTE = '1000';
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    geminiMock.embedContent.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
    vi.restoreAllMocks();
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    savedEnv.clear();
  });

  type EmbedRequest = { contents: string; config: { abortSignal: AbortSignal; httpOptions: { timeout: number } } };

  it('aborts an unanswered request at 60 s, retries twice, then fails only that item while the others succeed', async () => {
    const signals: AbortSignal[] = [];
    geminiMock.embedContent.mockImplementation((request: EmbedRequest) => {
      if (request.contents !== 'unanswered') return Promise.resolve({ embeddings: [{ values: [request.contents.length, 1] }] });
      signals.push(request.config.abortSignal);
      // A request that never resolves until it is aborted.
      return new Promise((_, reject) => {
        request.config.abortSignal.addEventListener('abort', () => reject(new Error('aborted by caller')));
      });
    });

    const { generateEmbeddingsWithProviderAndModel } = await import('../../services/agent.js');
    const { EMBEDDING_REQUEST_TIMEOUT_DEFAULT_MS, EMBEDDING_REQUEST_MAX_RETRIES } = await import('../../platform/llm/resilience.js');
    expect(EMBEDDING_REQUEST_TIMEOUT_DEFAULT_MS).toBe(60_000);
    expect(EMBEDDING_REQUEST_MAX_RETRIES).toBe(2);

    const startedAt = Date.now();
    const pending = generateEmbeddingsWithProviderAndModel(['ok1', 'unanswered', 'ok22'], 'gemini', 'gemini-embedding-001');

    // Not aborted before the limit.
    await vi.advanceTimersByTimeAsync(59_000);
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(false);
    expect(geminiMock.embedContent.mock.calls[0][0].config.httpOptions.timeout).toBe(60_000);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(signals[0].aborted).toBe(true);

    // Run until the batch call returns; it must be within 3 attempts x 60 s plus two backoffs (<= 1 s + 2 s base, jitter at most the cap).
    await vi.runAllTimersAsync();
    const outcomes = await pending;
    const elapsedMs = Date.now() - startedAt;
    expect(elapsedMs).toBeLessThanOrEqual(3 * 60_000 + 4_000 + 4_000);

    expect(signals).toHaveLength(3); // first attempt plus two retries, each with its own aborted signal
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(outcomes.map((outcome) => outcome.ok)).toEqual([true, false, true]);
    expect(outcomes[0]).toEqual({ ok: true, vector: [3, 1] });
    expect(outcomes[2]).toEqual({ ok: true, vector: [4, 1] });
    const failure = outcomes[1];
    expect(failure.ok).toBe(false);
    if (!failure.ok) {
      expect(String((failure.error as Error).message)).toMatch(/timed out after 60000 ms/);
      expect((failure.error as Error).name).toBe('TimeoutError');
    }
    // No vector was invented for the failed item.
    expect(outcomes[1]).not.toHaveProperty('vector');
  });

  it('does not wait on a client that ignores the abort signal and never settles', async () => {
    geminiMock.embedContent.mockImplementation((request: EmbedRequest) =>
      request.contents === 'stuck' ? new Promise(() => undefined) : Promise.resolve({ embeddings: [{ values: [1, 2] }] })
    );
    const { generateEmbeddingsWithProviderAndModel } = await import('../../services/agent.js');
    const startedAt = Date.now();
    const pending = generateEmbeddingsWithProviderAndModel(['stuck', 'fine'], 'gemini', 'gemini-embedding-001');
    await vi.runAllTimersAsync();
    const outcomes = await pending;
    expect(Date.now() - startedAt).toBeLessThanOrEqual(3 * 60_000 + 8_000);
    expect(geminiMock.embedContent).toHaveBeenCalledTimes(4); // 3 attempts for 'stuck', 1 for 'fine'
    expect(outcomes.map((outcome) => outcome.ok)).toEqual([false, true]);
  });

  it('recovers when a retry is answered', async () => {
    let calls = 0;
    geminiMock.embedContent.mockImplementation((request: EmbedRequest) => {
      calls += 1;
      if (calls === 1) return new Promise(() => undefined);
      return Promise.resolve({ embeddings: [{ values: [9, 9] }] });
    });
    const { generateEmbeddingsWithProviderAndModel } = await import('../../services/agent.js');
    const pending = generateEmbeddingsWithProviderAndModel(['a'], 'gemini', 'gemini-embedding-001');
    await vi.runAllTimersAsync();
    expect(await pending).toEqual([{ ok: true, vector: [9, 9] }]);
    expect(calls).toBe(2);
  });

  it('lets a slow request that answers inside the limit succeed without a retry', async () => {
    geminiMock.embedContent.mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ embeddings: [{ values: [7, 7] }] }), 45_000))
    );
    const { generateEmbeddingsWithProviderAndModel } = await import('../../services/agent.js');
    const pending = generateEmbeddingsWithProviderAndModel(['slow'], 'gemini', 'gemini-embedding-001');
    await vi.advanceTimersByTimeAsync(45_000);
    expect(await pending).toEqual([{ ok: true, vector: [7, 7] }]);
    expect(geminiMock.embedContent).toHaveBeenCalledTimes(1);
  });

  it('keeps EMBEDDING_REQUEST_TIMEOUT_MS as the only override of the limit', async () => {
    process.env.EMBEDDING_REQUEST_TIMEOUT_MS = '8000';
    geminiMock.embedContent.mockImplementation(() => new Promise(() => undefined));
    const { generateEmbeddingsWithProviderAndModel } = await import('../../services/agent.js');
    const pending = generateEmbeddingsWithProviderAndModel(['a'], 'gemini', 'gemini-embedding-001');
    await vi.advanceTimersByTimeAsync(8_000);
    expect(geminiMock.embedContent.mock.calls[0][0].config.httpOptions.timeout).toBe(8_000);
    await vi.runAllTimersAsync();
    const [outcome] = await pending;
    expect(outcome.ok).toBe(false);
  });
});

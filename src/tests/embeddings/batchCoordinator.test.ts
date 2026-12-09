import { afterEach, describe, expect, it, vi } from 'vitest';
import { runEmbeddingBatch, runEmbeddingBatchWithFallback } from '../../embeddings/batchCoordinator.js';
import * as agent from '../../services/agent.js';
import * as resilience from '../../platform/llm/resilience.js';
import type { WorkspaceContext } from '../../workspace/context.js';
import { batchEmbeddingFromPerInput } from '../fixtures/embeddingBatchMock.js';

describe('runEmbeddingBatch', () => {
  const context: WorkspaceContext = {
    workspaceId: 'workspace-id-1',
    workspaceKey: 'default',
    userId: 'user-id-1',
    userKey: 'local_user',
    role: 'OWNER',
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('creates a batch and persists validated embeddings', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const query = vi.fn(async (sql: string) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rows: [] };
      }
      if (sql.includes('FROM embedding_spaces')) {
        return {
          rows: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              workspace_id: 'workspace-id-1',
              provider: 'openai',
              model: agent.MODEL_REGISTRY.EMBEDDING_FALLBACK_MODEL,
              dimensions: 4,
            },
          ],
        };
      }
      if (sql.includes('INSERT INTO embedding_batches') && sql.includes('RETURNING id')) {
        return { rows: [{ id: '33333333-3333-4333-8333-333333333333' }] };
      }
      if (sql.includes('INSERT INTO model_route_invocations')) {
        return { rows: [{ id: 'route-invocation-1' }] };
      }
      if (sql.includes('FROM embedding_inputs ei')) {
        return {
          rows: [
            { id: '44444444-4444-4444-8444-444444444444', content_text: 'first text' },
            { id: '55555555-5555-4555-8555-555555555555', content_text: 'second text' },
          ],
        };
      }
      return { rows: [] };
    });

    const fakeClient = { query, release: vi.fn() } as any;
    const fakePool = { connect: vi.fn().mockResolvedValue(fakeClient) } as any;

    vi.spyOn(agent, 'generateEmbeddingsWithProviderAndModel').mockImplementation(
      batchEmbeddingFromPerInput(async () => [0.1, 0.2, 0.3, 0.4])
    );

    const result = await runEmbeddingBatch(
      '11111111-1111-4111-8111-111111111111',
      'batch-key-1',
      'PRIMARY',
      50,
      undefined,
      undefined,
      undefined,
      fakePool,
      { context }
    );

    expect(result.batchId).toBe('33333333-3333-4333-8333-333333333333');
    expect(result.processed).toBe(2);
    expect(result.processedInputIds).toEqual([
      '44444444-4444-4444-8444-444444444444',
      '55555555-5555-4555-8555-555555555555',
    ]);
    expect(result.succeeded).toBe(2);
    expect(result.failed).toBe(0);
    expect(result.failedInputIds).toEqual([]);
    expect(result.runType).toBe('PRIMARY');

    const calls = query.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(calls.some((sql) => sql.includes('INSERT INTO semantic_embeddings'))).toBe(true);
    expect(calls.some((sql) => sql.includes('INSERT INTO model_route_invocations'))).toBe(true);
    expect(calls.some((sql) => sql.includes('UPDATE embedding_batches'))).toBe(true);
    expect(calls.some((sql) => sql.includes('INSERT INTO embedding_batch_items'))).toBe(true);
    expect(
      logSpy.mock.calls.some((call) => String(call[0]).includes('[embeddings:PRIMARY] provider=openai'))
    ).toBe(true);
    expect(
      logSpy.mock.calls.some((call) => String(call[0]).includes('1/2 input_id=44444444-4444-4444-8444-444444444444'))
    ).toBe(true);
    expect(
      logSpy.mock.calls.some((call) => String(call[0]).includes('completed processed=2 succeeded=2 failed=0'))
    ).toBe(true);
  });

  it('fails only the item whose provider request timed out, keeps the successful items and the batch FAILED, never stores a vector for it', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const ids = [
      '44444444-4444-4444-8444-444444444444',
      '55555555-5555-4555-8555-555555555555',
      '66666666-6666-4666-8666-666666666666',
    ];
    const query = vi.fn(async (sql: string, _params?: unknown[]) => {
      if (sql.includes('FROM embedding_spaces')) {
        return { rows: [{ id: '11111111-1111-4111-8111-111111111111', workspace_id: 'workspace-id-1', provider: 'gemini', model: 'gemini-embedding-001', dimensions: 4 }] };
      }
      if (sql.includes('INSERT INTO embedding_batches') && sql.includes('RETURNING id')) {
        return { rows: [{ id: '33333333-3333-4333-8333-333333333333' }] };
      }
      if (sql.includes('INSERT INTO model_route_invocations')) return { rows: [{ id: 'route-invocation-1' }] };
      if (sql.includes('FROM embedding_inputs ei')) {
        return { rows: ids.map((id, index) => ({ id, content_text: `text ${index}` })) };
      }
      return { rows: [] };
    });
    const fakePool = { connect: vi.fn().mockResolvedValue({ query, release: vi.fn() }) } as any;

    vi.spyOn(agent, 'generateEmbeddingsWithProviderAndModel').mockImplementation(async (texts) =>
      texts.map((text) =>
        text === 'text 1'
          ? { ok: false as const, error: new resilience.ProviderRequestTimeoutError('Gemini embedding request timed out after 60000 ms with no answer.', 60_000) }
          : { ok: true as const, vector: [0.1, 0.2, 0.3, 0.4] }
      )
    );

    const result = await runEmbeddingBatch(
      '11111111-1111-4111-8111-111111111111', 'batch-key-timeout', 'PRIMARY', 50, undefined, undefined, undefined, fakePool, { context }
    );

    expect(result.succeeded).toBe(2);
    expect(result.failed).toBe(1);
    expect(result.failedInputIds).toEqual([ids[1]]);
    const embeddingWrites = query.mock.calls.filter(([sql]) => String(sql).includes('INSERT INTO semantic_embeddings'));
    expect(embeddingWrites.map(([, params]) => (params as unknown[])[2])).toEqual([ids[0], ids[2]]);
    const itemUpdates = query.mock.calls.filter(([sql]) => String(sql).includes('UPDATE embedding_batch_items'));
    expect(itemUpdates.map(([sql, params]) => [String(sql).includes("'FAILED'") ? 'FAILED' : 'COMPLETED', (params as unknown[])[2]])).toEqual([
      ['COMPLETED', ids[0]],
      ['FAILED', ids[1]],
      ['COMPLETED', ids[2]],
    ]);
    const batchUpdate = query.mock.calls.find(([sql]) => String(sql).includes('UPDATE embedding_batches'));
    expect((batchUpdate?.[1] as unknown[])[1]).toBe('FAILED');
  });

  it('does not widen an empty scoped input list into an unbounded batch', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const query = vi.fn(async (sql: string) => {
      if (sql.includes('FROM embedding_spaces')) {
        return {
          rows: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              workspace_id: 'workspace-id-1',
              provider: 'openai',
              model: agent.MODEL_REGISTRY.EMBEDDING_FALLBACK_MODEL,
              dimensions: 4,
            },
          ],
        };
      }
      if (sql.includes('FROM embedding_inputs ei')) {
        throw new Error('unscoped embedding input query should not run');
      }
      return { rows: [] };
    });

    const result = await runEmbeddingBatch(
      '11111111-1111-4111-8111-111111111111',
      'batch-key-empty',
      'PRIMARY',
      50,
      [],
      undefined,
      undefined,
      { query } as any
    );

    expect(result.processed).toBe(0);
    expect(result.processedInputIds).toEqual([]);
  });

  it('runs fallback space batch for failed primary items', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let nextBatchId = 0;
    const query = vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
        return { rows: [] };
      }
      if (sql.includes('INSERT INTO embedding_spaces')) {
        const spaceKey = String(params?.[1] || '');
        return { rows: [{ id: spaceKey.includes('primary') ? 'space-primary' : 'space-fallback' }] };
      }
      if (sql.includes('FROM job_requirements jr')) {
        if (sql.includes('SELECT DISTINCT ei.id')) {
          return { rows: [{ id: 'input-req-1' }, { id: 'input-req-2' }] };
        }
        return {
          rows: [
            {
              id: '11111111-1111-4111-8111-111111111111',
              requirement_type: 'DOMAIN',
              requirement_text: 'machine learning domain',
              quote_text: 'machine learning',
              structured_value: { domain_key: 'MACHINE_LEARNING' },
            },
            {
              id: '22222222-2222-4222-8222-222222222222',
              requirement_type: 'FUNCTION',
              requirement_text: 'data pipelines',
              quote_text: null,
              structured_value: { function_key: 'DATA_ENGINEERING' },
            },
          ],
        };
      }
      if (sql.includes('FROM profile_facts pf')) {
        return { rows: [] };
      }
      if (sql.includes('FROM embedding_spaces')) {
        const isPrimary = String(params?.[0]) === 'space-primary';
        return {
          rows: [
            {
              id: String(params?.[0]),
              workspace_id: 'workspace-id-1',
              provider: isPrimary ? 'gemini' : 'openai',
              model: isPrimary
                ? agent.MODEL_REGISTRY.EMBEDDING_PRIMARY_MODEL
                : agent.MODEL_REGISTRY.EMBEDDING_FALLBACK_MODEL,
              dimensions: isPrimary ? 4 : 3,
            },
          ],
        };
      }
      if (sql.includes('INSERT INTO embedding_batches') && sql.includes('RETURNING id')) {
        nextBatchId += 1;
        return { rows: [{ id: `batch-${nextBatchId}` }] };
      }
      if (sql.includes('INSERT INTO model_route_invocations')) {
        return { rows: [{ id: `route-invocation-${nextBatchId}` }] };
      }
      if (sql.includes('ei.id = ANY')) {
        const scopedInputIds = Array.isArray(params?.[1]) ? params[1].map(String) : [];
        return {
          rows: scopedInputIds.includes('input-req-2')
            ? [
                { id: 'input-req-1', content_text: 'retry input 1' },
                { id: 'input-req-2', content_text: 'retry input 2' },
              ]
            : [{ id: 'input-req-1', content_text: 'retry input 1' }],
        };
      }
      if (sql.includes('FROM embedding_inputs ei')) {
        return {
          rows: [
            { id: 'input-req-1', content_text: 'first text' },
            { id: 'input-req-2', content_text: 'second text' },
          ],
        };
      }
      return { rows: [] };
    });

    const fakeClient = { query, release: vi.fn() } as any;
    const fakePool = { connect: vi.fn().mockResolvedValue(fakeClient) } as any;

    const spy = vi.fn<(text: string, provider: string, model: string) => Promise<number[]>>();
    vi.spyOn(agent, 'generateEmbeddingsWithProviderAndModel').mockImplementation(batchEmbeddingFromPerInput(spy));
    spy
      .mockResolvedValueOnce([0.1, 0.2, 0.3, 0.4])
      .mockResolvedValueOnce([0.2, 0.3, 0.4, 0.5]);

    const result = await runEmbeddingBatchWithFallback(10, fakePool, { context });

    expect(result.primary.failed).toBe(0);
    expect(result.primary.succeeded).toBe(2);
    expect(result.fallback).toBeUndefined();

    // Force a primary failure and fallback execution.
    spy.mockReset();
    spy
      .mockResolvedValueOnce([0, 0, 0, 0])
      .mockResolvedValueOnce([0.1, 0.2, 0.3, 0.4])
      .mockResolvedValueOnce([0.21, 0.22, 0.23])
      .mockResolvedValueOnce([0.11, 0.12, 0.13]);

    const second = await runEmbeddingBatchWithFallback(10, fakePool, { context });
    expect(second.primary.failedInputIds).toContain('input-req-1');
    expect(second.fallback).toBeTruthy();
    expect(second.fallback?.runType).toBe('FALLBACK');
    expect(second.fallback?.processedInputIds).toEqual(['input-req-1']);
    const sqlCalls = query.mock.calls.map((c: unknown[]) => String(c[0]));
    expect(sqlCalls.some((sql) => sql.includes('fallback_from_batch_id'))).toBe(true);

    const anyCall = query.mock.calls.find((c: unknown[]) => String(c[0]).includes('ei.id = ANY'));
    expect(anyCall).toBeTruthy();
    const params = (anyCall as unknown[])[1] as any[] | undefined;
    expect(params?.[1]).toEqual(['input-req-1']);

    spy.mockReset();
    spy.mockRejectedValue(new Error('primary embedding provider unavailable'));
    const primaryOnly = await runEmbeddingBatchWithFallback(10, fakePool, {
      context,
      jobVersionIds: ['job-version-1'],
      profileVersionId: '77777777-7777-4777-8777-777777777777',
      includeProfileFacts: true,
      includeLanePrototypes: false,
      includeJobVersions: false,
      allowFallback: false,
      expectedPrimarySpaceId: 'space-primary',
    });

    expect(primaryOnly.primary.embeddingSpaceId).toBe('space-primary');
    expect(primaryOnly.inputBuild.fromJobVersions).toBe(0);
    expect(primaryOnly.fallback).toBeUndefined();
    expect(primaryOnly.primary.failedInputIds.length).toBeGreaterThan(0);
    expect(spy.mock.calls.every((call) => call[1] === 'gemini')).toBe(true);
  });

  it.each([
    { concurrency: '3', chunkSize: 1, expectedMaxInFlight: 3, expectedRequests: 7 },
    { concurrency: '1', chunkSize: 1, expectedMaxInFlight: 1, expectedRequests: 7 },
    { concurrency: '2', chunkSize: 2, expectedMaxInFlight: 2, expectedRequests: 4 },
  ])('bounds concurrent chunk requests to EMBEDDING_PROVIDER_CONCURRENCY=$concurrency (chunk $chunkSize) and keeps per-input outcomes', async ({ concurrency, chunkSize, expectedMaxInFlight, expectedRequests }) => {
    vi.spyOn(agent, 'embeddingRequestBatchSize').mockReturnValue(chunkSize);
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const saved = process.env.EMBEDDING_PROVIDER_CONCURRENCY;
    process.env.EMBEDDING_PROVIDER_CONCURRENCY = concurrency;
    const inputs = Array.from({ length: 7 }, (_, index) => ({
      id: `00000000-0000-4000-8000-00000000000${index}`,
      content_text: `text ${index}`,
    }));
    const query = vi.fn(async (sql: string, _params?: unknown[]) => {
      if (sql.includes('FROM embedding_spaces')) {
        return {
          rows: [{
            id: '11111111-1111-4111-8111-111111111111',
            workspace_id: 'workspace-id-1',
            provider: 'openai',
            model: agent.MODEL_REGISTRY.EMBEDDING_FALLBACK_MODEL,
            dimensions: 4,
          }],
        };
      }
      if (sql.includes('INSERT INTO embedding_batches') && sql.includes('RETURNING id')) {
        return { rows: [{ id: '33333333-3333-4333-8333-333333333333' }] };
      }
      if (sql.includes('INSERT INTO model_route_invocations')) return { rows: [{ id: 'route-invocation-1' }] };
      if (sql.includes('FROM embedding_inputs ei')) return { rows: inputs };
      return { rows: [], rowCount: 1 };
    });
    let inFlight = 0;
    let maxInFlight = 0;
    const perInput = vi.fn(async (text: string) => {
      // One input fails at the provider; the others succeed independently.
      if (text === 'text 4') throw new Error('provider rejected one input');
      return [0.1, 0.2, 0.3, 0.4];
    });
    const toBatch = batchEmbeddingFromPerInput(perInput);
    const spy = vi.spyOn(agent, 'generateEmbeddingsWithProviderAndModel').mockImplementation(async (texts, provider, model) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      return toBatch(texts, provider, model);
    });

    try {
      const result = await runEmbeddingBatch(
        '11111111-1111-4111-8111-111111111111',
        `batch-key-concurrency-${concurrency}`,
        'PRIMARY',
        50,
        undefined,
        undefined,
        undefined,
        { query, release: vi.fn() } as any,
        { context }
      );

      expect(maxInFlight).toBe(expectedMaxInFlight);
      expect(spy).toHaveBeenCalledTimes(expectedRequests);
      expect(spy.mock.calls.every((call) => call[0].length <= chunkSize)).toBe(true);
      expect(spy.mock.calls.flatMap((call) => call[0])).toEqual(inputs.map((input) => input.content_text));
      expect(result).toMatchObject({ processed: 7, succeeded: 6, failed: 1 });
      expect(result.failedInputIds).toEqual([inputs[4].id]);
      const sql = query.mock.calls.map((call) => String(call[0]));
      // Batch items are created with one statement, not one round trip per input.
      expect(sql.filter((statement) => statement.includes('INSERT INTO embedding_batch_items'))).toHaveLength(1);
      expect(sql.filter((statement) => statement.includes('INSERT INTO semantic_embeddings'))).toHaveLength(6);
      expect(sql.filter((statement) => statement.includes('INSERT INTO model_route_invocations'))).toHaveLength(7);
      // Outcomes are persisted in input order.
      const itemUpdates = query.mock.calls
        .filter((call) => String(call[0]).includes('UPDATE embedding_batch_items'))
        .map((call) => (call[1] as unknown[])[2]);
      expect(itemUpdates).toEqual(inputs.map((input) => input.id));
    } finally {
      if (saved === undefined) delete process.env.EMBEDDING_PROVIDER_CONCURRENCY;
      else process.env.EMBEDDING_PROVIDER_CONCURRENCY = saved;
    }
  });
});

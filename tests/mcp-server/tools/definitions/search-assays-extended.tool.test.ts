/**
 * @fileoverview Extended tests for search-assays tool — all target types, validation, and security.
 * @module mcp-server/tools/definitions/search-assays-extended.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { searchAssays } from '@/mcp-server/tools/definitions/search-assays.tool.js';

const mockClient = {
  searchAssaysByTarget: vi.fn(),
};

vi.mock('@/services/pubchem/pubchem-client.js', () => ({
  getPubChemClient: () => mockClient,
}));

beforeEach(() => {
  vi.resetAllMocks();
});

describe('searchAssays handler — all target types', () => {
  it.each([
    ['proteinname', 'Epidermal growth factor receptor', [100, 200]],
    ['proteinaccession', 'P00533', [300, 400, 500]],
    ['geneid', '5743', [600]],
  ] as const)('searches by %s', async (targetType, targetQuery, aids) => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce([...aids]);
    const ctx = createMockContext({ errors: searchAssays.errors });
    const input = searchAssays.input.parse({ targetType, targetQuery });
    const result = await searchAssays.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(mockClient.searchAssaysByTarget).toHaveBeenCalledWith(
      targetType,
      targetQuery,
      expect.any(AbortSignal),
    );
    expect(result.aids).toEqual(aids);
    expect(enrichment.targetType).toBe(targetType);
    expect(enrichment.targetQuery).toBe(targetQuery);
  });
});

describe('searchAssays handler — target query validation (#26)', () => {
  it.each([
    ['an empty', ''],
    ['a whitespace-only', '   '],
  ])('throws blank_target_query for %s targetQuery', async (_label, targetQuery) => {
    const ctx = createMockContext({ errors: searchAssays.errors });
    const input = searchAssays.input.parse({ targetType: 'genesymbol', targetQuery });
    await expect(searchAssays.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'blank_target_query' },
    });
    expect(mockClient.searchAssaysByTarget).not.toHaveBeenCalled();
  });

  it('throws invalid_geneid_query for a non-numeric geneid targetQuery', async () => {
    const ctx = createMockContext({ errors: searchAssays.errors });
    const input = searchAssays.input.parse({ targetType: 'geneid', targetQuery: 'not-a-number' });
    await expect(searchAssays.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'invalid_geneid_query' },
    });
    // Rejected before the upstream call — no raw PubChem 400.
    expect(mockClient.searchAssaysByTarget).not.toHaveBeenCalled();
  });

  it.each(['0', '2147483648'])(
    'throws invalid_geneid_query naming the range for geneid "%s", before any request (#117)',
    async (targetQuery) => {
      const ctx = createMockContext({ errors: searchAssays.errors });
      const input = searchAssays.input.parse({ targetType: 'geneid', targetQuery });
      const error = await Promise.resolve()
        .then(() => searchAssays.handler(input, ctx))
        .catch((e: unknown) => e);

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ValidationError,
        data: { reason: 'invalid_geneid_query' },
      });
      expect((error as Error).message).toBe(
        `targetType is "geneid" but targetQuery "${targetQuery}" is not a positive integer NCBI Gene ID up to 2147483647.`,
      );
      expect(mockClient.searchAssaysByTarget).not.toHaveBeenCalled();
    },
  );

  it('declares the Gene ID range in invalid_geneid_query when and recovery (#117)', () => {
    const entry = searchAssays.errors?.find((e) => e.reason === 'invalid_geneid_query');
    expect(entry?.when).toContain('2147483647');
    expect(entry?.recovery).toContain('2147483647');
  });

  it.each([
    ['2147483647', '2147483647'],
    ['01956', '01956'],
    [' 1956 ', '1956'],
  ])('sends geneid "%s" as "%s" and echoes it the same way (#117)', async (targetQuery, sent) => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce([600]);
    const ctx = createMockContext({ errors: searchAssays.errors });
    await searchAssays.handler(
      searchAssays.input.parse({ targetType: 'geneid', targetQuery }),
      ctx,
    );

    expect(mockClient.searchAssaysByTarget).toHaveBeenCalledWith(
      'geneid',
      sent,
      expect.any(AbortSignal),
    );
    expect(getEnrichment(ctx).targetQuery).toBe(sent);
  });

  it('accepts a numeric geneid targetQuery', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce([600]);
    const ctx = createMockContext({ errors: searchAssays.errors });
    const input = searchAssays.input.parse({ targetType: 'geneid', targetQuery: '1956' });
    const result = await searchAssays.handler(input, ctx);

    expect(result.aids).toEqual([600]);
    expect(mockClient.searchAssaysByTarget).toHaveBeenCalledWith(
      'geneid',
      '1956',
      expect.any(AbortSignal),
    );
  });

  it('does not apply the geneid shape check to text target types', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce([1]);
    const ctx = createMockContext({ errors: searchAssays.errors });
    const input = searchAssays.input.parse({ targetType: 'genesymbol', targetQuery: 'EGFR' });
    const result = await searchAssays.handler(input, ctx);

    expect(result.aids).toEqual([1]);
  });

  it('trims surrounding whitespace before searching', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce([7]);
    const ctx = createMockContext({ errors: searchAssays.errors });
    const input = searchAssays.input.parse({ targetType: 'genesymbol', targetQuery: '  EGFR  ' });
    const result = await searchAssays.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(result.aids).toEqual([7]);
    expect(mockClient.searchAssaysByTarget).toHaveBeenCalledWith(
      'genesymbol',
      'EGFR',
      expect.any(AbortSignal),
    );
    expect(enrichment.targetQuery).toBe('EGFR');
  });
});

describe('searchAssays handler — input validation', () => {
  it.each([
    ['an unknown targetType', { targetType: 'invalidtype' }],
    ['maxResults below 1', { maxResults: 0 }],
    ['a fractional maxResults', { maxResults: 2.5 }],
    ['maxResults 1001 (#70)', { maxResults: 1001 }],
  ])('rejects %s', (_label, override) => {
    expect(() =>
      searchAssays.input.parse({ targetType: 'genesymbol', targetQuery: 'EGFR', ...override }),
    ).toThrow();
  });

  it.each([1, 200, 201, 1000])(
    'accepts maxResults=%i (cap raised from 200 to 1000, #70)',
    (maxResults) => {
      expect(() =>
        searchAssays.input.parse({ targetType: 'genesymbol', targetQuery: 'EGFR', maxResults }),
      ).not.toThrow();
    },
  );
});

describe('searchAssays handler — enrichment details', () => {
  it('enrichment notice contains targetQuery and targetType when no assays found', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce([]);
    const ctx = createMockContext({ errors: searchAssays.errors });
    const input = searchAssays.input.parse({
      targetType: 'genesymbol',
      targetQuery: 'NONEXISTENT_GENE_XYZ',
    });
    await searchAssays.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(enrichment.notice).toBeDefined();
    expect(enrichment.notice).toContain('NONEXISTENT_GENE_XYZ');
    expect(enrichment.notice).toContain('genesymbol');
  });

  it('totalFound reflects capped pre-maxResults count', async () => {
    const manyAids = Array.from({ length: 150 }, (_, i) => i + 1);
    mockClient.searchAssaysByTarget.mockResolvedValueOnce(manyAids);
    const ctx = createMockContext({ errors: searchAssays.errors });
    const input = searchAssays.input.parse({
      targetType: 'genesymbol',
      targetQuery: 'TP53',
      maxResults: 50,
    });
    const result = await searchAssays.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(enrichment.totalFound).toBe(150);
    expect(result.aids).toHaveLength(50);
  });
});

describe('searchAssays handler — security', () => {
  it.each([
    ['an injection string', 'proteinname', "'; DROP TABLE assays; --"],
    ['unicode', 'proteinname', '受体激酶'],
    ['a very long string', 'genesymbol', 'EGFR'.repeat(1000)],
  ] as const)(
    'passes %s through as targetQuery uninterpreted',
    async (_label, targetType, targetQuery) => {
      mockClient.searchAssaysByTarget.mockResolvedValueOnce([]);
      const ctx = createMockContext({ errors: searchAssays.errors });
      const input = searchAssays.input.parse({ targetType, targetQuery });
      const result = await searchAssays.handler(input, ctx);

      expect(mockClient.searchAssaysByTarget).toHaveBeenCalledWith(
        targetType,
        targetQuery,
        expect.any(AbortSignal),
      );
      expect(result.aids).toHaveLength(0);
    },
  );
});

describe('searchAssays format — additional cases', () => {
  it('formats large number of AIDs', () => {
    const aids = Array.from({ length: 200 }, (_, i) => i + 1);
    const blocks = searchAssays.format!({ aids });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('1');
    expect(text).toContain('200');
  });

  it('format contains all AID values', () => {
    const blocks = searchAssays.format!({ aids: [100, 200, 300] });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('100');
    expect(text).toContain('200');
    expect(text).toContain('300');
  });
});

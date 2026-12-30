/**
 * @fileoverview Tests for search-assays tool.
 * @module mcp-server/tools/definitions/search-assays.test
 */

import { JsonRpcErrorCode, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { searchAssays } from '@/mcp-server/tools/definitions/search-assays.tool.js';
import { readBlockquotes, readCommonMark, readTrailerValue } from '../../../helpers/commonmark.js';
import { runToolContract } from '../../../helpers/run-tool-contract.js';

const mockClient = {
  filterAssaysByType: vi.fn(),
  searchAssaysByTarget: vi.fn(),
};

vi.mock('@/services/pubchem/pubchem-client.js', () => ({
  getPubChemClient: () => mockClient,
}));

beforeEach(() => {
  vi.resetAllMocks();
});

describe('searchAssays handler', () => {
  it('searches assays by gene symbol', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce([1000, 2000, 3000]);
    const ctx = createMockContext({ errors: searchAssays.errors });
    const input = searchAssays.input.parse({
      targetType: 'genesymbol',
      targetQuery: 'EGFR',
    });
    const result = await searchAssays.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(enrichment.targetType).toBe('genesymbol');
    expect(enrichment.targetQuery).toBe('EGFR');
    expect(enrichment.totalFound).toBe(3);
    expect(result.aids).toEqual([1000, 2000, 3000]);
    expect(mockClient.searchAssaysByTarget).toHaveBeenCalledWith(
      'genesymbol',
      'EGFR',
      expect.any(AbortSignal),
    );
  });

  it.each([
    ['p00533', 'P00533'],
    ['a0a0g2jz79', 'A0A0G2JZ79'],
    ['aad14062', 'AAD14062'],
    ['np_000953.2', 'NP_000953.2'],
    ['b45705', 'B45705'],
    ['1zhh_A', '1ZHH_A'],
    ['P00533', 'P00533'],
  ])(
    'uppercases proteinaccession %s to %s before lookup and in the echo (#67)',
    async (raw, normalized) => {
      mockClient.searchAssaysByTarget.mockResolvedValueOnce([]);
      const ctx = createMockContext({ errors: searchAssays.errors });
      await searchAssays.handler(
        searchAssays.input.parse({ targetType: 'proteinaccession', targetQuery: raw }),
        ctx,
      );
      const enrichment = getEnrichment(ctx);

      expect(mockClient.searchAssaysByTarget).toHaveBeenCalledWith(
        'proteinaccession',
        normalized,
        expect.any(AbortSignal),
      );
      expect(enrichment.targetQuery).toBe(normalized);
      expect(enrichment.notice).toContain(`"${normalized}"`);
    },
  );

  it.each([
    ['genesymbol', 'egfr'],
    ['proteinname', 'epidermal growth factor receptor'],
    ['geneid', '1956'],
  ] as const)('passes a %s query through with its case intact (#67)', async (targetType, query) => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce([1]);
    const ctx = createMockContext({ errors: searchAssays.errors });
    await searchAssays.handler(searchAssays.input.parse({ targetType, targetQuery: query }), ctx);

    expect(mockClient.searchAssaysByTarget).toHaveBeenCalledWith(
      targetType,
      query,
      expect.any(AbortSignal),
    );
  });

  it('caps results at maxResults', async () => {
    const manyAids = Array.from({ length: 200 }, (_, i) => i + 1);
    mockClient.searchAssaysByTarget.mockResolvedValueOnce(manyAids);
    const ctx = createMockContext({ errors: searchAssays.errors });
    const input = searchAssays.input.parse({
      targetType: 'geneid',
      targetQuery: '1956',
      maxResults: 10,
    });
    const result = await searchAssays.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(enrichment.totalFound).toBe(200);
    expect(result.aids).toHaveLength(10);
  });

  it('handles no results and populates notice enrichment', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce([]);
    const ctx = createMockContext({ errors: searchAssays.errors });
    const input = searchAssays.input.parse({
      targetType: 'proteinaccession',
      targetQuery: 'XXXXXX',
    });
    const result = await searchAssays.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(enrichment.totalFound).toBe(0);
    expect(result.aids).toEqual([]);
    expect(enrichment.notice).toBeDefined();
    expect(typeof enrichment.notice).toBe('string');
    expect(enrichment.notice).toContain('XXXXXX');
  });

  it('does not populate notice when assays found', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce([500, 600]);
    const ctx = createMockContext({ errors: searchAssays.errors });
    const input = searchAssays.input.parse({
      targetType: 'genesymbol',
      targetQuery: 'TP53',
    });
    await searchAssays.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(enrichment.notice).toBeUndefined();
  });
});

describe('searchAssays handler — offset pagination (#38)', () => {
  const aidPage = (n: number) => Array.from({ length: n }, (_, i) => i + 1);

  it('returns the slice starting at offset', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce(aidPage(30));
    const ctx = createMockContext({ errors: searchAssays.errors });
    const input = searchAssays.input.parse({
      targetType: 'genesymbol',
      targetQuery: 'EGFR',
      offset: 10,
      maxResults: 5,
    });
    const result = await searchAssays.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(result.aids).toEqual([11, 12, 13, 14, 15]);
    expect(enrichment.offset).toBe(10);
    expect(enrichment.totalFound).toBe(30);
    expect(enrichment.nextOffset).toBe(15);
    expect(enrichment.notice).toContain('offset=15');
  });

  it('walks the whole result set without repeating or skipping an AID', async () => {
    const seen: number[] = [];
    for (let offset = 0; offset < 30; offset += 12) {
      mockClient.searchAssaysByTarget.mockResolvedValueOnce(aidPage(30));
      const ctx = createMockContext({ errors: searchAssays.errors });
      const input = searchAssays.input.parse({
        targetType: 'genesymbol',
        targetQuery: 'EGFR',
        offset,
        maxResults: 12,
      });
      const result = await searchAssays.handler(input, ctx);
      seen.push(...result.aids);
    }

    expect(seen).toEqual(aidPage(30));
  });

  it('marks the last page as complete rather than truncated', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce(aidPage(30));
    const ctx = createMockContext({ errors: searchAssays.errors });
    const input = searchAssays.input.parse({
      targetType: 'genesymbol',
      targetQuery: 'EGFR',
      offset: 25,
      maxResults: 10,
    });
    const result = await searchAssays.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(result.aids).toEqual([26, 27, 28, 29, 30]);
    expect(enrichment.nextOffset).toBeUndefined();
    expect(enrichment.truncated).toBeUndefined();
    expect(enrichment.notice).toBeUndefined();
  });

  it('explains an offset that runs past the result set', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce(aidPage(3));
    const ctx = createMockContext({ errors: searchAssays.errors });
    const input = searchAssays.input.parse({
      targetType: 'genesymbol',
      targetQuery: 'EGFR',
      offset: 50,
    });
    const result = await searchAssays.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(result.aids).toEqual([]);
    expect(enrichment.totalFound).toBe(3);
    expect(enrichment.notice).toContain('offset 50 is past the 3 AID(s)');
    expect(enrichment.truncated).toBeUndefined();
  });

  it('keeps the no-match notice distinct from the past-the-end notice', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce([]);
    const ctx = createMockContext({ errors: searchAssays.errors });
    const input = searchAssays.input.parse({
      targetType: 'genesymbol',
      targetQuery: 'NOTATARGET',
      offset: 50,
    });
    await searchAssays.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(enrichment.notice).toContain('No assays found');
    expect(enrichment.notice).not.toContain('is past');
  });

  it('defaults offset to 0 and rejects a negative offset', () => {
    const parsed = searchAssays.input.parse({ targetType: 'genesymbol', targetQuery: 'EGFR' });
    expect(parsed.offset).toBe(0);
    expect(() =>
      searchAssays.input.parse({ targetType: 'genesymbol', targetQuery: 'EGFR', offset: -1 }),
    ).toThrow();
  });
});

describe('searchAssays caller-text framing (#74)', () => {
  type Result = Awaited<ReturnType<typeof runToolContract>>;
  const textOf = (result: Result) =>
    result.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
  const structuredOf = (result: Result) =>
    result.structuredContent as { targetQuery?: string; notice?: string };

  const HOSTILE = 'zzqq `code` ~~x~~ **b**\n# INJECTED';
  const LONG = 'x'.repeat(500);
  // #85: no pointer at pubchem_get_summary, whose gene lookup takes a Gene ID and resolves no symbol.
  const NO_ASSAYS_ADVICE =
    'Try a different targetType (e.g. switch from proteinname to genesymbol) or verify the identifier spelling. genesymbol takes the official gene symbol, e.g. "PTGS2" rather than "COX-2".';

  it('keeps the no-assays notice and the targetQuery echo as sent, and content[] reads both back unchanged', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce([]);

    const result = await runToolContract(searchAssays, {
      targetType: 'proteinname',
      targetQuery: HOSTILE,
    });

    expect(structuredOf(result).targetQuery).toBe(HOSTILE);
    const notice = `No assays found for "${HOSTILE}" (proteinname). ${NO_ASSAYS_ADVICE}`;
    expect(structuredOf(result).notice).toBe(notice);
    const text = textOf(result);
    expect(readTrailerValue(text, 'targetQuery')).toBe(HOSTILE);
    expect(readBlockquotes(text)).toContain(notice);
    expect(readCommonMark(text)).not.toContain('⟨heading_open⟩');
  });

  it('cuts a long targetQuery to 100 characters in the notice and echoes it whole on the targetQuery line', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce([]);

    const result = await runToolContract(searchAssays, {
      targetType: 'genesymbol',
      targetQuery: LONG,
    });

    expect(structuredOf(result).targetQuery).toBe(LONG);
    expect(structuredOf(result).notice).toBe(
      `No assays found for "${'x'.repeat(100)}…" (genesymbol). ${NO_ASSAYS_ADVICE}`,
    );
    expect(readTrailerValue(textOf(result), 'targetQuery')).toBe(LONG);
  });

  it('keeps and cuts the caller text in the past-the-end notice', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce([1, 2, 3]);

    const hostile = await runToolContract(searchAssays, {
      targetType: 'proteinname',
      targetQuery: HOSTILE,
      offset: 10,
    });
    const hostileNotice = `offset 10 is past the 3 AID(s) found for "${HOSTILE}". Pass an offset below 3.`;
    expect(structuredOf(hostile).notice).toBe(hostileNotice);
    expect(readBlockquotes(textOf(hostile))).toContain(hostileNotice);

    mockClient.searchAssaysByTarget.mockResolvedValueOnce([1, 2, 3]);
    const long = await runToolContract(searchAssays, {
      targetType: 'proteinname',
      targetQuery: LONG,
      offset: 10,
    });
    expect(structuredOf(long).notice).toBe(
      `offset 10 is past the 3 AID(s) found for "${'x'.repeat(100)}…". Pass an offset below 3.`,
    );
  });

  it('keeps and cuts the caller text in the invalid_geneid_query message', async () => {
    const hostile = await runToolContract(searchAssays, {
      targetType: 'geneid',
      targetQuery: HOSTILE,
    });
    const hostileError = (hostile.structuredContent as { error: { message: string } }).error;
    expect(hostileError.message).toBe(
      `targetType is "geneid" but targetQuery "${HOSTILE}" is not a positive integer NCBI Gene ID up to 2147483647.`,
    );
    const read = readCommonMark(textOf(hostile));
    expect(read).toContain(`Error: ${hostileError.message}`);
    expect(read).not.toContain('⟨heading_open⟩');

    const long = await runToolContract(searchAssays, { targetType: 'geneid', targetQuery: LONG });
    expect((long.structuredContent as { error: { message: string } }).error.message).toBe(
      `targetType is "geneid" but targetQuery "${'x'.repeat(100)}…" is not a positive integer NCBI Gene ID up to 2147483647.`,
    );
    expect(mockClient.searchAssaysByTarget).not.toHaveBeenCalled();
  });

  it('reads an ordinary target back unchanged', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce([]);

    const result = await runToolContract(searchAssays, {
      targetType: 'genesymbol',
      targetQuery: 'EGFR',
    });

    const notice = `No assays found for "EGFR" (genesymbol). ${NO_ASSAYS_ADVICE}`;
    expect(readTrailerValue(textOf(result), 'targetQuery')).toBe('EGFR');
    expect(structuredOf(result).notice).toBe(notice);
    expect(readBlockquotes(textOf(result))).toEqual([notice]);
  });

  // #88: format() renders no caller text, so the trailer's echo and notice are the only sites.
  it.each([
    ['entity text', '&amp; &#42; &lt;'],
    ['backticks', 'drop `code` here'],
    ['trailing backslash', 'abc\\'],
    ['SMILES bracket atom', 'C[C@@H](C(=O)O)N'],
    ['underscore emphasis', '_x_'],
    ['link', '[l](https://x.test)'],
    ['CRLF setext heading', 'x\r\n==='],
  ])('reads a targetQuery holding %s back on both trailer lines (#88)', async (_l, value) => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce([]);

    const result = await runToolContract(searchAssays, {
      targetType: 'proteinname',
      targetQuery: value,
    });

    const { targetQuery, notice } = structuredOf(result);
    expect(targetQuery).toBe(value);
    const text = textOf(result);
    expect(readTrailerValue(text, 'targetQuery')).toBe(value.replace(/\r\n?/g, '\n'));
    expect(readBlockquotes(text)).toEqual([notice]);
    expect((result.content[0] as { text: string }).text).toBe('No assays returned.');
  });
});

describe('searchAssays Greek letters in a protein name (#129)', () => {
  // PubChem lists 1,596 assays for proteinname "beta-lactamase" and none for "β-lactamase"
  // (2026-12-14).
  const searchName = (targetQuery: string, extra: Record<string, unknown> = {}) =>
    runToolContract(searchAssays, { targetType: 'proteinname', targetQuery, ...extra });
  const textOf = (result: Awaited<ReturnType<typeof searchName>>) =>
    result.content.map((b) => (b.type === 'text' ? b.text : '')).join('\n');

  it('searches the spelled-out name once, and says so beside the query as sent', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce([584, 585]);

    const result = await searchName(' β-lactamase ');

    expect(result.structuredContent).toEqual({
      aids: [584, 585],
      targetType: 'proteinname',
      targetQuery: 'β-lactamase',
      lookedUpAs: 'beta-lactamase',
      totalFound: 2,
      offset: 0,
    });
    expect(mockClient.searchAssaysByTarget.mock.calls.map(([type, name]) => [type, name])).toEqual([
      ['proteinname', 'beta-lactamase'],
    ]);
    expect(readTrailerValue(textOf(result), 'targetQuery')).toBe('β-lactamase');
    expect(readTrailerValue(textOf(result), 'lookedUpAs')).toBe('beta-lactamase');
  });

  it.each([
    [
      'no assays matched',
      [],
      {},
      'No assays found for "β-x", looked up as "beta-x" (proteinname). Try a different targetType (e.g. switch from proteinname to genesymbol) or verify the identifier spelling. genesymbol takes the official gene symbol, e.g. "PTGS2" rather than "COX-2".',
    ],
    [
      'the offset is past the end',
      [1, 2, 3],
      { offset: 10 },
      'offset 10 is past the 3 AID(s) found for "β-x", looked up as "beta-x". Pass an offset below 3.',
    ],
  ])('names both spellings in the notice when %s', async (_label, aids, extra, notice) => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce(aids);

    const result = await searchName('β-x', extra);

    expect(result.structuredContent).toMatchObject({ lookedUpAs: 'beta-x', notice });
    expect(readBlockquotes(textOf(result))).toEqual([notice]);
    expect(mockClient.searchAssaysByTarget).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['proteinname', 'beta-lactamase', 'beta-lactamase'],
    ['genesymbol', 'PPARγ', 'PPARγ'],
    ['proteinaccession', 'p00533β', 'P00533Β'],
  ] as const)('sends a %s of %s as before, with no lookedUpAs', async (targetType, query, sent) => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce([1]);

    const result = await runToolContract(searchAssays, { targetType, targetQuery: query });

    expect(result.structuredContent).toEqual({
      aids: [1],
      targetType,
      targetQuery: sent,
      totalFound: 1,
      offset: 0,
    });
    expect(mockClient.searchAssaysByTarget.mock.calls[0]?.slice(0, 2)).toEqual([targetType, sent]);
    expect(textOf(result)).not.toContain('lookedUpAs');
  });
});

describe('searchAssays rejected target query, through the real client (#81)', () => {
  type ErrorEnvelope = {
    code: number;
    data?: { reason?: string; fault?: string; recovery?: { hint?: string } };
  };
  const fetchMock = vi.fn<typeof fetch>();
  const html400 = () =>
    new Response('<!DOCTYPE html><title>400 Bad Request</title>', {
      status: 400,
      headers: { 'Content-Type': 'text/html' },
    });
  const recovery = searchAssays.errors?.find((e) => e.reason === 'target_query_rejected')?.recovery;

  beforeEach(async () => {
    // The module-wide client mock stands in for getPubChemClient; route its one method to a
    // real client so the 400 mapping under test runs, against a fetch stub where every request
    // lands in fetchMock.mock.calls.
    const { PubChemClient } = await vi.importActual<
      typeof import('@/services/pubchem/pubchem-client.js')
    >('@/services/pubchem/pubchem-client.js');
    const real = new PubChemClient();
    mockClient.searchAssaysByTarget.mockImplementation(
      (type: string, query: string, signal?: AbortSignal) =>
        real.searchAssaysByTarget(type, query, signal),
    );
    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new Error('unmocked fetch'));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('declares target_query_rejected as a service-thrown ValidationError', () => {
    expect(searchAssays.errors).toContainEqual(
      expect.objectContaining({
        reason: 'target_query_rejected',
        code: JsonRpcErrorCode.ValidationError,
        thrownBy: 'service',
      }),
    );
  });

  it.each([
    ['a line feed', 'EG\nFR'],
    ['a carriage return', 'EG\rFR'],
    ['a DEL', 'EG\u007FFR'],
  ])(
    'fails a genesymbol carrying %s, answered with HTTP 400, as target_query_rejected with the declared recovery',
    async (_label, targetQuery) => {
      fetchMock.mockImplementation(async () => html400());

      const result = await runToolContract(searchAssays, { targetType: 'genesymbol', targetQuery });

      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as { error: ErrorEnvelope };
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data?.reason).toBe('target_query_rejected');
      expect(error.data?.recovery?.hint).toMatch(/line breaks and other control characters/);
      expect(error.data?.recovery?.hint).toBe(recovery);
      expect(error.data).not.toHaveProperty('fault');
      const text = result.content
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
      expect(text).toContain('target_query_rejected');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('carries the fault PubChem stated on the 400', async () => {
    fetchMock.mockImplementation(async () =>
      Response.json(
        { Fault: { Code: 'PUGREST.BadRequest', Message: 'Unable to parse the input' } },
        { status: 400 },
      ),
    );

    const result = await runToolContract(searchAssays, {
      targetType: 'proteinname',
      targetQuery: 'Epidermal growth\nfactor receptor',
    });

    const { error } = result.structuredContent as { error: ErrorEnvelope };
    expect(error.data?.reason).toBe('target_query_rejected');
    expect(error.data?.fault).toBe('PUGREST.BadRequest: Unable to parse the input');
  });

  it.each([
    ['a NUL (HTML 404)', 'EG\u0000FR', () => new Response('404: Not Found', { status: 404 })],
    [
      'a tab (PUG-REST 404)',
      'EG\tFR',
      () =>
        Response.json({ Fault: { Code: 'PUGREST.NotFound', Message: 'No data' } }, { status: 404 }),
    ],
  ])('keeps a genesymbol carrying %s a "No assays found" success', async (_l, query, respond) => {
    fetchMock.mockImplementation(async () => respond());

    const result = await runToolContract(searchAssays, {
      targetType: 'genesymbol',
      targetQuery: query,
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as { aids: number[]; notice?: string };
    expect(structured.aids).toEqual([]);
    expect(structured.notice).toMatch(/^No assays found for /);
  });

  it('still returns AIDs for EGFR', async () => {
    fetchMock.mockImplementation(async () =>
      Response.json({ IdentifierList: { AID: [1000, 2000] } }),
    );

    const result = await runToolContract(searchAssays, {
      targetType: 'genesymbol',
      targetQuery: 'EGFR',
    });

    expect((result.structuredContent as { aids: number[] }).aids).toEqual([1000, 2000]);
  });

  it('still fails a non-numeric geneid as invalid_geneid_query before any request', async () => {
    const result = await runToolContract(searchAssays, {
      targetType: 'geneid',
      targetQuery: '19\n56',
    });

    const { error } = result.structuredContent as { error: ErrorEnvelope };
    expect(error.data?.reason).toBe('invalid_geneid_query');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('searchAssays assayType filter (#113)', () => {
  type Result = Awaited<ReturnType<typeof runToolContract>>;
  type Structured = {
    aids: number[];
    totalFound?: number;
    targetTotal?: number;
    assayTypeFilter?: string;
    nextOffset?: number;
    notice?: string;
  };
  const structuredOf = (result: Result) => result.structuredContent as Structured;
  const textOf = (result: Result) =>
    result.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
  const TARGET = [11, 12, 13, 14, 15, 16, 17, 18, 19, 20];
  const EGFR = { targetType: 'genesymbol', targetQuery: 'EGFR' } as const;

  it('pages the filtered set, and reports the target total and the filter, on both surfaces', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce(TARGET);
    mockClient.filterAssaysByType.mockResolvedValueOnce([12, 14, 16, 18]);

    const result = await runToolContract(searchAssays, {
      ...EGFR,
      assayType: ['confirmatory'],
      maxResults: 3,
    });

    expect(mockClient.filterAssaysByType).toHaveBeenCalledWith(
      TARGET,
      ['confirmatory'],
      expect.any(AbortSignal),
    );
    expect(structuredOf(result)).toMatchObject({
      aids: [12, 14, 16],
      totalFound: 4,
      targetTotal: 10,
      assayTypeFilter: 'confirmatory',
      nextOffset: 3,
    });
    const text = textOf(result);
    expect((result.content[0] as { text: string }).text).toBe('AIDs: 12, 14, 16');
    expect(readTrailerValue(text, 'totalFound')).toBe('4');
    expect(readTrailerValue(text, 'targetTotal')).toBe('10');
    expect(readTrailerValue(text, 'assayTypeFilter')).toBe('confirmatory');
    expect(readTrailerValue(text, 'nextOffset')).toBe('3');
  });

  it('walks the filtered set page by page without repeating or skipping an AID', async () => {
    const kept = [12, 14, 16, 18, 20];
    const seen: number[] = [];
    for (let offset = 0; offset < kept.length; offset += 2) {
      mockClient.searchAssaysByTarget.mockResolvedValueOnce(TARGET);
      mockClient.filterAssaysByType.mockResolvedValueOnce(kept);
      const result = await runToolContract(searchAssays, {
        ...EGFR,
        assayType: ['screening'],
        offset,
        maxResults: 2,
      });
      seen.push(...structuredOf(result).aids);
      expect(structuredOf(result).nextOffset).toBe(
        offset + 2 < kept.length ? offset + 2 : undefined,
      );
    }

    expect(seen).toEqual(kept);
  });

  it('passes each assayType once and echoes them comma-joined', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce(TARGET);
    mockClient.filterAssaysByType.mockResolvedValueOnce([12]);

    const result = await runToolContract(searchAssays, {
      ...EGFR,
      assayType: ['confirmatory', 'doseresponse', 'confirmatory'],
    });

    expect(mockClient.filterAssaysByType).toHaveBeenCalledWith(
      TARGET,
      ['confirmatory', 'doseresponse'],
      expect.any(AbortSignal),
    );
    expect(structuredOf(result).assayTypeFilter).toBe('confirmatory, doseresponse');
    expect(readTrailerValue(textOf(result), 'assayTypeFilter')).toBe('confirmatory, doseresponse');
  });

  it("waits on the type lists under the call's own signal", async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce(TARGET);
    mockClient.filterAssaysByType.mockResolvedValueOnce([12]);
    const ctx = createMockContext({ errors: searchAssays.errors });

    await searchAssays.handler(searchAssays.input.parse({ ...EGFR, assayType: ['summary'] }), ctx);

    // Identity, not equality: two AbortSignals compare deep-equal.
    expect(mockClient.filterAssaysByType.mock.calls[0]?.[2]).toBe(ctx.signal);
  });

  it("names the target's total and the filter when none of its assays is of a selected type", async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce(TARGET);
    mockClient.filterAssaysByType.mockResolvedValueOnce([]);

    const result = await runToolContract(searchAssays, {
      targetType: 'genesymbol',
      targetQuery: 'USP2',
      assayType: ['screening', 'summary'],
    });

    const notice =
      'None of the 10 AID(s) found for "USP2" (genesymbol) has an assayType of "screening, summary" (an assay with no recorded method, or method "other", has none). Widen or omit assayType to see them.';
    expect(structuredOf(result)).toMatchObject({
      aids: [],
      totalFound: 0,
      targetTotal: 10,
      assayTypeFilter: 'screening, summary',
      notice,
    });
    expect(structuredOf(result).nextOffset).toBeUndefined();
    expect(readBlockquotes(textOf(result))).toEqual([notice]);
    expect((result.content[0] as { text: string }).text).toBe('No assays returned.');
  });

  it('keeps and cuts the caller text in both assayType notices (#74)', async () => {
    const hostile = 'zzqq `code` ~~x~~ **b**\n# INJECTED';
    mockClient.searchAssaysByTarget.mockResolvedValueOnce(TARGET);
    mockClient.filterAssaysByType.mockResolvedValueOnce([]);
    const empty = await runToolContract(searchAssays, {
      targetType: 'proteinname',
      targetQuery: hostile,
      assayType: ['summary'],
    });
    const notice = structuredOf(empty).notice;
    expect(notice).toContain(`found for "${hostile}" (proteinname) has an assayType`);
    expect(readBlockquotes(textOf(empty))).toEqual([notice]);
    expect(readCommonMark(textOf(empty))).not.toContain('⟨heading_open⟩');

    mockClient.searchAssaysByTarget.mockResolvedValueOnce(TARGET);
    mockClient.filterAssaysByType.mockResolvedValueOnce([12]);
    const past = await runToolContract(searchAssays, {
      targetType: 'proteinname',
      targetQuery: 'x'.repeat(500),
      assayType: ['summary'],
      offset: 5,
    });
    expect(structuredOf(past).notice).toBe(
      `offset 5 is past the 1 AID(s) of assayType "summary" found for "${'x'.repeat(100)}…". Pass an offset below 1.`,
    );
  });

  it('keeps the no-assays notice, and reads no type list, for a target with no AIDs', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce([]);

    const result = await runToolContract(searchAssays, {
      targetType: 'genesymbol',
      targetQuery: 'NOTAGENE',
      assayType: ['confirmatory'],
    });

    expect(mockClient.filterAssaysByType).not.toHaveBeenCalled();
    expect(structuredOf(result)).toMatchObject({
      aids: [],
      totalFound: 0,
      targetTotal: 0,
      assayTypeFilter: 'confirmatory',
    });
    expect(structuredOf(result).notice).toMatch(
      /^No assays found for "NOTAGENE" \(genesymbol\)\. Try a different targetType/,
    );
  });

  it('says an offset past the filtered set is past it, naming the filter', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce(TARGET);
    mockClient.filterAssaysByType.mockResolvedValueOnce([12, 14, 16, 18]);

    // The target has 10 AIDs, so offset 4 is past only the filtered set.
    const result = await runToolContract(searchAssays, {
      ...EGFR,
      assayType: ['confirmatory'],
      offset: 4,
    });

    const notice =
      'offset 4 is past the 4 AID(s) of assayType "confirmatory" found for "EGFR". Pass an offset below 4.';
    expect(structuredOf(result)).toMatchObject({
      aids: [],
      totalFound: 4,
      targetTotal: 10,
      notice,
    });
    expect(readBlockquotes(textOf(result))).toEqual([notice]);
  });

  it('without assayType, reads no type list and reports neither targetTotal nor assayTypeFilter', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce(TARGET);

    const result = await runToolContract(searchAssays, { ...EGFR, maxResults: 3 });

    expect(mockClient.filterAssaysByType).not.toHaveBeenCalled();
    const structured = structuredOf(result);
    expect(structured).toMatchObject({ aids: [11, 12, 13], totalFound: 10, nextOffset: 3 });
    expect(structured).not.toHaveProperty('targetTotal');
    expect(structured).not.toHaveProperty('assayTypeFilter');
    expect(readTrailerValue(textOf(result), 'targetTotal')).toBeUndefined();
  });

  it('fails the call when a type list cannot be read', async () => {
    mockClient.searchAssaysByTarget.mockResolvedValueOnce(TARGET);
    mockClient.filterAssaysByType.mockRejectedValueOnce(
      serviceUnavailable('PubChem sent a response that could not be read. Retry shortly.'),
    );

    const result = await runToolContract(searchAssays, { ...EGFR, assayType: ['summary'] });

    expect(result.isError).toBe(true);
    expect((result.structuredContent as { error: { code: number } }).error.code).toBe(
      JsonRpcErrorCode.ServiceUnavailable,
    );
  });

  it.each<[string, unknown]>([
    ['"other"', ['other']],
    ['"cellbased"', ['cellbased']],
    ['an empty list', []],
  ])('rejects assayType %s', (_label, assayType) => {
    expect(searchAssays.input.safeParse({ ...EGFR, assayType }).success).toBe(false);
  });

  it('accepts each of the four types', () => {
    const assayType = ['confirmatory', 'screening', 'summary', 'doseresponse'];
    expect(searchAssays.input.parse({ ...EGFR, assayType }).assayType).toEqual(assayType);
  });
});

describe('searchAssays assayType, through the real client (#113)', () => {
  const fetchMock = vi.fn<typeof fetch>();
  const PUG = 'https://pubchem.ncbi.nlm.nih.gov/rest/pug';

  /** Answers each URL in `routes`; any other request fails the test. */
  const serve = (routes: Record<string, () => Response>) =>
    fetchMock.mockImplementation(async (input) => {
      const respond = routes[String(input)];
      if (!respond) throw new Error(`unexpected request ${String(input)}`);
      return respond();
    });
  const aidList = (aids: number[]) => () => Response.json({ IdentifierList: { AID: aids } });
  const urls = () => fetchMock.mock.calls.map(([input]) => String(input));

  beforeEach(async () => {
    // Route the module-wide mock's methods to one real client, so the type-list cache, the
    // intersection, and the request path under test all run against the fetch stub.
    const { PubChemClient } = await vi.importActual<
      typeof import('@/services/pubchem/pubchem-client.js')
    >('@/services/pubchem/pubchem-client.js');
    const real = new PubChemClient();
    mockClient.searchAssaysByTarget.mockImplementation(
      (type: string, query: string, signal?: AbortSignal) =>
        real.searchAssaysByTarget(type, query, signal),
    );
    mockClient.filterAssaysByType.mockImplementation(
      (
        aids: number[],
        types: Parameters<typeof real.filterAssaysByType>[1],
        signal?: AbortSignal,
      ) => real.filterAssaysByType(aids, types, signal),
    );
    fetchMock.mockReset();
    fetchMock.mockRejectedValue(new Error('unmocked fetch'));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps the target's order across two unsorted type lists, reads each once, and a warm call reads none", async () => {
    serve({
      [`${PUG}/assay/target/genesymbol/EGFR/aids/JSON`]: aidList([50, 7, 31, 2, 99]),
      [`${PUG}/assay/type/confirmatory/aids/JSON`]: aidList([99, 2, 400]),
      [`${PUG}/assay/type/screening/aids/JSON`]: aidList([31]),
    });
    const call = {
      targetType: 'genesymbol' as const,
      targetQuery: 'EGFR',
      assayType: ['confirmatory' as const, 'screening' as const],
    };

    const kept = { aids: [31, 2, 99], totalFound: 3, targetTotal: 5 };

    const cold = await runToolContract(searchAssays, call);
    expect(cold.structuredContent).toMatchObject(kept);
    expect(urls()).toHaveLength(3);

    const warm = await runToolContract(searchAssays, call);
    expect(warm.structuredContent).toMatchObject(kept);
    expect(urls().slice(3)).toEqual([`${PUG}/assay/target/genesymbol/EGFR/aids/JSON`]);
  });

  it('without assayType, sends the target request alone, as before', async () => {
    serve({ [`${PUG}/assay/target/genesymbol/EGFR/aids/JSON`]: aidList([1000, 2000]) });

    const result = await runToolContract(searchAssays, {
      targetType: 'genesymbol',
      targetQuery: 'EGFR',
    });

    expect((result.structuredContent as { aids: number[] }).aids).toEqual([1000, 2000]);
    expect(urls()).toEqual([`${PUG}/assay/target/genesymbol/EGFR/aids/JSON`]);
  });

  it('reads no type list for a target PubChem has no assays for', async () => {
    serve({
      [`${PUG}/assay/target/genesymbol/NOTAGENE/aids/JSON`]: () =>
        Response.json(
          { Fault: { Code: 'PUGREST.NotFound', Message: 'No AIDs found for the given target(s)' } },
          { status: 404 },
        ),
    });

    const result = await runToolContract(searchAssays, {
      targetType: 'genesymbol',
      targetQuery: 'NOTAGENE',
      assayType: ['confirmatory'],
    });

    expect((result.structuredContent as { notice?: string }).notice).toMatch(
      /^No assays found for /,
    );
    expect(urls()).toEqual([`${PUG}/assay/target/genesymbol/NOTAGENE/aids/JSON`]);
  });
});

describe('searchAssays targetType description (#86)', () => {
  const text = searchAssays.input.shape.targetType.description ?? '';

  it('says genesymbol spans species', () => {
    expect(text).toMatch(/genesymbol[^.]*across species/);
  });

  it('says geneid and proteinaccession return different sets for one protein, to be unioned', () => {
    expect(text).toMatch(/"geneid" and "proteinaccession"[^.]*different/);
    expect(text).toMatch(/union/);
  });

  it('carries no assay count', () => {
    expect(text).not.toMatch(/\d{3,}/);
  });
});

describe('searchAssays format', () => {
  it('formats found assays', () => {
    const blocks = searchAssays.format!({
      aids: [1000, 2000, 3000],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('1000, 2000, 3000');
  });

  it('formats empty results', () => {
    const blocks = searchAssays.format!({
      aids: [],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('No assays returned');
  });
});

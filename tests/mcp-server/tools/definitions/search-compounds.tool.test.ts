/**
 * @fileoverview Tests for search-compounds tool.
 * @module mcp-server/tools/definitions/search-compounds.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { searchCompounds } from '@/mcp-server/tools/definitions/search-compounds.tool.js';
import { readCommonMark } from '../../../helpers/commonmark.js';
import {
  expectReadBack,
  formatBlock,
  literalRead,
  READ_BACK_FUZZ,
} from '../../../helpers/read-back.js';
import { runToolContract } from '../../../helpers/run-tool-contract.js';

const mockClient = {
  searchByName: vi.fn(),
  searchBySmiles: vi.fn(),
  searchByInchiKey: vi.fn(),
  searchByFormula: vi.fn(),
  searchByStructure: vi.fn(),
  getProperties: vi.fn(),
  getSmilesFingerprint: vi.fn(),
  getLiveStatus: vi.fn(),
  getPreferredCids: vi.fn(),
};

vi.mock('@/services/pubchem/pubchem-client.js', () => ({
  getPubChemClient: () => mockClient,
}));

beforeEach(() => {
  vi.resetAllMocks();
  // PubChem's answer for compounds that are all live (#105): each CID live, none replaced.
  mockClient.getLiveStatus.mockImplementation(
    async (cids: number[]) => new Map(cids.map((cid) => [cid, true])),
  );
  mockClient.getPreferredCids.mockResolvedValue(new Map());
});

describe('searchCompounds handler', () => {
  it('resolves identifiers by name', async () => {
    mockClient.searchByName.mockResolvedValueOnce([2244]).mockResolvedValueOnce([3672]);
    const ctx = createMockContext({ errors: searchCompounds.errors });
    const input = searchCompounds.input.parse({
      searchType: 'identifier',
      identifierType: 'name',
      identifiers: ['aspirin', 'ibuprofen'],
    });
    const result = await searchCompounds.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(enrichment.searchType).toBe('identifier');
    expect(enrichment.totalFound).toBe(2);
    expect(result.results).toHaveLength(2);
    expect(result.results[0]!).toEqual({ cid: 2244, identifier: 'aspirin', live: true });
    expect(result.results[1]!).toEqual({ cid: 3672, identifier: 'ibuprofen', live: true });
  });

  it('resolves identifiers by SMILES', async () => {
    mockClient.searchBySmiles.mockResolvedValueOnce([2244]);
    const ctx = createMockContext({ errors: searchCompounds.errors });
    const input = searchCompounds.input.parse({
      searchType: 'identifier',
      identifierType: 'smiles',
      identifiers: ['CC(=O)OC1=CC=CC=C1C(=O)O'],
    });
    await searchCompounds.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(enrichment.totalFound).toBe(1);
    expect(mockClient.searchBySmiles).toHaveBeenCalledWith(
      'CC(=O)OC1=CC=CC=C1C(=O)O',
      expect.any(AbortSignal),
    );
  });

  it('resolves identifiers by InChIKey', async () => {
    mockClient.searchByInchiKey.mockResolvedValueOnce([2244]);
    const ctx = createMockContext({ errors: searchCompounds.errors });
    const input = searchCompounds.input.parse({
      searchType: 'identifier',
      identifierType: 'inchikey',
      identifiers: ['BSYNRYMUTXBXSQ-UHFFFAOYSA-N'],
    });
    await searchCompounds.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(enrichment.totalFound).toBe(1);
    expect(mockClient.searchByInchiKey).toHaveBeenCalledWith(
      'BSYNRYMUTXBXSQ-UHFFFAOYSA-N',
      expect.any(AbortSignal),
    );
  });

  it('uppercases a lowercase InChIKey before lookup and echoes the normalized key (#67)', async () => {
    mockClient.searchByInchiKey.mockResolvedValueOnce([2244]).mockResolvedValueOnce([]);
    const ctx = createMockContext({ errors: searchCompounds.errors });
    const input = searchCompounds.input.parse({
      searchType: 'identifier',
      identifierType: 'inchikey',
      identifiers: ['bsynrymutxbxsq-uhfffaoysa-n', 'zzzzzzzzzzzzzz-uhfffaoysa-n'],
    });
    const result = await searchCompounds.handler(input, ctx);
    const text = (searchCompounds.format!(result)[0] as { text: string }).text;

    expect(mockClient.searchByInchiKey).toHaveBeenNthCalledWith(
      1,
      'BSYNRYMUTXBXSQ-UHFFFAOYSA-N',
      expect.any(AbortSignal),
    );
    expect(result.results).toEqual([
      { cid: 2244, identifier: 'BSYNRYMUTXBXSQ-UHFFFAOYSA-N', live: true },
    ]);
    expect(result.unresolvedIdentifiers).toEqual(['ZZZZZZZZZZZZZZ-UHFFFAOYSA-N']);
    expect(getEnrichment(ctx).notice).toContain('ZZZZZZZZZZZZZZ-UHFFFAOYSA-N');
    expect(text).toContain('BSYNRYMUTXBXSQ-UHFFFAOYSA-N');
  });

  it('passes name and SMILES identifiers through with their case intact (#67)', async () => {
    mockClient.searchBySmiles.mockResolvedValueOnce([241]);
    mockClient.searchByName.mockResolvedValueOnce([2244]);
    const smilesCtx = createMockContext({ errors: searchCompounds.errors });
    await searchCompounds.handler(
      searchCompounds.input.parse({
        searchType: 'identifier',
        identifierType: 'smiles',
        identifiers: ['c1ccccc1'],
      }),
      smilesCtx,
    );
    const nameCtx = createMockContext({ errors: searchCompounds.errors });
    await searchCompounds.handler(
      searchCompounds.input.parse({
        searchType: 'identifier',
        identifierType: 'name',
        identifiers: ['aspirin'],
      }),
      nameCtx,
    );

    expect(mockClient.searchBySmiles).toHaveBeenCalledWith('c1ccccc1', expect.any(AbortSignal));
    expect(mockClient.searchByName).toHaveBeenCalledWith('aspirin', expect.any(AbortSignal));
  });

  it("runs both lookups of a Greek-lettered name under the call's own signal (#129)", async () => {
    mockClient.searchByName.mockResolvedValueOnce([]).mockResolvedValueOnce([17100]);
    const ctx = createMockContext({ errors: searchCompounds.errors });
    await searchCompounds.handler(
      searchCompounds.input.parse({
        searchType: 'identifier',
        identifierType: 'name',
        identifiers: ['DL α-terpineol'],
      }),
      ctx,
    );

    const { calls } = mockClient.searchByName.mock;
    expect(calls.map(([name]) => name)).toEqual(['DL alpha-terpineol', 'DL α-terpineol']);
    for (const [, signal] of calls) expect(signal).toBe(ctx.signal);
  });

  it('searches by formula', async () => {
    mockClient.searchByFormula.mockResolvedValueOnce([5988, 79025]);
    const ctx = createMockContext({ errors: searchCompounds.errors });
    const input = searchCompounds.input.parse({
      searchType: 'formula',
      formula: 'C6H12O6',
    });
    await searchCompounds.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(enrichment.totalFound).toBe(2);
    expect(mockClient.searchByFormula).toHaveBeenCalledWith(
      'C6H12O6',
      false,
      21,
      expect.any(AbortSignal),
    );
  });

  it('passes allowOtherElements for formula search', async () => {
    mockClient.searchByFormula.mockResolvedValueOnce([1]);
    const ctx = createMockContext({ errors: searchCompounds.errors });
    const input = searchCompounds.input.parse({
      searchType: 'formula',
      formula: 'C6H12O6',
      allowOtherElements: true,
    });
    await searchCompounds.handler(input, ctx);

    expect(mockClient.searchByFormula).toHaveBeenCalledWith(
      'C6H12O6',
      true,
      21,
      expect.any(AbortSignal),
    );
  });

  it('searches by similarity', async () => {
    mockClient.searchByStructure.mockResolvedValueOnce([2244, 3672, 1983]);
    const ctx = createMockContext({ errors: searchCompounds.errors });
    const input = searchCompounds.input.parse({
      searchType: 'similarity',
      query: '2244',
      queryType: 'cid',
      threshold: 85,
    });
    await searchCompounds.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(enrichment.totalFound).toBe(3);
    expect(mockClient.searchByStructure).toHaveBeenCalledWith(
      'similarity',
      '2244',
      'cid',
      85,
      21,
      expect.any(AbortSignal),
    );
  });

  it('searches by substructure', async () => {
    mockClient.searchByStructure.mockResolvedValueOnce([100, 200]);
    const ctx = createMockContext({ errors: searchCompounds.errors });
    const input = searchCompounds.input.parse({
      searchType: 'substructure',
      query: 'c1ccccc1',
      queryType: 'smiles',
    });
    await searchCompounds.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(mockClient.searchByStructure).toHaveBeenCalledWith(
      'substructure',
      'c1ccccc1',
      'smiles',
      90,
      21,
      expect.any(AbortSignal),
    );
    expect(enrichment.totalFound).toBe(2);
  });

  it('deduplicates CIDs', async () => {
    mockClient.searchByName.mockResolvedValue([2244]);
    const ctx = createMockContext({ errors: searchCompounds.errors });
    const input = searchCompounds.input.parse({
      searchType: 'identifier',
      identifierType: 'name',
      identifiers: ['aspirin', 'acetylsalicylic acid'],
    });
    const result = await searchCompounds.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(enrichment.totalFound).toBe(1);
    expect(result.results).toHaveLength(1);
  });

  it('caps results at maxResults', async () => {
    // maxResults 2 means the client is asked for 3; a full 3 back proves more exist (#41).
    mockClient.searchByFormula.mockResolvedValueOnce([1, 2, 3]);
    const ctx = createMockContext({ errors: searchCompounds.errors });
    const input = searchCompounds.input.parse({
      searchType: 'formula',
      formula: 'H2O',
      maxResults: 2,
    });
    const result = await searchCompounds.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(mockClient.searchByFormula).toHaveBeenCalledWith(
      'H2O',
      false,
      3,
      expect.any(AbortSignal),
    );
    expect(result.results).toHaveLength(2);
    expect(enrichment.truncated).toBe(true);
  });

  it('populates notice enrichment when no results found', async () => {
    mockClient.searchByFormula.mockResolvedValueOnce([]);
    const ctx = createMockContext({ errors: searchCompounds.errors });
    const input = searchCompounds.input.parse({
      searchType: 'formula',
      formula: 'XXXXXX',
    });
    await searchCompounds.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(enrichment.notice).toBeDefined();
    expect(typeof enrichment.notice).toBe('string');
    expect(enrichment.notice).toContain('formula');
  });

  it('does not populate notice when results found', async () => {
    mockClient.searchByFormula.mockResolvedValueOnce([1, 2]);
    const ctx = createMockContext({ errors: searchCompounds.errors });
    const input = searchCompounds.input.parse({
      searchType: 'formula',
      formula: 'C6H12O6',
    });
    await searchCompounds.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(enrichment.notice).toBeUndefined();
  });

  it('hydrates results with properties', async () => {
    mockClient.searchByName.mockResolvedValueOnce([2244]);
    mockClient.getProperties.mockResolvedValueOnce([
      { CID: 2244, MolecularFormula: 'C9H8O4', MolecularWeight: 180.16 },
    ]);
    const ctx = createMockContext({ errors: searchCompounds.errors });
    const input = searchCompounds.input.parse({
      searchType: 'identifier',
      identifierType: 'name',
      identifiers: ['aspirin'],
      properties: ['MolecularFormula', 'MolecularWeight'],
    });
    const result = await searchCompounds.handler(input, ctx);

    expect(result.results[0]!.properties).toEqual({
      MolecularFormula: 'C9H8O4',
      MolecularWeight: 180.16,
    });
  });

  it('throws when identifier search missing required fields', async () => {
    const ctx = createMockContext({ errors: searchCompounds.errors });
    const input = searchCompounds.input.parse({ searchType: 'identifier' });
    await expect(searchCompounds.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'missing_identifier_args' },
    });
  });

  it('throws when formula search missing formula', async () => {
    const ctx = createMockContext({ errors: searchCompounds.errors });
    const input = searchCompounds.input.parse({ searchType: 'formula' });
    await expect(searchCompounds.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'missing_formula' },
    });
  });

  it('throws when structure search missing query', async () => {
    const ctx = createMockContext({ errors: searchCompounds.errors });
    const input = searchCompounds.input.parse({ searchType: 'similarity' });
    await expect(searchCompounds.handler(input, ctx)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: { reason: 'missing_structure_args' },
    });
  });

  it('rejects empty-string entries in identifiers from form-based clients', () => {
    expect(() =>
      searchCompounds.input.parse({
        searchType: 'identifier',
        identifierType: 'name',
        identifiers: [''],
      }),
    ).toThrow(/non-empty/);

    expect(() =>
      searchCompounds.input.parse({
        searchType: 'identifier',
        identifierType: 'name',
        identifiers: ['aspirin', '   '],
      }),
    ).toThrow(/non-empty/);
  });
});

describe('searchCompounds handler — bounded fast searches (#41)', () => {
  it('asks PubChem for one record past maxResults instead of the whole match set', async () => {
    mockClient.searchByStructure.mockResolvedValueOnce([1, 2, 3]);
    const ctx = createMockContext({ errors: searchCompounds.errors });
    const input = searchCompounds.input.parse({
      searchType: 'substructure',
      query: 'c1ccccc1C(=O)O',
      queryType: 'smiles',
      maxResults: 3,
    });
    await searchCompounds.handler(input, ctx);

    expect(mockClient.searchByStructure).toHaveBeenCalledWith(
      'substructure',
      'c1ccccc1C(=O)O',
      'smiles',
      90,
      4,
      expect.any(AbortSignal),
    );
  });

  it('reports a floor, not a total, when the bounded search comes back saturated', async () => {
    // 4 CIDs for a cap of 4 — the true match count is unknowable from this response.
    mockClient.searchByStructure.mockResolvedValueOnce([1, 2, 3, 4]);
    const ctx = createMockContext({ errors: searchCompounds.errors });
    const input = searchCompounds.input.parse({
      searchType: 'substructure',
      query: 'c1ccccc1C(=O)O',
      queryType: 'smiles',
      maxResults: 3,
    });
    const result = await searchCompounds.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(result.results.map((r) => r.cid)).toEqual([1, 2, 3]);
    expect(enrichment.totalFound).toBeUndefined();
    expect(enrichment.totalFoundAtLeast).toBe(4);
    expect(enrichment.truncated).toBe(true);
    expect(enrichment.notice).toContain('no match count');
    expect(enrichment.nextOffset).toBe(3);
  });

  it('reports an exact total when the bounded search returns fewer than the cap', async () => {
    mockClient.searchByFormula.mockResolvedValueOnce([5988, 79025, 107526]);
    const ctx = createMockContext({ errors: searchCompounds.errors });
    const input = searchCompounds.input.parse({
      searchType: 'formula',
      formula: 'C6H12O6',
      maxResults: 10,
    });
    const result = await searchCompounds.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(mockClient.searchByFormula).toHaveBeenCalledWith(
      'C6H12O6',
      false,
      11,
      expect.any(AbortSignal),
    );
    expect(result.results.map((r) => r.cid)).toEqual([5988, 79025, 107526]);
    expect(enrichment.totalFound).toBe(3);
    expect(enrichment.totalFoundAtLeast).toBeUndefined();
    expect(enrichment.truncated).toBeUndefined();
  });

  it('keeps identifier totals exact — those lookups are never bounded', async () => {
    mockClient.searchByName.mockResolvedValueOnce([2244, 3672, 1983, 5090]);
    const ctx = createMockContext({ errors: searchCompounds.errors });
    const input = searchCompounds.input.parse({
      searchType: 'identifier',
      identifierType: 'name',
      identifiers: ['aspirin'],
      maxResults: 2,
    });
    const result = await searchCompounds.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(mockClient.searchByName).toHaveBeenCalledWith('aspirin', expect.any(AbortSignal));
    expect(result.results.map((r) => r.cid)).toEqual([2244, 3672]);
    expect(enrichment.totalFound).toBe(4);
    expect(enrichment.totalFoundAtLeast).toBeUndefined();
    expect(enrichment.notice).toContain('Showing matches 1-2 of 4');
    expect(enrichment.nextOffset).toBe(2);
  });
});

describe('searchCompounds similarity scoring — a failure that is not PubChem’s (#97)', () => {
  const bug = () => new TypeError("Cannot read properties of undefined (reading 'Properties')");

  it.each<[string, Record<string, string>, () => void]>([
    [
      'the page’s fingerprint lookup',
      { query: '2244', queryType: 'cid' },
      () => mockClient.getProperties.mockRejectedValueOnce(bug()),
    ],
    [
      'the SMILES query’s fingerprint lookup',
      { query: 'CCO', queryType: 'smiles' },
      () => {
        mockClient.getProperties.mockResolvedValueOnce([]);
        mockClient.getSmilesFingerprint.mockRejectedValueOnce(bug());
      },
    ],
  ])(
    'fails the call when %s throws outside PubChem’s errors, never returning the page unscored',
    async (_label, query, arrange) => {
      mockClient.searchByStructure.mockResolvedValueOnce([2244, 3672, 1983]);
      arrange();

      const result = await runToolContract(searchCompounds, {
        searchType: 'similarity',
        threshold: 85,
        ...query,
      });

      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as { error: { code: number } };
      expect(error.code).toBe(JsonRpcErrorCode.InternalError);
      expect(result.structuredContent).not.toHaveProperty('results');
    },
  );
});

describe('searchCompounds format', () => {
  it('formats results without properties', () => {
    const blocks = searchCompounds.format!({
      results: [
        { cid: 2244, identifier: 'aspirin' },
        { cid: 3672, identifier: 'ibuprofen' },
      ],
    });
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.type).toBe('text');
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toBe('CIDs: 2244 (`aspirin`), 3672 (`ibuprofen`)');
  });

  it('formats results with properties', () => {
    const blocks = searchCompounds.format!({
      results: [{ cid: 2244, properties: { MolecularFormula: 'C9H8O4' } }],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toBe('**CID 2244**\n**Properties:**\nMolecularFormula: `C9H8O4`\n');
  });

  it('formats empty results', () => {
    const blocks = searchCompounds.format!({
      results: [],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('No results');
  });
});

describe('searchCompounds content[] reads caller and upstream values back (#88)', () => {
  type Content = {
    results: Array<{ cid: number; identifier?: string; properties?: Record<string, unknown> }>;
    unresolvedIdentifiers?: string[];
    unprocessed?: string[];
  };
  const fillers = Array.from({ length: 24 }, (_, i) => `compound-${i + 1}`);

  it.each(READ_BACK_FUZZ)('reads an identifier echo holding %s back as sent', async (_l, value) => {
    await expectReadBack(async (v) => {
      mockClient.searchByName.mockResolvedValueOnce([2244]);
      const result = await runToolContract(searchCompounds, {
        searchType: 'identifier',
        identifierType: 'name',
        identifiers: [v],
      });
      expect((result.structuredContent as Content).results).toEqual([
        { cid: 2244, identifier: v, live: true },
      ]);
      return formatBlock(result);
    }, value);
  });

  it.each(READ_BACK_FUZZ)(
    'reads an identifier echo and its lookedUpAs holding %s back as carried (#129)',
    async (_l, value) => {
      mockClient.searchByName.mockResolvedValueOnce([2244]);

      const result = await runToolContract(searchCompounds, {
        searchType: 'identifier',
        identifierType: 'name',
        identifiers: [`β${value}β`],
      });

      expect((result.structuredContent as Content).results).toEqual([
        {
          cid: 2244,
          identifier: `β${value}β`,
          lookedUpAs: `beta${value}beta`,
          live: true,
        },
      ]);
      const sent = literalRead(`β${value}β`);
      const spelled = literalRead(`beta${value}beta`);
      expect(readCommonMark(formatBlock(result))).toBe(
        /[\r\n]/.test(value)
          ? `CIDs: 2244 (live) (\n\n${sent}\n\n, looked up as\n\n${spelled}\n\n)`
          : `CIDs: 2244 (live) (${sent}, looked up as ${spelled})`,
      );
    },
  );

  it.each(READ_BACK_FUZZ)(
    'reads an identifier echo and a property value holding %s back as sent',
    async (_l, value) => {
      await expectReadBack(async (v) => {
        mockClient.searchByName.mockResolvedValueOnce([2244]);
        mockClient.getProperties.mockResolvedValueOnce([
          { CID: 2244, Title: v, MolecularWeight: 180.16 },
        ]);
        const result = await runToolContract(searchCompounds, {
          searchType: 'identifier',
          identifierType: 'name',
          identifiers: [v],
          properties: ['Title', 'MolecularWeight'],
        });
        expect((result.structuredContent as Content).results).toEqual([
          {
            cid: 2244,
            identifier: v,
            live: true,
            properties: { Title: v, MolecularWeight: 180.16 },
          },
        ]);
        return formatBlock(result);
      }, value);
    },
  );

  it.each(READ_BACK_FUZZ)(
    'reads an unresolved and an unprocessed identifier holding %s back as sent',
    async (_l, value) => {
      await expectReadBack(async (v) => {
        // The lookup drops a name's padding; the row and the lists echo it as sent.
        mockClient.searchByName.mockImplementation(async (name: string) =>
          name === v.trim() ? [] : [Number(name.split('-')[1])],
        );
        const result = await runToolContract(searchCompounds, {
          searchType: 'identifier',
          identifierType: 'name',
          identifiers: [v, ...fillers, v],
        });
        const content = result.structuredContent as Content;
        expect(content.unresolvedIdentifiers).toEqual([v]);
        expect(content.unprocessed).toEqual([v]);
        return formatBlock(result);
      }, value);
    },
  );

  it('escapes an upstream property name it renders as a label', async () => {
    const properties = { '[k](https://x.test)': 'v', _x_: 2 };
    mockClient.searchByName.mockResolvedValueOnce([2244]);
    mockClient.getProperties.mockResolvedValueOnce([{ CID: 2244, ...properties }]);

    const result = await runToolContract(searchCompounds, {
      searchType: 'identifier',
      identifierType: 'name',
      identifiers: ['aspirin'],
      properties: ['Title'],
    });

    expect((result.structuredContent as Content).results).toEqual([
      { cid: 2244, identifier: 'aspirin', live: true, properties },
    ]);
    expect(readCommonMark(formatBlock(result))).toContain(
      '⟨strong⟩Properties:⟨/strong⟩\n[k](https://x.test): ⟨code_inline:v⟩\n_x_: 2',
    );
  });
});

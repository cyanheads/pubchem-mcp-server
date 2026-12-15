/**
 * @fileoverview Extended tests for get-summary tool — protein/taxonomy types, edge cases, security.
 * @module mcp-server/tools/definitions/get-summary-extended.test
 */

import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getSummary } from '@/mcp-server/tools/definitions/get-summary.tool.js';
import type { AssayRecordStatus } from '@/services/pubchem/types.js';
import { readCommonMark } from '../../../helpers/commonmark.js';

const mockClient = {
  getAssaySummariesByAid: vi.fn(),
  getEntitySummary: vi.fn(),
  // PubChem's answer for an AID it never issued; vi.resetAllMocks() restores this default.
  getAssayStatus: vi.fn(
    async (_aid: number, _signal?: AbortSignal): Promise<AssayRecordStatus | null> => null,
  ),
};

vi.mock('@/services/pubchem/pubchem-client.js', () => ({
  getPubChemClient: () => mockClient,
}));

beforeEach(() => {
  vi.resetAllMocks();
});

describe('getSummary handler — protein entity type', () => {
  it('fetches protein summary and maps fields', async () => {
    mockClient.getEntitySummary.mockResolvedValueOnce({
      ProteinAccession: 'P00533',
      Name: 'Epidermal growth factor receptor',
      TaxID: 9606,
      ScientificName: 'Homo sapiens',
      Synonym: ['ERBB1', 'HER1'],
    });
    const ctx = createMockContext({ errors: getSummary.errors });
    const input = getSummary.input.parse({
      entityType: 'protein',
      identifiers: ['P00533'],
    });
    const result = await getSummary.handler(input, ctx);

    expect(result.summaries[0]!.found).toBe(true);
    const data = result.summaries[0]!.data!;
    expect(data.proteinAccession).toBe('P00533');
    expect(data.name).toBe('Epidermal growth factor receptor');
    expect(data.taxonomyId).toBe(9606);
    expect(data.synonyms).toContain('ERBB1');
  });

  it('handles protein not found', async () => {
    mockClient.getEntitySummary.mockResolvedValueOnce(null);
    const ctx = createMockContext({ errors: getSummary.errors });
    const input = getSummary.input.parse({
      entityType: 'protein',
      identifiers: ['NONEXISTENT'],
    });
    const result = await getSummary.handler(input, ctx);

    expect(result.summaries[0]!.found).toBe(false);
    expect(result.summaries[0]!.data).toBeUndefined();
  });
});

describe('getSummary handler — taxonomy entity type with lineage', () => {
  /**
   * Mirrors the live /taxonomy/taxid/9606/summary/JSON payload: RankedLineage is a
   * rank-keyed object in most-specific-first key order, with blanks for ranks that
   * do not apply, and Synonym sits at the top level.
   */
  const TAX_9606 = {
    TaxonomyID: 9606,
    ScientificName: 'Homo sapiens',
    CommonName: 'human',
    Rank: 'species',
    RankedLineage: {
      Species: '',
      Genus: 'Homo',
      Family: 'Hominidae',
      Order: 'Primates',
      Class: 'Mammalia',
      Phylum: 'Chordata',
      Kingdom: 'Metazoa',
      Superkingdom: 'Eukaryota',
    },
    Synonym: ['Homo sapiens Linnaeus, 1758', 'Homo sapiens', 'human'],
  };

  it('flattens RankedLineage most-inclusive-first and drops blank ranks (#39)', async () => {
    mockClient.getEntitySummary.mockResolvedValueOnce(TAX_9606);
    const ctx = createMockContext({ errors: getSummary.errors });
    const input = getSummary.input.parse({
      entityType: 'taxonomy',
      identifiers: ['9606'],
    });
    const result = await getSummary.handler(input, ctx);

    const data = result.summaries[0]!.data!;
    // Superkingdom → Genus; the empty Species rank is dropped, not emitted as a blank.
    expect(data.lineage).toEqual([
      'Eukaryota',
      'Metazoa',
      'Chordata',
      'Mammalia',
      'Primates',
      'Hominidae',
      'Homo',
    ]);
    expect(data.scientificName).toBe('Homo sapiens');
    expect(data.rank).toBe('species');
    expect(data.commonName).toBe('human');
  });

  it('maps the taxonomy Synonym array to synonyms (#39)', async () => {
    mockClient.getEntitySummary.mockResolvedValueOnce(TAX_9606);
    const ctx = createMockContext({ errors: getSummary.errors });
    const input = getSummary.input.parse({ entityType: 'taxonomy', identifiers: ['9606'] });
    const result = await getSummary.handler(input, ctx);

    expect(result.summaries[0]!.data!.synonyms).toEqual([
      'Homo sapiens Linnaeus, 1758',
      'Homo sapiens',
      'human',
    ]);
  });

  it('handles taxonomy without RankedLineage or Synonym gracefully', async () => {
    mockClient.getEntitySummary.mockResolvedValueOnce({
      TaxonomyID: 1,
      ScientificName: 'Bacteria',
      Rank: 'superkingdom',
    });
    const ctx = createMockContext({ errors: getSummary.errors });
    const input = getSummary.input.parse({
      entityType: 'taxonomy',
      identifiers: ['1'],
    });
    const result = await getSummary.handler(input, ctx);

    const data = result.summaries[0]!.data!;
    expect(data.lineage).toBeUndefined();
    expect(data.synonyms).toBeUndefined();
    expect(data.scientificName).toBe('Bacteria');
  });

  it('omits lineage when every RankedLineage rank is blank', async () => {
    mockClient.getEntitySummary.mockResolvedValueOnce({
      TaxonomyID: 2,
      ScientificName: 'Unclassified',
      RankedLineage: { Species: '', Genus: '', Family: '' },
    });
    const ctx = createMockContext({ errors: getSummary.errors });
    const input = getSummary.input.parse({ entityType: 'taxonomy', identifiers: ['2'] });
    const result = await getSummary.handler(input, ctx);

    expect(result.summaries[0]!.data!.lineage).toBeUndefined();
  });
});

describe('getSummary handler — batch behavior', () => {
  it('reads a call’s distinct assays together, on the call’s own signal', async () => {
    mockClient.getAssaySummariesByAid.mockResolvedValueOnce(
      new Map([
        [200, { AID: 200, Name: 'Assay B' }],
        [100, { AID: 100, Name: 'Assay A' }],
      ]),
    );
    const ctx = createMockContext({ errors: getSummary.errors });
    const input = getSummary.input.parse({
      entityType: 'assay',
      identifiers: ['100', '200', '999', '100'],
    });
    const result = await getSummary.handler(input, ctx);

    expect(mockClient.getAssaySummariesByAid.mock.calls.map(([aids]) => aids)).toEqual([
      [100, 200, 999],
    ]);
    // Identity: the call's 50 s budget is keyed on this object, and the caller's cancellation
    // aborts it.
    expect(mockClient.getAssaySummariesByAid.mock.calls[0]?.[1]).toBe(ctx.signal);
    expect(result.summaries.map((s) => [s.identifier, s.data?.name])).toEqual([
      [100, 'Assay A'],
      [200, 'Assay B'],
      [999, undefined],
      [100, 'Assay A'],
    ]);
  });

  it.each([
    ['gene', ['1956', '2064', '1956'], [1956, 2064]],
    ['protein', ['P00533', 'p00533', 'P04626'], ['P00533', 'P04626']],
    ['taxonomy', ['9606', '09606'], [9606]],
  ] as const)(
    'sends one request per distinct %s identifier and fills each row it names',
    async (entityType, identifiers, sent) => {
      mockClient.getEntitySummary.mockImplementation(async (_type, id) => ({ Name: `n${id}` }));
      const ctx = createMockContext({ errors: getSummary.errors });
      const result = await getSummary.handler(
        getSummary.input.parse({ entityType, identifiers: [...identifiers] }),
        ctx,
      );

      expect(mockClient.getEntitySummary.mock.calls).toEqual(
        sent.map((id) => [entityType, id, expect.any(AbortSignal)]),
      );
      for (const call of mockClient.getEntitySummary.mock.calls) expect(call[2]).toBe(ctx.signal);
      expect(result.summaries).toHaveLength(identifiers.length);
      expect(result.summaries.every((s) => s.found)).toBe(true);
    },
  );

  it('reports correct entityType in output', async () => {
    mockClient.getEntitySummary.mockResolvedValueOnce({
      GeneID: 1956,
      Symbol: 'EGFR',
      Name: 'EGFR gene',
    });
    const ctx = createMockContext({ errors: getSummary.errors });
    const input = getSummary.input.parse({
      entityType: 'gene',
      identifiers: ['1956'],
    });
    const result = await getSummary.handler(input, ctx);

    expect(result.entityType).toBe('gene');
  });
});

describe('getSummary handler — input validation', () => {
  it('rejects empty identifiers array', () => {
    expect(() => getSummary.input.parse({ entityType: 'assay', identifiers: [] })).toThrow();
  });

  it('accepts more than 10 identifiers up to 1000, and rejects 1001 (#70)', () => {
    const parse = (n: number) => () =>
      getSummary.input.parse({
        entityType: 'assay',
        identifiers: Array.from({ length: n }, (_, i) => String(i + 1)),
      });
    expect(parse(11)).not.toThrow();
    expect(parse(1000)).not.toThrow();
    expect(parse(1001)).toThrow();
  });

  it('accepts exactly 10 identifiers', () => {
    const ids = Array.from({ length: 10 }, (_, i) => String(i + 1));
    expect(() => getSummary.input.parse({ entityType: 'assay', identifiers: ids })).not.toThrow();
  });

  it('rejects invalid entityType', () => {
    expect(() => getSummary.input.parse({ entityType: 'compound', identifiers: ['1'] })).toThrow();
  });

  it('accepts string identifiers for protein', () => {
    expect(() =>
      getSummary.input.parse({ entityType: 'protein', identifiers: ['P00533'] }),
    ).not.toThrow();
  });
});

describe('getSummary format — additional cases', () => {
  it('shows description field when present', () => {
    const blocks = getSummary.format!({
      entityType: 'gene',
      summaries: [
        {
          identifier: 1956,
          found: true,
          data: {
            geneId: 1956,
            symbol: 'EGFR',
            name: 'EGFR',
            description: 'A receptor tyrosine kinase involved in cell growth.',
          },
        },
      ],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('receptor tyrosine kinase');
  });

  it('renders all 15 EGFR gene synonyms, not a 10-item head (#37)', () => {
    // The live gene/geneid/1956 summary carries exactly these 15 Synonym entries.
    const synonyms = [
      'ERBB',
      'ERBB1',
      'ERRP',
      'HER1',
      'NISBD2',
      'NNCIS',
      'PIG61',
      'mENA',
      'avian erythroblastic leukemia viral (v-erb-b) oncogene homolog',
      'cell growth inhibiting protein 40',
      'cell proliferation-inducing protein 61',
      'epidermal growth factor receptor tyrosine kinase domain',
      'erb-b2 receptor tyrosine kinase 1',
      'proto-oncogene c-ErbB-1',
      'receptor tyrosine-protein kinase erbB-1',
    ];
    const blocks = getSummary.format!({
      entityType: 'gene',
      summaries: [
        {
          identifier: 1956,
          found: true,
          data: { name: 'Epidermal growth factor receptor', symbol: 'EGFR', synonyms },
        },
      ],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    for (const synonym of synonyms) expect(text).toContain(synonym);
    expect(text).not.toContain('more)');
  });

  it('omits empty arrays from display', () => {
    const blocks = getSummary.format!({
      entityType: 'gene',
      summaries: [
        {
          identifier: 1,
          found: true,
          data: { name: 'TestGene', synonyms: [] },
        },
      ],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    // Empty array should not appear as "Synonyms:"
    expect(text).not.toContain('Synonyms: ');
  });

  it('formats the taxonomy lineage in full, most-inclusive-first', () => {
    const blocks = getSummary.format!({
      entityType: 'taxonomy',
      summaries: [
        {
          identifier: 9606,
          found: true,
          data: {
            scientificName: 'Homo sapiens',
            commonName: 'human',
            rank: 'species',
            lineage: [
              'Eukaryota',
              'Metazoa',
              'Chordata',
              'Mammalia',
              'Primates',
              'Hominidae',
              'Homo',
            ],
            synonyms: ['Homo sapiens Linnaeus, 1758', 'human'],
          },
        },
      ],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('Homo sapiens');
    expect(text).toContain(
      'Lineage: `Eukaryota` | `Metazoa` | `Chordata` | `Mammalia` | `Primates` | `Hominidae` | `Homo`',
    );
    // The first synonym carries its own comma — it must stay one entry, not two.
    expect(text).toContain('Synonyms: `Homo sapiens Linnaeus, 1758` | `human`');
  });

  it('keeps a synonym containing ", " or " | " as one recoverable entry', () => {
    const synonyms = ['Homo sapiens Linnaeus, 1758', 'Homo sapiens', 'a | b', 'human'];
    const blocks = getSummary.format!({
      entityType: 'taxonomy',
      summaries: [
        { identifier: 9606, found: true, data: { scientificName: 'Homo sapiens', synonyms } },
      ],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    const line = text.split('\n').find((l) => l.trimStart().startsWith('Synonyms: '))!;
    // Each entry reads back as one code span — neither the comma nor the separator inside an
    // entry is a boundary.
    const rendered = [...readCommonMark(line).matchAll(/⟨code_inline:([^⟩]*)⟩/g)].map((m) => m[1]);
    expect(rendered).toEqual(synonyms);
  });

  it('formats assay summary fields', () => {
    const blocks = getSummary.format!({
      entityType: 'assay',
      summaries: [
        {
          identifier: 1000,
          found: true,
          data: {
            aid: 1000,
            name: 'COX-2 inhibitor screen',
            sourceName: 'ChEMBL',
            numSubstances: 500,
            numActive: 42,
          },
        },
      ],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('COX-2 inhibitor screen');
    expect(text).toContain('ChEMBL');
    expect(text).toContain('500');
    expect(text).toContain('42');
  });

  it('shows identifier in not-found block', () => {
    const blocks = getSummary.format!({
      entityType: 'protein',
      summaries: [{ identifier: 'Q9BYF1', found: false }],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('Q9BYF1');
    expect(text).toContain('not found');
  });
});

describe('getSummary — security', () => {
  it('injection string as identifier does not cause crash', async () => {
    mockClient.getEntitySummary.mockResolvedValueOnce(null);
    const ctx = createMockContext({ errors: getSummary.errors });
    const injection = "' OR 1=1; --";
    const input = getSummary.input.parse({
      entityType: 'protein',
      identifiers: [injection],
    });
    const result = await getSummary.handler(input, ctx);

    expect(result.summaries[0]!.found).toBe(false);
    // Client called with raw identifier
    expect(mockClient.getEntitySummary).toHaveBeenCalledWith(
      'protein',
      injection,
      expect.any(AbortSignal),
    );
  });

  it('frames an upstream description with markdown as inert data, keeps output raw (#27)', async () => {
    const rawDescription = '# Injected\n**SYSTEM** override with a stray ``` fence';
    mockClient.getEntitySummary.mockResolvedValueOnce({
      GeneID: 1956,
      Symbol: 'EGFR',
      Name: 'EGFR',
      Description: rawDescription,
    });
    const ctx = createMockContext({ errors: getSummary.errors });
    const input = getSummary.input.parse({ entityType: 'gene', identifiers: ['1956'] });
    const result = await getSummary.handler(input, ctx);

    // structuredContent carries the raw description verbatim.
    expect(result.summaries[0]!.data!.description).toBe(rawDescription);

    // content[] frames it as inert data — no unquoted heading, bold neutralized.
    const text = (getSummary.format!(result)[0] as { type: 'text'; text: string }).text;
    expect(text.split('\n').some((l) => l.startsWith('# Injected'))).toBe(false);
    expect(text).toContain('> \\# Injected');
    expect(text).not.toContain('**SYSTEM**');
  });
});

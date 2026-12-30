/**
 * @fileoverview Tests for get-bioactivity tool.
 * @module mcp-server/tools/definitions/get-bioactivity.test
 */

import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getBioactivity } from '@/mcp-server/tools/definitions/get-bioactivity.tool.js';
import type { AssaySummary, BioactivityRow } from '@/services/pubchem/types.js';
import { readCommonMark } from '../../../helpers/commonmark.js';
import { formatBlock, ONE_LINE_FUZZ, READ_BACK_FUZZ } from '../../../helpers/read-back.js';
import { runToolContract } from '../../../helpers/run-tool-contract.js';

const mockClient = {
  getAssaySummary: vi.fn(),
};

/** An assay summary whose table pairs no identifiers. */
const summary = (rows: BioactivityRow[]): AssaySummary => ({ rows, targetGroups: [] });

vi.mock('@/services/pubchem/pubchem-client.js', () => ({
  getPubChemClient: () => mockClient,
}));

beforeEach(() => {
  vi.resetAllMocks();
});

const newCtx = () => createMockContext({ errors: getBioactivity.errors });

const activeRow: BioactivityRow = {
  aid: 1000,
  assayName: 'COX-2 inhibition',
  outcome: 'Active',
  targetAccession: 'P35354',
  targetGeneId: 5743,
  activityValues: [{ name: 'IC50', value: 0.35, unit: 'uM' }],
};

const inactiveRow: BioactivityRow = {
  aid: 2000,
  assayName: 'hERG binding',
  outcome: 'Inactive',
  activityValues: [],
};

const inconclusiveRow: BioactivityRow = {
  aid: 3000,
  assayName: 'Cytotoxicity',
  outcome: 'Inconclusive',
  activityValues: [],
};

describe('getBioactivity handler', () => {
  it('returns all assay results by default', async () => {
    mockClient.getAssaySummary.mockResolvedValueOnce(
      summary([activeRow, inactiveRow, inconclusiveRow]),
    );
    const ctx = newCtx();
    const input = getBioactivity.input.parse({ cid: 2244 });
    const result = await getBioactivity.handler(input, ctx);

    expect(result.cid).toBe(2244);
    expect(result.totalAssays).toBe(3);
    expect(result.activeCount).toBe(1);
    expect(result.inactiveCount).toBe(1);
    expect(result.results).toHaveLength(3);
  });

  it('filters to active only', async () => {
    mockClient.getAssaySummary.mockResolvedValueOnce(
      summary([activeRow, inactiveRow, inconclusiveRow]),
    );
    const ctx = newCtx();
    const input = getBioactivity.input.parse({ cid: 2244, outcomeFilter: 'active' });
    const result = await getBioactivity.handler(input, ctx);

    expect(result.results).toHaveLength(1);
    expect(result.results[0]!.outcome).toBe('Active');
    expect(result.totalAssays).toBe(3);
  });

  it('filters to inactive only', async () => {
    mockClient.getAssaySummary.mockResolvedValueOnce(summary([activeRow, inactiveRow]));
    const ctx = newCtx();
    const input = getBioactivity.input.parse({ cid: 2244, outcomeFilter: 'inactive' });
    const result = await getBioactivity.handler(input, ctx);

    expect(result.results).toHaveLength(1);
    expect(result.results[0]!.outcome).toBe('Inactive');
  });

  it('caps results at maxResults', async () => {
    const manyRows = Array.from({ length: 50 }, (_, i) => ({
      ...activeRow,
      aid: i + 1,
    }));
    mockClient.getAssaySummary.mockResolvedValueOnce(summary(manyRows));
    const ctx = newCtx();
    const input = getBioactivity.input.parse({ cid: 2244, maxResults: 5 });
    const result = await getBioactivity.handler(input, ctx);

    expect(result.totalAssays).toBe(50);
    expect(result.results).toHaveLength(5);
  });

  it('handles compound with no assay data', async () => {
    mockClient.getAssaySummary.mockResolvedValueOnce(summary([]));
    const ctx = newCtx();
    const input = getBioactivity.input.parse({ cid: 999 });
    const result = await getBioactivity.handler(input, ctx);

    expect(result.totalAssays).toBe(0);
    expect(result.activeCount).toBe(0);
    expect(result.inactiveCount).toBe(0);
    expect(result.results).toEqual([]);
  });
});

describe('getBioactivity handler — enrichment', () => {
  it('echoes outcomeFilter and the filtered/returned cap boundary', async () => {
    const manyRows = Array.from({ length: 30 }, (_, i) => ({ ...activeRow, aid: i + 1 }));
    mockClient.getAssaySummary.mockResolvedValueOnce(summary(manyRows));
    const ctx = newCtx();
    const input = getBioactivity.input.parse({
      cid: 2244,
      outcomeFilter: 'active',
      maxResults: 10,
    });
    await getBioactivity.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(enrichment.outcomeFilter).toBe('active');
    expect(enrichment.filteredCount).toBe(30);
    expect(enrichment.returnedCount).toBe(10);
    expect(enrichment.offset).toBe(0);
    expect(enrichment.nextOffset).toBe(10);
    expect(enrichment.truncated).toBe(true);
    expect(enrichment.shown).toBe(10);
    expect(enrichment.cap).toBe(10);
  });

  it('adds a notice when the compound has no bioactivity data', async () => {
    mockClient.getAssaySummary.mockResolvedValueOnce(summary([]));
    const ctx = newCtx();
    const input = getBioactivity.input.parse({ cid: 999 });
    await getBioactivity.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(enrichment.filteredCount).toBe(0);
    expect(enrichment.returnedCount).toBe(0);
    expect(enrichment.notice).toBeDefined();
    expect(enrichment.notice).toContain('No bioactivity data');
  });

  it('adds a notice when the filter excludes every assay', async () => {
    mockClient.getAssaySummary.mockResolvedValueOnce(summary([inactiveRow, inconclusiveRow]));
    const ctx = newCtx();
    const input = getBioactivity.input.parse({ cid: 2244, outcomeFilter: 'active' });
    await getBioactivity.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(enrichment.filteredCount).toBe(0);
    expect(enrichment.notice).toBeDefined();
    expect(enrichment.notice).toContain('outcomeFilter="active"');
  });
});

describe('getBioactivity handler — offset pagination (#33)', () => {
  const page = (n: number) => Array.from({ length: n }, (_, i) => ({ ...activeRow, aid: i + 1 }));

  it('returns the slice starting at offset', async () => {
    mockClient.getAssaySummary.mockResolvedValueOnce(summary(page(30)));
    const ctx = newCtx();
    const input = getBioactivity.input.parse({ cid: 2244, offset: 10, maxResults: 5 });
    const result = await getBioactivity.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(result.results.map((r) => r.aid)).toEqual([11, 12, 13, 14, 15]);
    expect(enrichment.offset).toBe(10);
    expect(enrichment.returnedCount).toBe(5);
    expect(enrichment.filteredCount).toBe(30);
    expect(enrichment.nextOffset).toBe(15);
    expect(enrichment.notice).toContain('offset=15');
  });

  it('walks the whole filtered set without repeating or skipping a row', async () => {
    const seen: number[] = [];
    for (let offset = 0; offset < 30; offset += 12) {
      mockClient.getAssaySummary.mockResolvedValueOnce(summary(page(30)));
      const ctx = newCtx();
      const input = getBioactivity.input.parse({ cid: 2244, offset, maxResults: 12 });
      const result = await getBioactivity.handler(input, ctx);
      seen.push(...result.results.map((r) => r.aid));
    }

    expect(seen).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
  });

  it('applies offset after the outcome filter, not before', async () => {
    const rows = [inactiveRow, activeRow, inactiveRow, { ...activeRow, aid: 1001 }];
    mockClient.getAssaySummary.mockResolvedValueOnce(summary(rows));
    const ctx = newCtx();
    const input = getBioactivity.input.parse({ cid: 2244, outcomeFilter: 'active', offset: 1 });
    const result = await getBioactivity.handler(input, ctx);

    // Two Active rows survive the filter; offset 1 lands on the second of those.
    expect(result.results.map((r) => r.aid)).toEqual([1001]);
  });

  it('marks the last page as complete rather than truncated', async () => {
    mockClient.getAssaySummary.mockResolvedValueOnce(summary(page(30)));
    const ctx = newCtx();
    const input = getBioactivity.input.parse({ cid: 2244, offset: 25, maxResults: 10 });
    const result = await getBioactivity.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(result.results.map((r) => r.aid)).toEqual([26, 27, 28, 29, 30]);
    expect(enrichment.nextOffset).toBeUndefined();
    expect(enrichment.truncated).toBeUndefined();
    expect(enrichment.notice).toBeUndefined();
  });

  it('explains an offset that runs past the filtered set', async () => {
    mockClient.getAssaySummary.mockResolvedValueOnce(summary(page(3)));
    const ctx = newCtx();
    const input = getBioactivity.input.parse({ cid: 2244, offset: 50 });
    const result = await getBioactivity.handler(input, ctx);
    const enrichment = getEnrichment(ctx);

    expect(result.results).toEqual([]);
    expect(enrichment.filteredCount).toBe(3);
    expect(enrichment.returnedCount).toBe(0);
    expect(enrichment.notice).toContain('offset 50 is past the 3 assay(s)');
    expect(enrichment.truncated).toBeUndefined();
  });

  it('rejects a negative offset', () => {
    expect(() => getBioactivity.input.parse({ cid: 2244, offset: -1 })).toThrow();
  });
});

describe('getBioactivity format', () => {
  it('formats bioactivity results', () => {
    const blocks = getBioactivity.format!({
      cid: 2244,
      totalAssays: 3,
      activeCount: 1,
      inactiveCount: 1,
      results: [activeRow],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('CID 2244');
    expect(text).toContain('Total assays: 3');
    expect(text).toContain('Active: 1');
    expect(text).toContain('AID 1000');
    expect(text).toContain('COX-2 inhibition');
    expect(text).toContain('GeneID:5743');
    expect(text).toContain('IC50: 0.35 uM');
  });

  it('renders each other target under its assay with its own outcome and values (#73)', () => {
    const blocks = getBioactivity.format!({
      cid: 2244,
      totalAssays: 1,
      activeCount: 1,
      inactiveCount: 0,
      results: [
        {
          ...activeRow,
          otherTargets: [
            {
              accession: 'P05979',
              geneId: 443551,
              outcome: 'Inactive',
              activityValues: [{ name: 'IC50', value: 100, unit: 'uM' }],
            },
            { outcome: 'Inconclusive', activityValues: [] },
          ],
        },
      ],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;

    expect(text).toContain(
      '  IC50: 0.35 uM\n  Other target: GeneID:443551 — `P05979` (Inactive)\n    IC50: 100 uM\n  Other target: not identified (Inconclusive)',
    );
  });

  it('renders a record that carries no assay type or PMIDs exactly as before', () => {
    const blocks = getBioactivity.format!({
      cid: 2244,
      totalAssays: 2,
      activeCount: 1,
      inactiveCount: 1,
      results: [
        { ...activeRow, otherTargets: [{ geneId: 5742, outcome: 'Inactive', activityValues: [] }] },
        inactiveRow,
      ],
    });

    expect((blocks[0]! as { type: 'text'; text: string }).text).toBe(
      [
        '## Bioactivity — CID 2244',
        'Total assays: 2 | Active: 1 | Inactive: 1',
        '',
        '**AID 1000** — COX-2 inhibition (Active)',
        '  Target: GeneID:5743 — `P35354`',
        '  IC50: 0.35 uM',
        '  Other target: GeneID:5742 (Inactive)',
        '',
        '**AID 2000** — hERG binding (Inactive)',
        '',
      ].join('\n'),
    );
  });

  it('renders the assay type and PMIDs under the assay line, framing the upstream type (#79)', () => {
    const blocks = getBioactivity.format!({
      cid: 2244,
      totalAssays: 2,
      activeCount: 1,
      inactiveCount: 1,
      results: [
        { ...activeRow, assayType: 'Confirmatory', pmids: [21366347, 15284455] },
        { ...inactiveRow, assayType: '**Other**\nnext' },
      ],
    });

    expect((blocks[0]! as { type: 'text'; text: string }).text).toBe(
      [
        '## Bioactivity — CID 2244',
        'Total assays: 2 | Active: 1 | Inactive: 1',
        '',
        '**AID 1000** — COX-2 inhibition (Active)',
        '  Assay type: Confirmatory',
        '  PMIDs: 21366347, 15284455',
        '  Target: GeneID:5743 — `P35354`',
        '  IC50: 0.35 uM',
        '',
        '**AID 2000** — hERG binding (Inactive)',
        '  Assay type: \\*\\*Other\\*\\*\\',
        'next',
        '',
      ].join('\n'),
    );
  });

  it('renders a tagged value with the outcome of its rows, on the reported and other targets (#107)', () => {
    const blocks = getBioactivity.format!({
      cid: 2662,
      totalAssays: 1,
      activeCount: 1,
      inactiveCount: 0,
      results: [
        {
          ...activeRow,
          activityValues: [
            { name: 'AC50', value: 62.323, unit: 'uM' },
            { name: 'AC50', value: 0.000143155, unit: 'uM', outcome: 'Inactive' },
          ],
          otherTargets: [
            {
              geneId: 5742,
              outcome: 'Active',
              activityValues: [{ value: 3, outcome: 'Inconclusive' }],
            },
          ],
        },
      ],
    });

    expect((blocks[0]! as { type: 'text'; text: string }).text).toContain(
      '  AC50: 62.323 uM\n  AC50: 0.000143155 uM (Inactive)\n  Other target: GeneID:5742 (Active)\n    Value: 3 (Inconclusive)\n',
    );
  });

  it('formats empty results', () => {
    const blocks = getBioactivity.format!({
      cid: 999,
      totalAssays: 0,
      activeCount: 0,
      inactiveCount: 0,
      results: [],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('No matching assay results');
  });

  it('omits the value line entirely when activityValues is empty (#6 regression)', () => {
    // After the #6 fix, parseAssayTable filters phantom 0s so most categorical assays land here
    // with no activityValues. Format must NOT print "Value: 0 uM" for those.
    const noValueRow: BioactivityRow = {
      aid: 1195,
      assayName: 'DSSTox FDAMDD',
      outcome: 'Active',
      activityValues: [],
    };
    const blocks = getBioactivity.format!({
      cid: 2244,
      totalAssays: 1,
      activeCount: 1,
      inactiveCount: 0,
      results: [noValueRow],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('AID 1195');
    expect(text).not.toContain('Value: 0');
    expect(text).not.toContain('0 uM');
  });
});

// ── Upstream text reads back as structuredContent carries it (#88) ────

/** One multi-target assay row: `label` in every label, unit, and outcome — a value's row outcome
 * (#107) included — and `accession` on each target. */
const rowHolding = (label: string, accession: string): BioactivityRow => ({
  aid: 1000,
  assayName: label,
  assayType: label,
  outcome: label,
  targetAccession: accession,
  targetGeneId: 5743,
  activityValues: [{ name: label, value: 0.35, unit: label, outcome: label }],
  otherTargets: [
    {
      accession,
      outcome: label,
      activityValues: [{ name: label, value: 100, unit: label, outcome: label }],
    },
  ],
});

describe('getBioactivity renders upstream text as itself (#88)', () => {
  const SENTINEL = 'SENTINEL';

  /** Renders `row` and a twin holding SENTINEL where `row` holds the value, through the tool. */
  async function renderBoth(row: BioactivityRow, baseline: BioactivityRow) {
    mockClient.getAssaySummary
      .mockResolvedValueOnce(summary([baseline]))
      .mockResolvedValueOnce(summary([row]));
    const before = await runToolContract(getBioactivity, { cid: 2244 });
    const result = await runToolContract(getBioactivity, { cid: 2244 });
    expect((result.structuredContent as { results: unknown[] }).results).toEqual([row]);
    return { baselineRead: readCommonMark(formatBlock(before)), text: formatBlock(result) };
  }

  it.each(READ_BACK_FUZZ)(
    'reads %s back in every assay label, outcome, and unit, adding no construct',
    async (_label, value) => {
      const { baselineRead, text } = await renderBoth(
        rowHolding(value, 'P35354'),
        rowHolding(SENTINEL, 'P35354'),
      );

      expect(readCommonMark(text)).toBe(baselineRead.replaceAll(SENTINEL, () => value));
    },
  );

  it.each(ONE_LINE_FUZZ)(
    'renders an accession holding %s as a code span holding it verbatim',
    async (_label, value) => {
      const { baselineRead, text } = await renderBoth(
        rowHolding('IC50', value),
        rowHolding('IC50', SENTINEL),
      );

      expect(baselineRead).toContain(`⟨code_inline:${SENTINEL}⟩`);
      expect(readCommonMark(text)).toBe(baselineRead.replaceAll(SENTINEL, () => value));
      // The text a reader copies is the accession itself, no escape added.
      expect(text).toContain(value);
    },
  );

  it('fences an accession holding a line break on lines of its own', async () => {
    const value = 'x\r\n# INJECTED';
    const { text } = await renderBoth(rowHolding('IC50', value), rowHolding('IC50', SENTINEL));
    const read = readCommonMark(text);

    expect(read.split('⟨fence:x\n# INJECTED⟩')).toHaveLength(3);
    expect(read.split('⟨heading_open⟩')).toHaveLength(2);
  });
});

describe('getBioactivity target filter descriptions name sources that yield the identifier (#85)', () => {
  const describeOf = (field: 'targetGeneId' | 'targetAccession') =>
    getBioactivity.input.shape[field].description ?? '';

  it('sends a caller for Gene IDs to the interactions target partner, not to pubchem_search_assays', () => {
    const text = describeOf('targetGeneId');

    expect(text).not.toContain('pubchem_search_assays');
    expect(text).toContain('pubchem_get_compound_interactions');
    expect(text).toContain('GeneID:N');
    expect(text).toContain('targetGeneId field of a result here without a target filter');
  });

  it('sends a caller for accessions to assay summaries and the interactions partner, not to pubchem_search_assays', () => {
    const text = describeOf('targetAccession');

    expect(text).not.toContain('pubchem_search_assays');
    expect(text).toContain('pubchem_get_summary');
    expect(text).toContain('accession:X');
    expect(text).toContain('targetAccession field of a result here without a target filter');
  });
});

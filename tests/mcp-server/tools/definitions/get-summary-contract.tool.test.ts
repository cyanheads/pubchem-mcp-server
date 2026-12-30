/**
 * @fileoverview Wire-level contract tests for pubchem_get_summary identifier handling (#66):
 * comma splitting, trimming, numeric-form validation, the over-cap `unprocessed` list, and
 * the request paths PubChem receives. Runs the real handler and the real PubChemClient
 * against a stubbed `fetch` that answers the way PubChem does — a comma in the ID segment,
 * raw or `%2C`, is a list separator and returns one summary per listed ID — so a split that
 * fails to happen shows up as a dropped or misattributed row.
 * @module tests/mcp-server/tools/definitions/get-summary-contract.tool.test
 */

import type { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getSummary } from '@/mcp-server/tools/definitions/get-summary.tool.js';
import { initPubChemClient } from '@/services/pubchem/pubchem-client.js';
import { readBlockquotes, readCommonMark } from '../../../helpers/commonmark.js';
import { hangUntilAborted, track } from '../../../helpers/fake-timer-fetch.js';
import { readFixture, readJsonFixture } from '../../../helpers/fixtures.js';
import { runToolContract } from '../../../helpers/run-tool-contract.js';

const fetchMock = vi.fn<typeof fetch>();

/** Per-type route shape and the records the stub knows, keyed by canonical ID. */
const ROUTES = {
  assay: {
    segment: /^\/rest\/pug\/assay\/aid\/([^/]*)\/summary\/JSON$/,
    envelope: ['AssaySummaries', 'AssaySummary'],
    numeric: 'AID',
    missing: 'No live AIDs in the supplied AID list',
    records: new Map<string, Record<string, unknown>>([
      ['1000', { AID: 1000, Name: 'Mevalonate kinase inhibitors' }],
      ['1001', { AID: 1001, Name: 'Second assay' }],
    ]),
  },
  gene: {
    segment: /^\/rest\/pug\/gene\/geneid\/([^/]*)\/summary\/JSON$/,
    envelope: ['GeneSummaries', 'GeneSummary'],
    numeric: 'GeneID',
    missing: 'No live GeneIDs in the supplied GeneID list',
    records: new Map<string, Record<string, unknown>>([
      ['1956', { GeneID: 1956, Symbol: 'EGFR', Name: 'epidermal growth factor receptor' }],
      ['2064', { GeneID: 2064, Symbol: 'ERBB2', Name: 'erb-b2 receptor tyrosine kinase 2' }],
    ]),
  },
  taxonomy: {
    segment: /^\/rest\/pug\/taxonomy\/taxid\/([^/]*)\/summary\/JSON$/,
    envelope: ['TaxonomySummaries', 'TaxonomySummary'],
    numeric: 'TaxonomyID',
    missing: 'No live TaxonomyIDs in the supplied TaxonomyID list',
    records: new Map<string, Record<string, unknown>>([
      ['9606', { TaxonomyID: 9606, ScientificName: 'Homo sapiens' }],
      ['10090', { TaxonomyID: 10090, ScientificName: 'Mus musculus' }],
    ]),
  },
  protein: {
    segment: /^\/rest\/pug\/protein\/accession\/([^/]*)\/summary\/JSON$/,
    envelope: ['ProteinSummaries', 'ProteinSummary'],
    numeric: undefined,
    missing: 'No `summary` data found with the given ProteinAccession(s)',
    records: new Map<string, Record<string, unknown>>([
      ['P00533', { ProteinAccession: 'P00533', Name: 'Epidermal growth factor receptor' }],
      ['P04626', { ProteinAccession: 'P04626', Name: 'Receptor tyrosine-protein kinase erbB-2' }],
      ['Q9BYF1', { ProteinAccession: 'Q9BYF1', Name: 'Angiotensin-converting enzyme 2' }],
    ]),
  },
} as const;

function fault(status: number, message: string): Response {
  return Response.json({ Fault: { Code: 'PUGREST.Fault', Message: message } }, { status });
}

/** PUG View's Status record for each AID it still holds a record of: AID 369 as live PubChem
 * serves it, revoked, though PUG REST answers it "No live AIDs" like an AID never issued. */
const STATUS_RECORDS = new Map([['369', readFixture('pug-view-bioassay-status-369.json')]]);

/** PUG View's live answer for an AID it has no record of (AIDs 2, 99999999, 2147483647). */
const noStatusRecord = () =>
  Response.json(
    {
      Fault: {
        Code: 'PUGVIEW.NotFound',
        Message: 'Fail to get version.revision, make sure your AID is valid in PubChem',
      },
    },
    { status: 404 },
  );

/** Answers summary requests the way PubChem does: the ID segment is a comma list (`,` or
 * `%2C`), leading zeros resolve, a non-digit numeric piece is HTTP 400, and an all-unknown
 * list is HTTP 404. Answers an assay Status read from {@link STATUS_RECORDS}, else 404. */
const pubchemSummaries: typeof fetch = async (input) => {
  const url = new URL(String(input));
  if (url.hostname !== 'pubchem.ncbi.nlm.nih.gov') throw new Error('unmocked fetch');
  const status = /^\/rest\/pug_view\/data\/bioassay\/(\d+)\/JSON$/.exec(url.pathname);
  if (status && url.searchParams.get('heading') === 'Status') {
    const record = STATUS_RECORDS.get(status[1] ?? '');
    return record
      ? new Response(record, { headers: { 'Content-Type': 'application/json' } })
      : noStatusRecord();
  }
  for (const route of Object.values(ROUTES)) {
    const match = route.segment.exec(url.pathname);
    if (!match) continue;
    const pieces = decodeURIComponent(match[1] ?? '')
      .split(',')
      .filter((p) => p.length > 0);
    if (route.numeric && !pieces.every((p) => /^\d+$/.test(p))) {
      return fault(400, `Missing ${route.numeric} list`);
    }
    const found = pieces
      .map((p) => route.records.get(route.numeric ? String(Number(p)) : p))
      .filter((r) => r !== undefined);
    if (found.length === 0) return fault(404, route.missing);
    const [outer, inner] = route.envelope;
    return Response.json({ [outer]: { [inner]: found } });
  }
  throw new Error('unmocked fetch');
};

/** Arguments as a client puts them on the wire — numbers included — before the framework's
 * repair and the schema see them. */
const wire = (args: Record<string, unknown>) => args as z.input<typeof getSummary.input>;

type Row = { identifier: string | number; found: boolean; invalid?: boolean };
type Result = Awaited<ReturnType<typeof runToolContract>>;

function rowsOf(result: Result): Row[] {
  expect(result.isError).toBeFalsy();
  return (result.structuredContent as { summaries: Row[] }).summaries.map(
    ({ identifier, found, invalid }) =>
      invalid === undefined ? { identifier, found } : { identifier, found, invalid },
  );
}

function textOf(result: Result): string {
  return result.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

/** Pathnames of every request the stub received, in order. */
function requestedPaths(): string[] {
  return fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname);
}

/** The raw (still percent-encoded) URL of every request — `pathname` would hide nothing here,
 * but the raw string is what PubChem parses. */
function requestedUrls(): string[] {
  return fetchMock.mock.calls.map(([input]) => String(input));
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockRejectedValue(new Error('unmocked fetch'));
  vi.stubGlobal('fetch', fetchMock);
  initPubChemClient();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('pubchem_get_summary comma-joined identifiers (#66)', () => {
  it.each([
    ['assay', '1000,1001', [1000, 1001], ['/rest/pug/assay/aid/1000,1001/summary/JSON']],
    [
      'gene',
      '1956,2064',
      [1956, 2064],
      ['/rest/pug/gene/geneid/1956/summary/JSON', '/rest/pug/gene/geneid/2064/summary/JSON'],
    ],
    [
      'taxonomy',
      '9606,10090',
      [9606, 10090],
      ['/rest/pug/taxonomy/taxid/9606/summary/JSON', '/rest/pug/taxonomy/taxid/10090/summary/JSON'],
    ],
  ] as const)(
    '%s ["%s"] → one found row per piece, requestedCount 2',
    async (entityType, joined, ids, paths) => {
      fetchMock.mockImplementation(pubchemSummaries);

      const result = await runToolContract(getSummary, { entityType, identifiers: [joined] });

      expect(rowsOf(result)).toEqual(ids.map((identifier) => ({ identifier, found: true })));
      expect(result.structuredContent).toMatchObject({ requestedCount: 2, foundCount: 2 });
      // The call's assays share one request; every other type sends one per piece.
      expect(requestedPaths()).toEqual(paths);
      const text = textOf(result);
      for (const id of ids) expect(text).toContain(`**Identifier found:** ${id}\n`);
    },
  );

  it('does not attribute a found AID to a nonexistent one joined before it', async () => {
    fetchMock.mockImplementation(pubchemSummaries);

    const result = await runToolContract(getSummary, {
      entityType: 'assay',
      identifiers: ['99999999,1000'],
    });

    expect(rowsOf(result)).toEqual([
      { identifier: 99999999, found: false },
      { identifier: 1000, found: true },
    ]);
    const summaries = (
      result.structuredContent as { summaries: Array<{ data?: { aid?: number } }> }
    ).summaries;
    expect(summaries[1]?.data?.aid).toBe(1000);
    expect(summaries[0]?.data).toBeUndefined();
  });

  it('splits a comma-joined protein accession list and sends neither "," nor "%2C"', async () => {
    fetchMock.mockImplementation(pubchemSummaries);

    const result = await runToolContract(getSummary, {
      entityType: 'protein',
      identifiers: ['P00533,P04626'],
    });

    expect(rowsOf(result)).toEqual([
      { identifier: 'P00533', found: true },
      { identifier: 'P04626', found: true },
    ]);
    expect(requestedPaths()).toEqual([
      '/rest/pug/protein/accession/P00533/summary/JSON',
      '/rest/pug/protein/accession/P04626/summary/JSON',
    ]);
    for (const url of requestedUrls()) expect(url).not.toMatch(/,|%2C/i);
  });
});

describe('pubchem_get_summary numeric identifier normalization (#66)', () => {
  it.each([['1000,'], [' 1000 '], ['01000']])(
    '["%s"] → one row, identifier 1000, found',
    async (raw) => {
      fetchMock.mockImplementation(pubchemSummaries);

      const result = await runToolContract(getSummary, { entityType: 'assay', identifiers: [raw] });

      expect(rowsOf(result)).toEqual([{ identifier: 1000, found: true }]);
      expect(requestedPaths()).toEqual(['/rest/pug/assay/aid/1000/summary/JSON']);
      expect(result.structuredContent).toMatchObject({ requestedCount: 1, foundCount: 1 });
    },
  );

  it('keeps an integer identifier working through the framework repair: [1000]', async () => {
    fetchMock.mockImplementation(pubchemSummaries);

    const result = await runToolContract(
      getSummary,
      wire({ entityType: 'assay', identifiers: [1000] }),
    );

    expect(rowsOf(result)).toEqual([{ identifier: 1000, found: true }]);
    expect(requestedPaths()).toEqual(['/rest/pug/assay/aid/1000/summary/JSON']);
  });

  it.each([
    'AID1000',
    '1000 1001',
    '1000+1001',
    '1000;1001',
    '1000/1001',
    '1000?x',
    '1000#x',
    '-5',
    '0',
    '2.5',
  ])('marks "%s" invalid, names it in the notice, and sends no request for it', async (bad) => {
    fetchMock.mockImplementation(pubchemSummaries);

    const result = await runToolContract(getSummary, {
      entityType: 'assay',
      identifiers: ['1000', bad],
    });

    expect(rowsOf(result)).toEqual([
      { identifier: 1000, found: true },
      { identifier: bad, found: false, invalid: true },
    ]);
    expect(requestedPaths()).toEqual(['/rest/pug/assay/aid/1000/summary/JSON']);
    const notice = (result.structuredContent as { notice?: string }).notice ?? '';
    expect(notice).toContain(bad);
    expect(notice).toMatch(/positive integer AID/);
    const text = textOf(result);
    expect(text).toContain('invalid');
    expect(text).toContain(notice);
  });

  it('marks an all-digit piece past Number.MAX_SAFE_INTEGER invalid instead of rounding it', async () => {
    fetchMock.mockImplementation(pubchemSummaries);

    const result = await runToolContract(getSummary, {
      entityType: 'gene',
      identifiers: ['1956', '9007199254740993'],
    });

    expect(rowsOf(result)).toEqual([
      { identifier: 1956, found: true },
      { identifier: '9007199254740993', found: false, invalid: true },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('names the expected form per numeric entityType in the notice', async () => {
    fetchMock.mockImplementation(pubchemSummaries);

    const gene = await runToolContract(getSummary, {
      entityType: 'gene',
      identifiers: ['1956', 'EGFR'],
    });
    expect((gene.structuredContent as { notice?: string }).notice).toMatch(
      /"EGFR".*positive integer NCBI Gene ID/,
    );

    const taxonomy = await runToolContract(getSummary, {
      entityType: 'taxonomy',
      identifiers: ['9606', 'human'],
    });
    expect((taxonomy.structuredContent as { notice?: string }).notice).toMatch(
      /"human".*positive integer NCBI Taxonomy ID/,
    );
  });

  it.each(['assay', 'gene', 'taxonomy', 'protein'] as const)(
    '%s: a call whose pieces are all blank fails as invalid_identifier before any request',
    async (entityType) => {
      for (const identifiers of [[''], [','], [' , ,']]) {
        const result = await runToolContract(getSummary, { entityType, identifiers });

        expect(result.isError).toBe(true);
        const { error } = result.structuredContent as {
          error: { code: number; data?: { reason?: string } };
        };
        expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(error.data?.reason).toBe('invalid_identifier');
        expect(textOf(result)).toContain('invalid_identifier');
      }
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each(['assay', 'gene', 'taxonomy'] as const)(
    '%s: a call whose pieces are all malformed fails as invalid_identifier, naming them',
    async (entityType) => {
      const result = await runToolContract(getSummary, {
        entityType,
        identifiers: ['AID1000', '1000 1001'],
      });

      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as {
        error: { code: number; message: string; data?: { reason?: string } };
      };
      expect(error.data?.reason).toBe('invalid_identifier');
      expect(error.message).toContain('AID1000');
      expect(error.message).toContain('1000 1001');
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([[1000.5], [Number.MAX_SAFE_INTEGER + 2]])(
    'rejects the number %d at the schema',
    async (value) => {
      const result = await runToolContract(
        getSummary,
        wire({ entityType: 'assay', identifiers: [value] }),
      );

      expect(result.isError).toBe(true);
      const { error } = result.structuredContent as { error: { code: number } };
      expect(error.code).toBe(JsonRpcErrorCode.InvalidParams);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});

describe('pubchem_get_summary numeric identifiers above 2147483647 (#74)', () => {
  const FIRST_KNOWN = { assay: '1000', gene: '1956', taxonomy: '9606' } as const;
  const ID_FORM = {
    assay: 'positive integer AID up to 2147483647',
    gene: 'positive integer NCBI Gene ID up to 2147483647',
    taxonomy: 'positive integer NCBI Taxonomy ID up to 2147483647',
  } as const;

  it.each([
    ['assay', '4294968296'],
    ['assay', '2147483648'],
    ['gene', '4294968296'],
    ['gene', '2147483648'],
    ['taxonomy', '4294968296'],
    ['taxonomy', '2147483648'],
  ] as const)('%s: marks %s invalid and sends no request for it', async (entityType, big) => {
    fetchMock.mockImplementation(pubchemSummaries);
    const known = FIRST_KNOWN[entityType];

    const result = await runToolContract(getSummary, { entityType, identifiers: [known, big] });

    expect(rowsOf(result)).toEqual([
      { identifier: Number(known), found: true },
      { identifier: big, found: false, invalid: true },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(requestedPaths().some((p) => p.includes(big))).toBe(false);
    const notice = `Not looked up (1 invalid): "${big}" — each ${entityType} identifier must be a ${ID_FORM[entityType]}.`;
    expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
    expect(textOf(result)).toContain(notice);
  });

  it.each(['assay', 'gene', 'taxonomy'] as const)(
    '%s: still looks up 2147483647',
    async (entityType) => {
      fetchMock.mockImplementation(pubchemSummaries);

      const result = await runToolContract(getSummary, {
        entityType,
        identifiers: ['2147483647'],
      });

      expect(rowsOf(result)).toEqual([{ identifier: 2147483647, found: false }]);
      expect(requestedPaths()[0]).toContain('/2147483647/summary/JSON');
      // A missing AID also gets its one status read, which PubChem answers 404 for this AID.
      expect(requestedPaths().slice(1)).toEqual(
        entityType === 'assay' ? ['/rest/pug_view/data/bioassay/2147483647/JSON'] : [],
      );
    },
  );

  it('splits ["1000,4294968296"] into AID 1000 found and an invalid row', async () => {
    fetchMock.mockImplementation(pubchemSummaries);

    const result = await runToolContract(getSummary, {
      entityType: 'assay',
      identifiers: ['1000,4294968296'],
    });

    expect(rowsOf(result)).toEqual([
      { identifier: 1000, found: true },
      { identifier: '4294968296', found: false, invalid: true },
    ]);
    expect(requestedPaths()).toEqual(['/rest/pug/assay/aid/1000/summary/JSON']);
  });

  it.each(['assay', 'gene', 'taxonomy'] as const)(
    '%s: a call whose every piece is out of range fails as invalid_identifier, as ["abc"] does',
    async (entityType) => {
      fetchMock.mockImplementation(pubchemSummaries);

      for (const identifiers of [['4294968296'], ['2147483648, 9999999999'], ['abc']]) {
        const result = await runToolContract(getSummary, { entityType, identifiers });

        expect(result.isError).toBe(true);
        const { error } = result.structuredContent as {
          error: { code: number; message: string; data?: { reason?: string } };
        };
        expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
        expect(error.data?.reason).toBe('invalid_identifier');
        expect(error.message).toContain(`"${identifiers[0]?.split(',')[0]}"`);
      }
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
});

describe('pubchem_get_summary keeps caller text in the notice and error message (#74)', () => {
  const HOSTILE = 'x1 **b** `c`\n# INJECTED';
  const LONG = 'y'.repeat(500);

  it('keeps and cuts invalid pieces in the Not-looked-up notice, keeping each identifier as sent', async () => {
    fetchMock.mockImplementation(pubchemSummaries);

    const result = await runToolContract(getSummary, {
      entityType: 'gene',
      identifiers: ['1956', HOSTILE, LONG],
    });

    expect(rowsOf(result)).toEqual([
      { identifier: 1956, found: true },
      { identifier: HOSTILE, found: false, invalid: true },
      { identifier: LONG, found: false, invalid: true },
    ]);
    const notice = (result.structuredContent as { notice?: string }).notice;
    expect(notice).toBe(
      `Not looked up (2 invalid): "${HOSTILE}", "${'y'.repeat(100)}…" — each gene identifier must be a positive integer NCBI Gene ID up to 2147483647.`,
    );
    const text = textOf(result);
    expect(readBlockquotes(text).at(-1)).toBe(notice);
    // format() opens with its own "Gene Summaries" heading; the caller text forms none.
    expect(readCommonMark(text)).not.toMatch(/⟨heading_open⟩\n\n[^⟨]*INJECTED/);
  });

  it('keeps and cuts the pieces an invalid_identifier message names', async () => {
    const result = await runToolContract(getSummary, {
      entityType: 'taxonomy',
      identifiers: [HOSTILE, LONG],
    });

    const { error } = result.structuredContent as { error: { message: string } };
    expect(error.message).toBe(
      `No taxonomy identifier is a positive integer NCBI Taxonomy ID up to 2147483647: "${HOSTILE}", "${'y'.repeat(100)}…".`,
    );
    const read = readCommonMark(textOf(result));
    expect(read).toContain(`Error: ${error.message}`);
    expect(read).not.toContain('⟨heading_open⟩');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('pubchem_get_summary over-cap split (#66 with the per-call cap of 10)', () => {
  it('serves the first 10 pieces of a split and returns the rest as unprocessed, in input order', async () => {
    fetchMock.mockImplementation(pubchemSummaries);
    const pieces = Array.from({ length: 13 }, (_, i) => String(2000 + i));

    const result = await runToolContract(getSummary, {
      entityType: 'assay',
      identifiers: [pieces.slice(0, 7).join(','), pieces.slice(7).join(', ')],
    });

    const rows = rowsOf(result);
    expect(rows.map((r) => r.identifier)).toEqual(pieces.slice(0, 10).map(Number));
    expect(result.structuredContent).toMatchObject({
      unprocessed: ['2010', '2011', '2012'],
      requestedCount: 13,
    });
    // One summary request for the 10 served pieces; none of them is found, so each also gets its
    // one status read, and the 3 unprocessed pieces get neither.
    expect(requestedPaths()).toEqual([
      `/rest/pug/assay/aid/${pieces.slice(0, 10).join(',')}/summary/JSON`,
      ...pieces.slice(0, 10).map((aid) => `/rest/pug_view/data/bioassay/${aid}/JSON`),
    ]);
    // The cap is disclosed once, in cappedInputs (#70), in the wording every capped tool uses.
    expect(result.structuredContent).toMatchObject({
      cappedInputs: [{ input: 'identifiers', requested: 13, served: 10, unprocessed: 3 }],
    });
    const text = textOf(result);
    expect(text).toContain('`2010`, `2011`, `2012`');
    expect(text).toContain(
      'identifiers: requested 13, served 10 (the per-call cap); the remaining 3 are listed in unprocessed',
    );
  });

  it('serves exactly 10 pieces with no unprocessed list or cap notice', async () => {
    fetchMock.mockImplementation(pubchemSummaries);
    const pieces = ['1000', '1001', ...Array.from({ length: 8 }, () => '1000')];

    const result = await runToolContract(getSummary, {
      entityType: 'assay',
      identifiers: [pieces.join(',')],
    });

    expect(rowsOf(result)).toHaveLength(10);
    expect(result.structuredContent).not.toHaveProperty('unprocessed');
    expect(result.structuredContent).not.toHaveProperty('cappedInputs');
    expect((result.structuredContent as { notice?: string }).notice).toBeUndefined();
  });

  it('accepts a split of exactly 1000 pieces, returning 990 unprocessed', async () => {
    fetchMock.mockImplementation(pubchemSummaries);
    const pieces = Array.from({ length: 1000 }, (_, i) => String(3000 + i));

    const result = await runToolContract(getSummary, {
      entityType: 'assay',
      identifiers: [pieces.join(',')],
    });

    expect(rowsOf(result)).toHaveLength(10);
    expect((result.structuredContent as { unprocessed: string[] }).unprocessed).toHaveLength(990);
  });

  it('fails a split past 1000 pieces as too_many_identifiers, naming the ceiling, before any request', async () => {
    const pieces = Array.from({ length: 100_000 }, (_, i) => String(i + 1));

    const result = await runToolContract(getSummary, {
      entityType: 'assay',
      identifiers: [pieces.join(',')],
    });

    expect(result.isError).toBe(true);
    const { error } = result.structuredContent as {
      error: {
        code: number;
        message: string;
        data?: { reason?: string; recovery?: { hint?: string } };
      };
    };
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data?.reason).toBe('too_many_identifiers');
    expect(error.message).toBe(
      '100000 identifier pieces after comma splitting exceed the ceiling of 1000 per call.',
    );
    expect(error.data?.recovery?.hint).toMatch(/at most 10 identifier pieces per call/);
    const text = textOf(result);
    expect(text).toContain(error.message);
    expect(text).toContain(error.data?.recovery?.hint);
    expect(text.length).toBeLessThan(2_000);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('pubchem_get_summary invalid_identifier names a bounded list', () => {
  it('names the first 10 malformed pieces and counts the rest', async () => {
    const pieces = Array.from({ length: 25 }, (_, i) => `x${i + 1}`);

    const result = await runToolContract(getSummary, {
      entityType: 'gene',
      identifiers: [pieces.join(',')],
    });

    expect(result.isError).toBe(true);
    const { error } = result.structuredContent as {
      error: { message: string; data?: { reason?: string } };
    };
    expect(error.data?.reason).toBe('invalid_identifier');
    expect(error.message).toBe(
      `No gene identifier is a positive integer NCBI Gene ID up to 2147483647: ${pieces
        .slice(0, 10)
        .map((p) => `"${p}"`)
        .join(', ')}, and 15 more.`,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('names every piece when there are 10 or fewer', async () => {
    const result = await runToolContract(getSummary, {
      entityType: 'gene',
      identifiers: ['x1,x2'],
    });

    const { error } = result.structuredContent as { error: { message: string } };
    expect(error.message).toBe(
      'No gene identifier is a positive integer NCBI Gene ID up to 2147483647: "x1", "x2".',
    );
  });
});

describe('pubchem_get_summary protein pass-through (#66 regression)', () => {
  it.each(['P00533', 'Q9BYF1'])('["%s"] resolves unchanged', async (accession) => {
    fetchMock.mockImplementation(pubchemSummaries);

    const result = await runToolContract(getSummary, {
      entityType: 'protein',
      identifiers: [accession],
    });

    expect(rowsOf(result)).toEqual([{ identifier: accession, found: true }]);
    expect(requestedPaths()).toEqual([`/rest/pug/protein/accession/${accession}/summary/JSON`]);
  });

  it('sends a protein string with no comma trimmed and otherwise as sent', async () => {
    fetchMock.mockImplementation(pubchemSummaries);

    const result = await runToolContract(getSummary, {
      entityType: 'protein',
      identifiers: ['  NP_005219.2 '],
    });

    expect(rowsOf(result)).toEqual([{ identifier: 'NP_005219.2', found: false }]);
    expect(requestedPaths()).toEqual(['/rest/pug/protein/accession/NP_005219.2/summary/JSON']);
  });
});

describe('pubchem_get_summary frames caller text in content[]', () => {
  it('renders a not-found protein identifier as a code literal, not markdown', async () => {
    fetchMock.mockImplementation(pubchemSummaries);

    const result = await runToolContract(getSummary, {
      entityType: 'protein',
      identifiers: ['X1\n# INJECTED **BOLD**'],
    });

    expect(rowsOf(result)).toEqual([{ identifier: 'X1\n# INJECTED **BOLD**', found: false }]);
    const read = readCommonMark(textOf(result));
    expect(read).toContain(
      '⟨strong⟩Identifier not found:⟨/strong⟩\n\n⟨fence:X1\n# INJECTED **BOLD**⟩',
    );
    expect(read).not.toMatch(/⟨heading_open⟩\n\n[^⟨]*INJECTED/);
  });

  it('renders a found protein identifier as a code literal', async () => {
    fetchMock.mockImplementation(pubchemSummaries);

    const result = await runToolContract(getSummary, {
      entityType: 'protein',
      identifiers: ['P00533'],
    });

    expect(textOf(result)).toContain('**Identifier found:** `P00533`\n');
  });
});

describe('pubchem_get_summary assay record status through the real client (#106)', () => {
  const VERIFY =
    'Verify the ID type matches entityType="assay" (assay: AID, gene: Gene ID, protein: UniProt accession, taxonomy: Tax ID).';
  type StatusRow = Row & { status?: string };
  const statusRows = (result: Result) =>
    (result.structuredContent as { summaries: StatusRow[] }).summaries.map(
      ({ identifier, found, status }) =>
        status === undefined ? { identifier, found } : { identifier, found, status },
    );
  const noticeOf = (result: Result) => (result.structuredContent as { notice?: string }).notice;

  /** PubChem's summaries and Status records, with the Status read itself answered by `status`. */
  const withStatusRead =
    (status: typeof fetch): typeof fetch =>
    (input, init) =>
      new URL(String(input)).pathname.startsWith('/rest/pug_view/')
        ? status(input, init)
        : pubchemSummaries(input, init);

  it('[369, 2] → 369 found: false with status "Revoked" and its record title; 2 keeps the verify sentence (1 of 2)', async () => {
    fetchMock.mockImplementation(pubchemSummaries);

    const result = await runToolContract(getSummary, {
      entityType: 'assay',
      identifiers: ['369', '2'],
    });

    expect(result.isError).toBeFalsy();
    expect(statusRows(result)).toEqual([
      { identifier: 369, found: false, status: 'Revoked' },
      { identifier: 2, found: false },
    ]);
    // The title PUG View's Status record carries, read from the same response.
    const title = 'Literature data for small-molecule inhibitors of Avian Sarcoma Virus Src.';
    const summaries = (result.structuredContent as { summaries: Array<{ data?: unknown }> })
      .summaries;
    expect(summaries.map((s) => s.data)).toStrictEqual([{ name: title }, undefined]);
    expect(noticeOf(result)).toBe(
      `PubChem has no live assay with AID 369 (record status "Revoked", record name "${title}"). If the record name points to a biological target, search pubchem_search_assays for that target by gene symbol or protein name. 1 of 2 assay identifier(s) not found. ${VERIFY}`,
    );
    const text = textOf(result);
    expect(text).toContain(
      `**Identifier not found:** 369\n  Record status: Revoked\n  Name: ${title}\n`,
    );
    expect(readBlockquotes(text).at(-1)).toBe(noticeOf(result));
    // The summaries first, then one Status read per missing AID.
    expect(requestedUrls()).toEqual([
      'https://pubchem.ncbi.nlm.nih.gov/rest/pug/assay/aid/369,2/summary/JSON',
      'https://pubchem.ncbi.nlm.nih.gov/rest/pug_view/data/bioassay/369/JSON?heading=Status',
      'https://pubchem.ncbi.nlm.nih.gov/rest/pug_view/data/bioassay/2/JSON?heading=Status',
    ]);
  });

  it('sends no Status read for a found AID or an invalid piece', async () => {
    fetchMock.mockImplementation(pubchemSummaries);

    await runToolContract(getSummary, { entityType: 'assay', identifiers: ['1000', 'AID369'] });

    expect(requestedPaths()).toEqual(['/rest/pug/assay/aid/1000/summary/JSON']);
  });

  it('a Status read answered 503 leaves status absent, says so, and is not retried', async () => {
    fetchMock.mockImplementation(withStatusRead(async () => new Response('busy', { status: 503 })));

    const result = await runToolContract(getSummary, {
      entityType: 'assay',
      identifiers: ['369', '1000'],
    });

    expect(result.isError).toBeFalsy();
    expect(statusRows(result)).toEqual([
      { identifier: 369, found: false },
      { identifier: 1000, found: true },
    ]);
    expect(noticeOf(result)).toBe(
      `1 of 2 assay identifier(s) not found. ${VERIFY} PubChem's record status could not be read for AID 369, so it may be revoked rather than never issued.`,
    );
    expect(requestedPaths().filter((p) => p.startsWith('/rest/pug_view/'))).toHaveLength(1);
  });

  it('a Status read that never answers ends at its 8 s cap and the call answers without it', async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementation(withStatusRead(hangUntilAborted));
      let settled = false;
      const call = runToolContract(getSummary, { entityType: 'assay', identifiers: ['369'] });
      void call.then(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(7_900);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      expect(settled).toBe(true);

      // A degraded success, never the call's Timeout: the row is there without a status.
      const result = await call;
      expect(result.isError).toBeFalsy();
      expect(statusRows(result)).toEqual([{ identifier: 369, found: false }]);
      expect(noticeOf(result)).toContain(
        "PubChem's record status could not be read for AID 369, so it may be revoked rather than never issued.",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('a caller cancelling during the Status read ends the call as RequestCancelled', async () => {
    fetchMock.mockImplementation(withStatusRead(hangUntilAborted));
    const controller = new AbortController();
    let settled = false;
    const call = runToolContract(
      getSummary,
      { entityType: 'assay', identifiers: ['369'] },
      { context: { signal: controller.signal } },
    );
    void call.then(() => {
      settled = true;
    });
    // Abort once the Status read is in flight (or once the call has already answered).
    while (!settled && !requestedPaths().some((p) => p.startsWith('/rest/pug_view/'))) {
      await new Promise((r) => setImmediate(r));
    }
    controller.abort('the caller went away');

    const result = await call;
    expect(result.isError).toBe(true);
    const { error } = result.structuredContent as { error: { code: number; message: string } };
    expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
    // The client's own cancellation, rethrown — a degraded return would carry the signal's reason.
    expect(error.message).toBe('PubChem request cancelled by the caller.');
  });
});

describe('pubchem_get_summary assay batches through the real client (#120)', () => {
  const STATUS_PATH = (aid: number) => `/rest/pug_view/data/bioassay/${aid}/JSON`;

  it('reads ten AIDs in one request and keeps input order when PubChem answers in another', async () => {
    const aids = [2551, 1982, 1000, 1729, 1851, 1726, 743255, 1195, 588342, 1727];
    fetchMock.mockImplementation(async () =>
      Response.json({
        AssaySummaries: {
          AssaySummary: [...aids].reverse().map((AID) => ({ AID, Name: `Assay ${AID}` })),
        },
      }),
    );

    const result = await runToolContract(getSummary, {
      entityType: 'assay',
      identifiers: aids.map(String),
    });

    expect(requestedPaths()).toEqual([`/rest/pug/assay/aid/${aids.join(',')}/summary/JSON`]);
    const { summaries } = result.structuredContent as { summaries: unknown[] };
    expect(summaries).toEqual(
      aids.map((aid) => ({ identifier: aid, found: true, data: { aid, name: `Assay ${aid}` } })),
    );
  });

  it('sends a repeated AID once and reads each missing AID’s status once', async () => {
    fetchMock.mockImplementation(pubchemSummaries);

    await runToolContract(getSummary, {
      entityType: 'assay',
      identifiers: ['1001', '369, AID9', '1000', '1001', '369'],
    });

    expect(requestedPaths()).toEqual([
      '/rest/pug/assay/aid/1001,369,1000/summary/JSON',
      STATUS_PATH(369),
    ]);
  });

  it('reads a revoked, a live, and a never-issued AID with one summary and two status requests', async () => {
    fetchMock.mockImplementation(pubchemSummaries);

    const result = await runToolContract(getSummary, {
      entityType: 'assay',
      identifiers: ['369', '1000', '999999991'],
    });

    expect((result.structuredContent as { summaries: unknown[] }).summaries).toMatchObject([
      { identifier: 369, found: false, status: 'Revoked' },
      { identifier: 1000, found: true },
      { identifier: 999999991, found: false },
    ]);
    expect((result.structuredContent as { summaries: unknown[] }).summaries[2]).not.toHaveProperty(
      'status',
    );
    expect(requestedPaths()).toEqual([
      '/rest/pug/assay/aid/369,1000,999999991/summary/JSON',
      STATUS_PATH(369),
      STATUS_PATH(999999991),
    ]);
  });

  it('reads a 404 "No live AIDs" as every AID missing, then their statuses, with isError false', async () => {
    fetchMock.mockImplementation(pubchemSummaries);

    const result = await runToolContract(getSummary, {
      entityType: 'assay',
      identifiers: ['369', '999999991'],
    });

    expect(rowsOf(result)).toEqual([
      { identifier: 369, found: false },
      { identifier: 999999991, found: false },
    ]);
    expect((result.structuredContent as { summaries: unknown[] }).summaries).toMatchObject([
      { status: 'Revoked' },
      {},
    ]);
    expect(requestedPaths()).toEqual([
      '/rest/pug/assay/aid/369,999999991/summary/JSON',
      STATUS_PATH(369),
      STATUS_PATH(999999991),
    ]);
  });

  it('sends nothing when every served piece is invalid and the valid one is past the cap', async () => {
    const result = await runToolContract(getSummary, {
      entityType: 'assay',
      identifiers: [...Array.from({ length: 10 }, (_, i) => `x${i}`), '1000'],
    });

    expect(rowsOf(result).every((row) => row.invalid)).toBe(true);
    expect(result.structuredContent).toMatchObject({ unprocessed: ['1000'], foundCount: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('a batch PubChem fails', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const BATCH = { entityType: 'assay' as const, identifiers: ['369', '1000', '1001'] };
    const PATH = '/rest/pug/assay/aid/369,1000,1001/summary/JSON';

    it.each([
      ['503, twice', () => new Response('busy', { status: 503 }), 2, 'ServiceUnavailable'],
      ['400, once', () => fault(400, 'Invalid AID'), 1, 'InvalidParams'],
      ['404 with another fault, once', () => fault(404, 'No CID found'), 1, 'NotFound'],
      ['a 200 with no record list, twice', () => Response.json({}), 2, 'ServiceUnavailable'],
    ] as const)(
      'answered %s fails the call with no status request',
      async (_l, respond, requests, code) => {
        fetchMock.mockImplementation(async () => respond());

        const call = runToolContract(getSummary, BATCH);
        await vi.runAllTimersAsync();
        const result = await call;

        expect(result.isError).toBe(true);
        const { error } = result.structuredContent as { error: { code: number } };
        expect(error.code).toBe(JsonRpcErrorCode[code]);
        expect(requestedPaths()).toEqual(Array.from({ length: requests }, () => PATH));
      },
    );

    it('never answered fails the call as Timeout inside its 50 s budget, with no status request', async () => {
      fetchMock.mockImplementation(hangUntilAborted);

      const call = track(runToolContract(getSummary, BATCH));
      await vi.advanceTimersByTimeAsync(49_900);
      expect(call.settled).toBe(false);
      await vi.advanceTimersByTimeAsync(200);

      expect(call.value).toMatchObject({
        isError: true,
        structuredContent: { error: { code: JsonRpcErrorCode.Timeout } },
      });
      expect(requestedPaths()).toEqual([PATH, PATH]);
    });
  });

  it('fills every row of a repeated AID, in input order, around an invalid and a missing piece', async () => {
    fetchMock.mockImplementation(pubchemSummaries);

    const result = await runToolContract(getSummary, {
      entityType: 'assay',
      identifiers: ['1001', '369, AID9', '1000', '1001', '369'],
    });

    const title = 'Literature data for small-molecule inhibitors of Avian Sarcoma Virus Src.';
    const second = { identifier: 1001, found: true, data: { aid: 1001, name: 'Second assay' } };
    const revoked = { identifier: 369, found: false, status: 'Revoked', data: { name: title } };
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ requestedCount: 6, foundCount: 3 });
    expect((result.structuredContent as { summaries: unknown[] }).summaries).toStrictEqual([
      second,
      revoked,
      { identifier: 'AID9', found: false, invalid: true },
      {
        identifier: 1000,
        found: true,
        data: { aid: 1000, name: 'Mevalonate kinase inhibitors' },
      },
      second,
      revoked,
    ]);
    const foundBlock = '**Identifier found:** 1001\n  Aid: 1001\n  Name: Second assay\n';
    const revokedBlock = `**Identifier not found:** 369\n  Record status: Revoked\n  Name: ${title}\n`;
    expect((result.content[0] as { text: string }).text).toBe(
      [
        '## Assay Summaries\n',
        foundBlock,
        revokedBlock,
        '**Identifier invalid for this entityType, not looked up:** `AID9`\n',
        '**Identifier found:** 1000\n  Aid: 1000\n  Name: Mevalonate kinase inhibitors\n',
        foundBlock,
        revokedBlock,
      ].join('\n'),
    );
  });
});

describe('pubchem_get_summary assay target paging (#127)', () => {
  type Target = { accession?: string; name?: string };
  type RawTarget = { Accession?: string; Name?: string };
  type TargetRow = {
    identifier: number;
    data?: { targets?: Target[]; targetCount?: number };
  };

  /** AID 1982's 314 targets, as PubChem usually lists them. */
  const PANEL = readJsonFixture<{
    AssaySummaries: { AssaySummary: Array<{ AID: number; Target: Array<Required<RawTarget>> }> };
  }>('assay-summaries.json').AssaySummaries.AssaySummary.find((r) => r.AID === 1982)!.Target;
  /** Orders PubChem listed the same targets in across identical requests: four `Target` lists for
   * AID 1851, and the accessions of AID 1982's second. */
  const ORDERS = readJsonFixture<{ '1851': RawTarget[][]; '1982': string[] }>(
    'assay-target-orders.json',
  );
  const PANEL_REORDERED = ORDERS['1982'].map(
    (accession) => PANEL.find((t) => t.Accession === accession)!,
  );
  /** AID 1851's five targets by accession. */
  const CYP_TARGETS: Target[] = [
    { accession: 'NP_000752', name: 'cytochrome P450 1A2' },
    { accession: 'NP_000760', name: 'cytochrome P450 2C19 precursor' },
    { accession: 'NP_000762', name: 'cytochrome P450 2C9 precursor' },
    { accession: 'NP_001020332', name: 'cytochrome P450 2D6 isoform 2' },
    { accession: 'NP_059488', name: 'cytochrome P450 3A4 isoform 1' },
  ];

  /** Answers the batch with these `Target` lists by AID; an AID with none is left out. */
  const serveTargets = (lists: Record<number, RawTarget[] | undefined>) =>
    fetchMock.mockImplementation(async (input, init) => {
      const path = new URL(String(input)).pathname;
      const aids = ROUTES.assay.segment.exec(path)?.[1]?.split(',').map(Number);
      if (!aids) return pubchemSummaries(input, init);
      const AssaySummary = aids
        .filter((AID) => AID in lists)
        .map((AID) => ({
          AID,
          Name: `Assay ${AID}`,
          ...(lists[AID] && { Target: lists[AID] }),
        }));
      return AssaySummary.length > 0
        ? Response.json({ AssaySummaries: { AssaySummary } })
        : fault(404, ROUTES.assay.missing);
    });

  const read = async (identifiers: string[], targetOffset?: number) => {
    const result = await runToolContract(getSummary, {
      entityType: 'assay',
      identifiers,
      ...(targetOffset !== undefined && { targetOffset }),
    });
    expect(result.isError).toBeFalsy();
    const { summaries, notice } = result.structuredContent as {
      summaries: TargetRow[];
      notice?: string;
    };
    const lines = textOf(result).split('\n');
    return {
      summaries,
      notice,
      targetLines: lines.filter((l) => l.startsWith('  Targets')),
      text: textOf(result),
    };
  };

  it('returns every one of 314 targets once, page by page, while PubChem reorders the list between pages', async () => {
    const expected = PANEL.map((t) => ({ accession: t.Accession, name: t.Name }));
    expect(PANEL_REORDERED).not.toEqual(PANEL);

    const walked: Target[] = [];
    const pageSizes: number[] = [];
    let next: number | undefined = 0;
    for (let page = 0; next !== undefined; page += 1) {
      expect(page).toBeLessThan(13);
      serveTargets({ 1982: page % 2 === 0 ? PANEL : PANEL_REORDERED });
      const offset: number = next;
      const { summaries, notice, targetLines } = await read(['1982'], offset);
      const { targets, targetCount } = summaries[0]!.data!;

      expect(targetCount).toBe(314);
      walked.push(...targets!);
      pageSizes.push(targets!.length);
      // Both surfaces carry the same page, with how much of the list it is.
      expect(targetLines).toEqual([
        `  Targets (${targets!.length} of 314 targets): ${targets!
          .map((t) => `\`${t.accession}\` — \`${t.name}\``)
          .join(' | ')}`,
      ]);
      const pointer = /targetOffset=(\d+)/.exec(notice ?? '');
      next = pointer ? Number(pointer[1]) : undefined;
      expect(next).toBe(offset + 25 < 314 ? offset + 25 : undefined);
    }

    expect(walked).toEqual(expected);
    expect(new Set(walked.map((t) => t.accession)).size).toBe(314);
    expect(pageSizes).toEqual([...Array.from({ length: 12 }, () => 25), 14]);
  });

  it('names a cut assay, its share of the list, and the next targetOffset on both surfaces', async () => {
    serveTargets({ 1982: PANEL });

    const { notice, text } = await read(['1982']);

    expect(notice).toBe(
      'More targets remain: AID 1982 (25 of 314 targets on this page; pass targetOffset=25 to continue).',
    );
    expect(readBlockquotes(text).at(-1)).toBe(notice);
  });

  it.each(ORDERS['1851'].map((list, i) => [i + 1, list] as const))(
    'returns AID 1851’s five targets by accession from captured order %i, with no notice',
    async (_i, list) => {
      serveTargets({ 1851: list });

      const { summaries, notice, targetLines } = await read(['1851']);

      expect(summaries[0]!.data).toMatchObject({ targets: CYP_TARGETS, targetCount: 5 });
      expect(notice).toBeUndefined();
      expect(targetLines[0]).toMatch(/^ {2}Targets: `NP_000752` — `cytochrome P450 1A2` \| /);
    },
  );

  it('applies one offset to every assay: cut, complete, and past-the-end assays in one batch', async () => {
    serveTargets({
      1982: PANEL,
      1851: ORDERS['1851'][0],
      7: PANEL.slice(0, 30),
      8: PANEL.slice(0, 60),
      1000: PANEL.slice(0, 1),
      9: undefined,
    });

    const { summaries, notice, targetLines } = await read(
      ['1982', '1851', '7', '8', '1982', '1000', '9'],
      25,
    );

    expect(
      summaries.map((s) => [s.identifier, s.data?.targets?.length, s.data?.targetCount]),
    ).toEqual([
      [1982, 25, 314],
      [1851, 0, 5],
      [7, 5, 30],
      [8, 25, 60],
      [1982, 25, 314],
      [1000, 0, 1],
      [9, undefined, undefined],
    ]);
    // A repeated AID is named once; an assay PubChem lists no target for is not named.
    expect(notice).toBe(
      'More targets remain: AID 1982 (25 of 314 targets on this page; pass targetOffset=50 to continue), AID 8 (25 of 60 targets on this page; pass targetOffset=50 to continue). targetOffset 25 is past the last target of AID 1851 (5 targets), AID 1000 (1 target); a lower targetOffset returns those targets.',
    );
    expect(targetLines.map((l) => l.slice(0, l.indexOf(':')))).toEqual([
      '  Targets (25 of 314 targets)',
      '  Targets (0 of 5 targets)',
      '  Targets (5 of 30 targets)',
      '  Targets (25 of 60 targets)',
      '  Targets (25 of 314 targets)',
      '  Targets (0 of 1 targets)',
    ]);
    expect(targetLines[1]).toBe('  Targets (0 of 5 targets): none at this targetOffset');
  });

  it.each([
    [313, 1, undefined],
    [
      314,
      0,
      'targetOffset 314 is past the last target of AID 1982 (314 targets); a lower targetOffset returns those targets.',
    ],
    [
      325,
      0,
      'targetOffset 325 is past the last target of AID 1982 (314 targets); a lower targetOffset returns those targets.',
    ],
  ])('targetOffset %i of 314 → %i targets', async (offset, count, expected) => {
    serveTargets({ 1982: PANEL });

    const { summaries, notice } = await read(['1982'], offset);

    expect(summaries[0]!.data!.targets).toHaveLength(count);
    expect(summaries[0]!.data!.targetCount).toBe(314);
    expect(notice).toBe(expected);
  });

  it('pages at 26 targets and not at 25', async () => {
    serveTargets({ 1: PANEL.slice(0, 25), 2: PANEL.slice(0, 26) });

    const { summaries, notice, targetLines } = await read(['1', '2']);

    expect(summaries.map((s) => s.data?.targets?.length)).toEqual([25, 25]);
    expect(notice).toBe(
      'More targets remain: AID 2 (25 of 26 targets on this page; pass targetOffset=25 to continue).',
    );
    expect(targetLines[0]).toMatch(/^ {2}Targets: `/);
    expect(targetLines[1]).toMatch(/^ {2}Targets \(25 of 26 targets\): `/);
  });

  it('sorts by accession then name in code-unit order, an entry missing a value after those with it', async () => {
    serveTargets({
      1: [
        { Name: 'nameless accession b' },
        {},
        { Accession: 'a1', Name: 'lowercase sorts after uppercase' },
        { Accession: 'P2' },
        { Accession: 'P2', Name: 'é' },
        { Accession: 'P2', Name: 'z' },
        { Accession: 'P10', Name: '10 before 2' },
        { Name: 'nameless accession a' },
        { Accession: 'Z', Name: 'n' },
      ],
    });

    const { summaries, notice, targetLines } = await read(['1']);

    expect(summaries[0]!.data).toMatchObject({
      targets: [
        { accession: 'P10', name: '10 before 2' },
        { accession: 'P2', name: 'z' },
        { accession: 'P2', name: 'é' },
        { accession: 'P2' },
        { accession: 'Z', name: 'n' },
        { accession: 'a1', name: 'lowercase sorts after uppercase' },
        { name: 'nameless accession a' },
        { name: 'nameless accession b' },
      ],
      targetCount: 9,
    });
    expect(notice).toBeUndefined();
    expect(targetLines[0]).toMatch(/^ {2}Targets \(8 of 9 targets\): `P10`/);
  });

  it('never points at, and reads as past the end, a page holding only entries with no accession or name', async () => {
    const blank = Array.from({ length: 30 }, (_, i) => (i % 2 ? {} : { Accession: '', Name: '' }));
    const mixed = PANEL.slice(0, 25).flatMap((t, i) => [blank[i]!, t]);
    serveTargets({ 5: [...mixed, ...blank.slice(25)] });

    const first = await read(['5']);
    expect(first.summaries[0]!.data!.targetCount).toBe(55);
    expect(first.summaries[0]!.data!.targets!.map((t) => t.accession)).toEqual(
      PANEL.slice(0, 25).map((t) => t.Accession),
    );
    expect(first.notice).toBeUndefined();

    const second = await read(['5'], 25);
    expect(second.summaries[0]!.data!.targets).toEqual([]);
    expect(second.notice).toBe(
      'targetOffset 25 is past the last target of AID 5 (25 targets); a lower targetOffset returns those targets.',
    );
  });

  it.each([0, 25])(
    'at targetOffset %i, omits targets with no notice when there is none to page',
    async (offset) => {
      serveTargets({ 1: undefined, 2: [], 3: [{}, { Accession: '' }] });

      const { summaries, notice, targetLines } = await read(['1', '2', '3'], offset);

      expect(summaries.map((s) => s.data)).toStrictEqual([
        { aid: 1, name: 'Assay 1' },
        { aid: 2, name: 'Assay 2', targetCount: 0 },
        { aid: 3, name: 'Assay 3', targetCount: 2 },
      ]);
      expect(notice).toBeUndefined();
      expect(targetLines).toEqual([]);
    },
  );

  it('joins the target sentences after the invalid, revoked, and not-found ones in one notice', async () => {
    serveTargets({ 1982: PANEL, 1851: ORDERS['1851'][0] });

    const { notice, text } = await read(['1982', 'AID9', '369', '2', '1851'], 25);

    expect(notice).toBe(
      'Not looked up (1 invalid): "AID9" — each assay identifier must be a positive integer AID up to 2147483647. PubChem has no live assay with AID 369 (record status "Revoked", record name "Literature data for small-molecule inhibitors of Avian Sarcoma Virus Src."). If the record name points to a biological target, search pubchem_search_assays for that target by gene symbol or protein name. 1 of 4 assay identifier(s) not found. Verify the ID type matches entityType="assay" (assay: AID, gene: Gene ID, protein: UniProt accession, taxonomy: Tax ID). More targets remain: AID 1982 (25 of 314 targets on this page; pass targetOffset=50 to continue). targetOffset 25 is past the last target of AID 1851 (5 targets); a lower targetOffset returns those targets.',
    );
    expect(readBlockquotes(text).at(-1)).toBe(notice);
  });

  it.each([
    ['gene', '1956'],
    ['protein', 'P00533'],
    ['taxonomy', '9606'],
  ] as const)('does nothing for a %s summary', async (entityType, id) => {
    fetchMock.mockImplementation(pubchemSummaries);

    const plain = await runToolContract(getSummary, { entityType, identifiers: [id] });
    const paged = await runToolContract(getSummary, {
      entityType,
      identifiers: [id],
      targetOffset: 25,
    });

    expect(paged.structuredContent).toEqual(plain.structuredContent);
    expect(paged.content).toEqual(plain.content);
  });

  it('defaults targetOffset to 0 and rejects a negative or fractional one before any request', async () => {
    expect(getSummary.input.parse({ entityType: 'assay', identifiers: ['1'] })).toMatchObject({
      targetOffset: 0,
    });
    for (const targetOffset of [-1, 1.5]) {
      const result = await runToolContract(getSummary, {
        entityType: 'assay',
        identifiers: ['1982'],
        targetOffset,
      });
      expect(result.isError).toBe(true);
      expect((result.structuredContent as { error: { code: number } }).error.code).toBe(
        JsonRpcErrorCode.InvalidParams,
      );
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('states the page size, the order, and the offset’s reach in the field descriptions', () => {
    const { targets, targetCount } =
      getSummary.output.shape.summaries.element.shape.data.unwrap().shape;
    const offset = getSummary.input.shape.targetOffset.description;

    expect(targets.description).toMatch(/up to 25.*sorted by accession, then name.*targetOffset/);
    expect(targetCount.description).toMatch(/25 at a time with targetOffset/);
    expect(offset).toMatch(/sorted by accession, then name/);
    expect(offset).toMatch(/25 at a time/);
    expect(offset).toMatch(/applied to every assay in the call/);
    expect(offset).toMatch(/no effect on gene, protein, and taxonomy/);
  });
});

describe('pubchem_get_summary numCompounds pointer', () => {
  it('names activeOnly: false, since the assay search lists only actives by default', () => {
    const summaries = getSummary.output.shape.summaries.element.shape.data.unwrap();
    expect(summaries.shape.numCompounds.description).toMatch(
      /searchType "assay" and activeOnly: false/,
    );
  });
});

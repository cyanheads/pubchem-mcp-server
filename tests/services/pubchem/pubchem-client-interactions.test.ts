/**
 * @fileoverview Client-level tests for the interaction and 3D methods. Mocks `fetch` to
 * exercise the drug-drug SDQ mapping, the drug-food inline path, the target rollup over the
 * assay summary with its batched name lookups, and the 3D SDF / conformer endpoints.
 * @module services/pubchem/pubchem-client-interactions.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PubChemClient } from '@/services/pubchem/pubchem-client.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}
const textResponse = (body: string, status = 200, type = 'text/plain') =>
  new Response(body, { status, headers: { 'Content-Type': type } });

/** SDQ answers a `select` projection with an SDQOutputSet envelope carrying totalCount. */
const sdqResponse = (rows: Array<Record<string, unknown>>, totalCount = rows.length): Response =>
  jsonResponse({ SDQOutputSet: [{ status: { code: 0 }, totalCount, rows }] });

type AssayCell = string | number;
/** An assay summary table with the columns the target rollup reads, one row per cell tuple:
 * AID, outcome, accession, Gene ID, value (µM), activity name. */
const assayTable = (
  rows: Array<[number, string, AssayCell, AssayCell, AssayCell, AssayCell]>,
): unknown => ({
  Table: {
    Columns: {
      Column: [
        'AID',
        'Activity Outcome',
        'Target Accession',
        'Target GeneID',
        'Activity Value [uM]',
        'Activity Name',
      ],
    },
    Row: rows.map((Cell) => ({ Cell })),
  },
});

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockRejectedValue(new Error('unmocked fetch'));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('PubChemClient.getInteractions (#12)', () => {
  it('maps drug-drug SDQ rows: descr → text, name2 → partner, source DrugBank', async () => {
    fetchMock.mockResolvedValueOnce(
      sdqResponse([
        { cid: 54678486, name2: 'Lepirudin', descr: 'Risk of bleeding increased.' },
        { cid: 54678486, descr: 'Metabolism increased.' },
        { cid: 54678486, name2: 'Empty', descr: '' }, // dropped — no text
      ]),
    );
    const client = new PubChemClient();
    const { entries } = await client.getInteractions(54678486, ['drug-drug'], 10, 0);

    expect(entries).toEqual([
      {
        kind: 'drug-drug',
        source: 'DrugBank',
        text: 'Risk of bleeding increased.',
        partner: 'Lepirudin',
      },
      { kind: 'drug-drug', source: 'DrugBank', text: 'Metabolism increased.' },
    ]);
    // SDQ query targets the drugbankddi collection for the CID.
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain('sdqagent.cgi');
    expect(decodeURIComponent(url)).toContain('drugbankddi');
    expect(decodeURIComponent(url)).toContain('"cid":"54678486"');
  });

  it('maps drug-food PUG View StringWithMarkup with source attribution', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Record: {
          RecordType: 'CID',
          RecordNumber: 54678486,
          Reference: [{ ReferenceNumber: 20, SourceName: 'DrugBank' }],
          Section: [
            {
              TOCHeading: 'Drug-Food Interactions',
              Information: [
                {
                  ReferenceNumber: 20,
                  Value: { StringWithMarkup: [{ String: 'Avoid foods rich in vitamin K.' }] },
                },
              ],
            },
          ],
        },
      }),
    );
    const client = new PubChemClient();
    const { entries } = await client.getInteractions(54678486, ['drug-food'], 10, 0);

    expect(entries).toEqual([
      { kind: 'drug-food', source: 'DrugBank', text: 'Avoid foods rich in vitamin K.' },
    ]);
  });

  it('returns [] for an empty SDQ result', async () => {
    fetchMock.mockResolvedValueOnce(sdqResponse([]));
    const client = new PubChemClient();
    expect((await client.getInteractions(962, ['drug-drug'], 10, 0)).entries).toEqual([]);
  });

  it('reports a malformed SDQ body as a failed kind, never an opaque parse error (#20)', async () => {
    // Unescaped quotes inside a value — the shape PubChem emits for citation-bearing rows.
    fetchMock.mockResolvedValueOnce(
      textResponse('[{"name2":"Drug "X"","descr":"Risk of bleeding increased."}]'),
    );
    const client = new PubChemClient();
    const { entries, failedKinds } = await client.getInteractions(5291, ['drug-drug'], 10, 0);

    expect(entries).toEqual([]);
    expect(failedKinds).toHaveLength(1);
    expect(failedKinds[0]!.kind).toBe('drug-drug');
    expect(failedKinds[0]!.message).toContain('unparseable');
  });

  it('isolates a failing kind — the others still return their entries (#21)', async () => {
    fetchMock.mockImplementation((input) => {
      const url = new URL(String(input));
      if (url.hostname === 'pubchem.ncbi.nlm.nih.gov' && url.pathname === '/sdq/sdqagent.cgi') {
        // drug-drug → malformed JSON, rejects inside the per-kind fetch
        return Promise.resolve(
          textResponse('[{"name2":"Kinase "X" (human)","descr":"Risk of bleeding"}]'),
        );
      }
      return Promise.resolve(
        jsonResponse({
          Record: {
            Section: [
              {
                TOCHeading: 'Drug-Food Interactions',
                Information: [{ Value: { StringWithMarkup: [{ String: 'Take with food.' }] } }],
              },
            ],
          },
        }),
      );
    });
    const client = new PubChemClient();
    const { entries, failedKinds } = await client.getInteractions(
      5291,
      ['drug-drug', 'drug-food'],
      10,
      0,
    );

    expect(entries).toEqual([{ kind: 'drug-food', source: 'PubChem', text: 'Take with food.' }]);
    expect(failedKinds.map((f) => f.kind)).toEqual(['drug-drug']);
  });

  it('reports an SDQ-rejected query as a failed kind rather than an empty page', async () => {
    // A populated status.error beside empty rows is a rejection, not an absence — asserted on a
    // 2xx body so the check holds even when the rejection does not arrive as a 5xx.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        SDQOutputSet: [
          { status: { code: -4, error: 'eSphinxSearchBusy' }, totalCount: 0, rows: [] },
        ],
      }),
    );
    const client = new PubChemClient();
    const { entries, pages, failedKinds } = await client.getInteractions(
      2244,
      ['drug-drug'],
      10,
      0,
    );

    expect(entries).toEqual([]);
    expect(pages).toEqual([]);
    expect(failedKinds[0]!.message).toContain('eSphinxSearchBusy');
  });
});

describe('PubChemClient.getInteractions — SDQ answers that are not SDQ data (#62)', () => {
  /** The NCBI site 404 page SDQ answers every request with — the live shape, abridged. */
  const NCBI_404_PAGE =
    '<!DOCTYPE html> <html lang="en"> <head> <meta charset="UTF-8"> <title>404: Not Found</title> </head><body>Page not found</body></html>';
  const RECAPTCHA_PAGE =
    '<!DOCTYPE html><html><head><title>reCAPTCHA</title></head><body><form>Verify you are human</form></body></html>';

  const sdqHost = (input: unknown) =>
    new URL(String(input)).pathname.startsWith('/sdq/') ? 'sdq' : 'pugview';

  it.each([
    ['an HTTP 404 HTML page', () => textResponse(NCBI_404_PAGE, 404, 'text/html')],
    ['an HTTP 403 HTML page', () => textResponse(NCBI_404_PAGE, 403, 'text/html')],
    ['an HTTP 200 reCAPTCHA page', () => textResponse(RECAPTCHA_PAGE, 200, 'text/html')],
    ['HTTP 200 JSON without SDQOutputSet', () => jsonResponse({ error: 'not an SDQ envelope' })],
  ])('fails drug-drug as sdq_unavailable on %s, never as zero records', async (_l, respond) => {
    fetchMock.mockImplementation(async () => respond());

    const { entries, pages, failedKinds } = await new PubChemClient().getInteractions(
      2244,
      ['drug-drug'],
      10,
      0,
    );

    expect(entries).toEqual([]);
    expect(pages).toEqual([]);
    expect(failedKinds).toEqual([
      {
        kind: 'drug-drug',
        reason: 'sdq_unavailable',
        message: expect.any(String),
        retryable: false,
      },
    ]);
    for (const { message } of failedKinds) {
      expect(message).toContain('SDQ');
      expect(message).not.toMatch(
        /DOCTYPE|<html|reCAPTCHA|Verify you are human|not an SDQ envelope/,
      );
    }
    // A refusal is not retried: one request.
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('answers target beside a refused drug-drug without asking SDQ for it (#78)', async () => {
    fetchMock.mockImplementation(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname.startsWith('/sdq/')) return textResponse(NCBI_404_PAGE, 404, 'text/html');
      if (pathname.endsWith('/assaysummary/JSON')) {
        return jsonResponse(assayTable([[1, 'Active', '', 1956, 0.5, 'IC50']]));
      }
      return jsonResponse({ Fault: { Code: 'PUGREST.NotFound', Message: 'No summary' } }, 404);
    });

    const { entries, pages, failedKinds } = await new PubChemClient().getInteractions(
      2244,
      ['drug-drug', 'target'],
      10,
      0,
    );

    expect(failedKinds).toEqual([
      {
        kind: 'drug-drug',
        reason: 'sdq_unavailable',
        message: expect.any(String),
        retryable: false,
      },
    ]);
    expect(entries).toEqual([
      {
        kind: 'target',
        partner: 'GeneID:1956',
        source: 'PubChem BioAssay',
        text: 'Active in 1 of 1 assay; most potent active: IC50 0.5 uM (AID 1)',
      },
    ]);
    expect(pages).toEqual([
      { kind: 'target', returnedCount: 1, totalRecords: 1, recordsConsumed: 1 },
    ]);
    const sdqQueries = fetchMock.mock.calls
      .map(([u]) => new URL(String(u)))
      .filter((u) => u.pathname.startsWith('/sdq/'))
      .map((u) => JSON.parse(u.searchParams.get('query') ?? '{}').collection);
    expect(sdqQueries).toEqual(['drugbankddi']);
  });

  it('keeps a 5xx a plain retryable failure with no sdq_unavailable reason', async () => {
    fetchMock.mockImplementation(async () => textResponse('busy', 503));

    const { failedKinds } = await new PubChemClient().getInteractions(2244, ['drug-drug'], 10, 0);

    expect(failedKinds).toHaveLength(1);
    expect(failedKinds[0]).not.toHaveProperty('reason');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  }, 10_000);

  it('still returns drug-food from PUG View beside a refused SDQ kind', async () => {
    fetchMock.mockImplementation(async (input) =>
      sdqHost(input) === 'sdq'
        ? textResponse(NCBI_404_PAGE, 404, 'text/html')
        : jsonResponse({
            Record: {
              Reference: [{ ReferenceNumber: 1, SourceName: 'DrugBank' }],
              Section: [
                {
                  TOCHeading: 'Drug-Food Interactions',
                  Information: [
                    {
                      ReferenceNumber: 1,
                      Value: { StringWithMarkup: [{ String: 'Take with food.' }] },
                    },
                  ],
                },
              ],
            },
          }),
    );

    const { entries, pages, failedKinds } = await new PubChemClient().getInteractions(
      2244,
      ['drug-drug', 'drug-food'],
      10,
      0,
    );

    expect(entries).toEqual([{ kind: 'drug-food', source: 'DrugBank', text: 'Take with food.' }]);
    expect(pages.map((p) => p.kind)).toEqual(['drug-food']);
    expect(failedKinds.map((f) => f.kind)).toEqual(['drug-drug']);
  });

  it('keeps a drug-food PUG View 404 as zero records, not a failed kind', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ Fault: { Code: 'PUGVIEW.NotFound', Message: 'No data found' } }, 404),
    );

    const { pages, failedKinds } = await new PubChemClient().getInteractions(
      241,
      ['drug-food'],
      10,
      0,
    );

    expect(failedKinds).toEqual([]);
    expect(pages).toEqual([
      { kind: 'drug-food', returnedCount: 0, totalRecords: 0, recordsConsumed: 0 },
    ]);
  });

  /** PUG View tells a CID with no record from a compound without the heading by the 404 fault
   * alone (`isMissingRecord`, tabled with the safety lookup); assaysummary answers both with the
   * same fault, so only the drug-food page can carry the flag. */
  it.each([
    [
      'PUG View has no record for the CID',
      () => jsonResponse({ Fault: { Code: 'PUGVIEW.NotFound', Message: 'No record found' } }, 404),
      { recordMissing: true },
    ],
    ['the 404 carries no recognizable fault', () => textResponse('Not Found', 404), {}],
  ])(
    'reads a drug-food 404 where %s as zero records, flagging a missing record only (#96)',
    async (_label, respond, flag) => {
      fetchMock.mockImplementation(async (input) =>
        new URL(String(input)).pathname.endsWith('/assaysummary/JSON')
          ? jsonResponse(
              {
                Fault: {
                  Code: 'PUGREST.NotFound',
                  Message: 'No assay data found for the given ID(s)',
                },
              },
              404,
            )
          : respond(),
      );

      const { pages, failedKinds } = await new PubChemClient().getInteractions(
        999999999,
        ['drug-food', 'target'],
        10,
        0,
      );

      expect(failedKinds).toEqual([]);
      expect(pages).toEqual([
        { kind: 'drug-food', returnedCount: 0, totalRecords: 0, recordsConsumed: 0, ...flag },
        { kind: 'target', returnedCount: 0, totalRecords: 0, recordsConsumed: 0 },
      ]);
      // Told apart from the drug-food answer itself: one request per kind, none added.
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );
});

describe('PubChemClient.getInteractions paging (#38)', () => {
  it('projects with select and translates the zero-based offset to SDQ start', async () => {
    fetchMock.mockResolvedValueOnce(
      sdqResponse([{ cid: 2244, name2: 'Warfarin', descr: 'Bleeding risk increased.' }], 1777),
    );
    const client = new PubChemClient();
    const { pages } = await client.getInteractions(2244, ['drug-drug'], 10, 40);

    const query = decodeURIComponent(fetchMock.mock.calls[0]![0] as string);
    expect(query).toContain('"select":["cid","name2","descr"]');
    expect(query).toContain('"start":41');
    expect(query).toContain('"limit":10');
    expect(pages).toEqual([
      { kind: 'drug-drug', returnedCount: 1, totalRecords: 1777, recordsConsumed: 1 },
    ]);
  });

  it('slices the inline drug-food list at the offset and reports the full item total', async () => {
    const item = (s: string) => ({ Value: { StringWithMarkup: [{ String: s }] } });
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Record: {
          RecordType: 'CID',
          RecordNumber: 2244,
          Section: [
            {
              TOCHeading: 'Drug-Food Interactions',
              Information: [
                item('Take with food.'),
                item('Avoid alcohol.'),
                item('Avoid grapefruit.'),
              ],
            },
          ],
        },
      }),
    );
    const client = new PubChemClient();
    const { entries, pages } = await client.getInteractions(2244, ['drug-food'], 1, 1);

    expect(entries.map((e) => e.text)).toEqual(['Avoid alcohol.']);
    expect(pages[0]).toEqual({
      kind: 'drug-food',
      returnedCount: 1,
      totalRecords: 3,
      recordsConsumed: 1,
    });
  });

  it('recovers the record total with a probe when the offset overshoots the last SDQ record', async () => {
    // SDQ reports totalCount 0 alongside an eNoHitsFound page, so the bound needs a second read.
    fetchMock
      .mockResolvedValueOnce(
        jsonResponse({
          SDQOutputSet: [
            { status: { code: 0, warning: ['eNoHitsFound (227.22)'] }, totalCount: 0, rows: [] },
          ],
        }),
      )
      .mockResolvedValueOnce(sdqResponse([{ cid: 2244 }], 1777));
    const client = new PubChemClient();
    const { entries, pages } = await client.getInteractions(2244, ['drug-drug'], 10, 5000);

    expect(entries).toEqual([]);
    expect(pages[0]).toEqual({
      kind: 'drug-drug',
      returnedCount: 0,
      totalRecords: 1777,
      recordsConsumed: 0,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(decodeURIComponent(fetchMock.mock.calls[1]![0] as string)).toContain('"start":1');
  });

  it('does not probe for a total when an empty page was requested from the start', async () => {
    fetchMock.mockResolvedValueOnce(sdqResponse([], 0));
    const client = new PubChemClient();
    const { pages } = await client.getInteractions(962, ['drug-drug'], 10, 0);

    expect(pages[0]!.totalRecords).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('PubChemClient.getInteractions — target from the assay summary (#78)', () => {
  /** Five targets: a Gene ID group (1956 with P00533, NP_005219), an unpaired accession, an
   * Active target with no value, an unpaired Gene ID, and a group joining two Gene IDs through
   * WP_1. AID 50 names two targets; AID 60 names none. */
  const TABLE = assayTable([
    [10, 'Active', 'P00533', 1956, 0.5, 'IC50'],
    [11, 'Active', 'P00533', '', 0.02, 'IC50'],
    [12, 'Inactive', 'NP_005219', 1956, '', ''],
    [13, 'Unspecified', '', 1956, '', ''],
    [20, 'Active', 'Q99999', '', 5, 'Ki'],
    [21, 'Inactive', '', 7777, '', ''],
    [22, 'Inactive', '', 7777, '', ''],
    [30, 'Inconclusive', 'WP_1', 501, '', ''],
    [31, 'Inactive', 'WP_1', 502, '', ''],
    [32, 'Inactive', 'NP_9', 501, '', ''],
    [40, 'Active', '', 8888, '', ''],
    [50, 'Active', 'P00533', 1956, 3, 'EC50'],
    [50, 'Inactive', '', 7777, '', ''],
    [60, 'Active', '', '', 1, 'IC50'],
  ]);
  /** Returned out of request order, with 8888 left out. */
  const GENES = {
    GeneSummaries: {
      GeneSummary: [
        { GeneID: 7777, Symbol: 'Abc1', Name: '', Taxonomy: 'Mus musculus (house mouse)' },
        {
          GeneID: 1956,
          Symbol: 'EGFR',
          Name: 'epidermal growth factor receptor',
          Taxonomy: 'Homo sapiens (human)',
        },
      ],
    },
  };
  /** Q99999 left out. */
  const PROTEINS = {
    ProteinSummaries: {
      ProteinSummary: [
        {
          ProteinAccession: 'WP_1',
          Name: 'MULTISPECIES: response regulator FixJ',
          Taxonomy: 'Burkholderia',
        },
      ],
    },
  };
  const notFound = () =>
    jsonResponse({ Fault: { Code: 'PUGREST.NotFound', Message: 'No summary data' } }, 404);

  /** Routes PUG REST by path; anything else rejects as an unmocked call. */
  function route(answers: {
    summary: () => Response;
    genes?: () => Response;
    proteins?: () => Response;
  }) {
    fetchMock.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.hostname !== 'pubchem.ncbi.nlm.nih.gov') throw new Error(`unmocked ${url.host}`);
      if (url.pathname.endsWith('/assaysummary/JSON')) return answers.summary();
      if (url.pathname.startsWith('/rest/pug/gene/geneid/') && answers.genes)
        return answers.genes();
      if (url.pathname.startsWith('/rest/pug/protein/accession/') && answers.proteins) {
        return answers.proteins();
      }
      throw new Error(`unmocked ${url.pathname}`);
    });
  }
  const paths = () => fetchMock.mock.calls.map(([u]) => new URL(String(u)).pathname);

  /** Runs a call under fake timers, so the client's rate limiter and retry backoff never wait
   * in real time. */
  async function settled<T>(call: () => Promise<T>): Promise<T> {
    vi.useFakeTimers();
    try {
      const pending = call();
      await vi.runAllTimersAsync();
      return await pending;
    } finally {
      vi.useRealTimers();
    }
  }

  const FULL = [
    {
      kind: 'target',
      partner: 'EGFR - epidermal growth factor receptor [Homo sapiens (human)] (GeneID:1956)',
      source: 'PubChem BioAssay',
      text: 'Active in 3 of 5 assays (Inactive 1, Unspecified 1); most potent active: IC50 0.02 uM (AID 11)',
    },
    {
      kind: 'target',
      partner: 'accession:Q99999',
      source: 'PubChem BioAssay',
      text: 'Active in 1 of 1 assay; most potent active: Ki 5 uM (AID 20)',
    },
    {
      kind: 'target',
      partner: 'GeneID:8888',
      source: 'PubChem BioAssay',
      text: 'Active in 1 of 1 assay',
    },
    {
      kind: 'target',
      partner: 'Abc1 [Mus musculus (house mouse)] (GeneID:7777)',
      source: 'PubChem BioAssay',
      text: 'Active in 0 of 3 assays (Inactive 3)',
    },
    {
      kind: 'target',
      partner:
        'MULTISPECIES: response regulator FixJ [Burkholderia] (accession:WP_1, group of 2 Gene IDs)',
      source: 'PubChem BioAssay',
      text: 'Active in 0 of 3 assays (Inactive 2, Inconclusive 1)',
    },
  ];

  it('rolls the summary up to one entry per target, named by the ID each lookup returned', async () => {
    route({
      summary: () => jsonResponse(TABLE),
      genes: () => jsonResponse(GENES),
      proteins: () => jsonResponse(PROTEINS),
    });

    const { entries, pages, failedKinds } = await new PubChemClient().getInteractions(
      1,
      ['target'],
      10,
      0,
    );

    expect(failedKinds).toEqual([]);
    expect(entries).toEqual(FULL);
    expect(pages).toEqual([
      { kind: 'target', returnedCount: 5, totalRecords: 5, recordsConsumed: 5 },
    ]);
    // One summary read and one batched lookup per identifier kind, in page order; no SDQ.
    expect(paths()).toEqual([
      '/rest/pug/compound/cid/1/assaysummary/JSON',
      '/rest/pug/gene/geneid/1956,8888,7777/summary/JSON',
      '/rest/pug/protein/accession/Q99999,WP_1/summary/JSON',
    ]);
  });

  it('pages over targets — first, second, last, past the end — looking up only each page', async () => {
    route({
      summary: () => jsonResponse(TABLE),
      genes: () => jsonResponse(GENES),
      proteins: () => jsonResponse(PROTEINS),
    });
    const client = new PubChemClient();
    const walked: unknown[] = [];

    for (const [offset, consumed, lookups] of [
      [
        0,
        2,
        [
          '/rest/pug/gene/geneid/1956/summary/JSON',
          '/rest/pug/protein/accession/Q99999/summary/JSON',
        ],
      ],
      [2, 2, ['/rest/pug/gene/geneid/8888,7777/summary/JSON']],
      [4, 1, ['/rest/pug/protein/accession/WP_1/summary/JSON']],
      [5, 0, []],
    ] as const) {
      fetchMock.mockClear();
      const { entries, pages } = await settled(() =>
        client.getInteractions(1, ['target'], 2, offset),
      );
      walked.push(...entries);
      expect(pages).toEqual([
        { kind: 'target', returnedCount: consumed, totalRecords: 5, recordsConsumed: consumed },
      ]);
      expect(paths()).toEqual(['/rest/pug/compound/cid/1/assaysummary/JSON', ...lookups]);
    }
    // The walk reaches every target once, in the single-page order.
    expect(walked).toEqual(FULL);
  });

  it.each([
    [
      'a rejected (400)',
      () => jsonResponse({ Fault: { Code: 'PUGREST.BadRequest', Message: 'Bad request' } }, 400),
    ],
    ['a transient (503)', () => textResponse('busy', 503)],
  ])(
    'keeps identifiers and flags the page, without retrying or failing the kind, on %s name lookup',
    async (_label, genes) => {
      route({ summary: () => jsonResponse(TABLE), genes, proteins: () => jsonResponse(PROTEINS) });

      const { entries, pages, failedKinds } = await settled(() =>
        new PubChemClient().getInteractions(1, ['target'], 10, 0),
      );

      expect(failedKinds).toEqual([]);
      expect(entries.map((e) => e.partner)).toEqual([
        'GeneID:1956',
        'accession:Q99999',
        'GeneID:8888',
        'GeneID:7777',
        'MULTISPECIES: response regulator FixJ [Burkholderia] (accession:WP_1, group of 2 Gene IDs)',
      ]);
      expect(entries.map((e) => e.text)).toEqual(FULL.map((e) => e.text));
      expect(pages).toEqual([
        {
          kind: 'target',
          returnedCount: 5,
          totalRecords: 5,
          recordsConsumed: 5,
          namesUnavailable: true,
        },
      ]);
      expect(paths()).toEqual([
        '/rest/pug/compound/cid/1/assaysummary/JSON',
        '/rest/pug/gene/geneid/1956,8888,7777/summary/JSON',
        '/rest/pug/protein/accession/Q99999,WP_1/summary/JSON',
      ]);
    },
  );

  it('reads a lookup PubChem matches nothing in as names absent, not as a failure', async () => {
    route({ summary: () => jsonResponse(TABLE), genes: notFound, proteins: notFound });

    const { entries, pages } = await new PubChemClient().getInteractions(1, ['target'], 10, 0);

    expect(entries.map((e) => e.partner)).toEqual([
      'GeneID:1956',
      'accession:Q99999',
      'GeneID:8888',
      'GeneID:7777',
      'accession:WP_1 (group of 2 Gene IDs)',
    ]);
    expect(pages[0]).not.toHaveProperty('namesUnavailable');
  });

  it('reports zero targets, with no lookup, for a compound with no assay summary', async () => {
    route({ summary: notFound });

    const { entries, pages, failedKinds } = await new PubChemClient().getInteractions(
      962,
      ['target'],
      10,
      0,
    );

    expect(entries).toEqual([]);
    expect(failedKinds).toEqual([]);
    expect(pages).toEqual([
      { kind: 'target', returnedCount: 0, totalRecords: 0, recordsConsumed: 0 },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fails the kind as retryable when the assay summary has a transient failure', async () => {
    route({ summary: () => textResponse('busy', 503) });

    const { pages, failedKinds } = await settled(() =>
      new PubChemClient().getInteractions(2244, ['target'], 10, 0),
    );

    expect(pages).toEqual([]);
    expect(failedKinds).toEqual([
      { kind: 'target', message: expect.stringContaining('503'), retryable: true },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('reports erlotinib’s 738 targets with the EGFR group first (real assay summary)', async () => {
    const table = readFileSync(
      new URL('../../fixtures/assaysummary-176870-targets.json', import.meta.url),
      'utf8',
    );
    route({
      summary: () => new Response(table, { status: 200 }),
      genes: () => jsonResponse(GENES),
      proteins: notFound,
    });

    const { entries, pages } = await new PubChemClient().getInteractions(176870, ['target'], 50, 0);

    expect(pages).toEqual([
      { kind: 'target', returnedCount: 50, totalRecords: 738, recordsConsumed: 50 },
    ]);
    expect(entries[0]).toEqual({
      kind: 'target',
      partner: 'EGFR - epidermal growth factor receptor [Homo sapiens (human)] (GeneID:1956)',
      source: 'PubChem BioAssay',
      text: 'Active in 253 of 351 assays (Inactive 1, Inconclusive 4, Unspecified 93); most potent active: IC50 0.000029 uM (AID 1956454)',
    });
    // Entries are fixed-size: one partner and one statement each, whatever the group size.
    for (const e of entries)
      expect(Object.keys(e).sort()).toEqual(['kind', 'partner', 'source', 'text']);
  });

  it('ranks targets by potency measurements only, naming a lower value outside them last (#103)', async () => {
    route({
      summary: () =>
        jsonResponse(
          assayTable([
            [70, 'Active', '', 3, -0.5, ''],
            [71, 'Active', '', 1, 0.018, 'Kinact'],
            [72, 'Active', '', 2, 5, 'IC50'],
            [72, 'Active', '', 2, 0.001, 'Cmax'],
          ]),
        ),
      genes: notFound,
    });

    const { entries } = await new PubChemClient().getInteractions(1, ['target'], 10, 0);

    expect(entries.map((e) => [e.partner, e.text])).toEqual([
      ['GeneID:2', 'Active in 1 of 1 assay; most potent active: IC50 5 uM (AID 72)'],
      [
        'GeneID:1',
        'Active in 1 of 1 assay; lowest active value outside the potency measurements: Kinact 0.018 uM (AID 71)',
      ],
      [
        'GeneID:3',
        'Active in 1 of 1 assay; lowest active value outside the potency measurements: -0.5 uM (AID 70)',
      ],
    ]);
  });
});

describe('PubChemClient.getInteractions records whether a retry can clear a failed kind (#82)', () => {
  /** A fetch PubChem never answers: rejects with the signal's reason once it aborts. */
  const hangUntilAborted: typeof fetch = (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  const fault400 = () =>
    jsonResponse({ Fault: { Code: 'PUGREST.BadRequest', Message: 'Bad request' } }, 400);

  /** Runs a call under fake timers, so retry backoff and attempt timeouts never wait in real
   * time. */
  async function settled<T>(call: () => Promise<T>): Promise<T> {
    vi.useFakeTimers();
    try {
      const pending = call();
      await vi.runAllTimersAsync();
      return await pending;
    } finally {
      vi.useRealTimers();
    }
  }

  const kinds = ['target', 'drug-food'] as const;
  const permanent: Array<[string, typeof fetch]> = [
    ['an HTTP 400 fault', async () => fault400()],
    [
      'an HTTP 400 HTML page',
      async () => textResponse('<html>Bad Request</html>', 400, 'text/html'),
    ],
    ['an HTTP 403', async () => textResponse('Forbidden', 403)],
    ['an HTTP 501', async () => textResponse('Not Implemented', 501)],
    // A fully read body in a shape the parser does not expect throws a plain TypeError.
    ['a 200 body of {}', async () => jsonResponse({})],
  ];
  const transient: Array<[string, typeof fetch]> = [
    ['an HTTP 503', async () => textResponse('busy', 503)],
    ['a timeout', hangUntilAborted],
    // Unreadable (not JSON) rather than an unexpected shape: possibly cut off in transit.
    ['a 200 HTML body', async () => textResponse('<html>busy</html>', 200, 'text/html')],
  ];

  it.each(
    kinds.flatMap((kind) => permanent.map(([label, respond]) => [kind, label, respond] as const)),
  )('marks %s failing with %s not retryable', async (kind, _label, respond) => {
    fetchMock.mockImplementation(respond);

    const { failedKinds } = await settled(() =>
      new PubChemClient().getInteractions(2244, [kind], 10, 0),
    );

    expect(failedKinds).toEqual([{ kind, message: expect.any(String), retryable: false }]);
  });

  it.each(
    kinds.flatMap((kind) => transient.map(([label, respond]) => [kind, label, respond] as const)),
  )('marks %s failing with %s retryable, after its one retry', async (kind, _label, respond) => {
    fetchMock.mockImplementation(respond);

    const { failedKinds } = await settled(() =>
      new PubChemClient().getInteractions(2244, [kind], 10, 0),
    );

    expect(failedKinds).toEqual([{ kind, message: expect.any(String), retryable: true }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('marks a drug-drug SDQ refusal not retryable beside its reason', async () => {
    fetchMock.mockImplementation(async () => textResponse('<html>404</html>', 404, 'text/html'));

    const { failedKinds } = await new PubChemClient().getInteractions(2244, ['drug-drug'], 10, 0);

    expect(failedKinds).toEqual([
      {
        kind: 'drug-drug',
        reason: 'sdq_unavailable',
        message: expect.any(String),
        retryable: false,
      },
    ]);
  });

  it.each(kinds)(
    'marks %s retryable when fetch rejects with an abort the caller did not make',
    async (kind) => {
      // An AbortError raised outside every signal the request carries: fetchWithTimeout reports
      // it as a network failure (ServiceUnavailable, originalErrorName AbortError), since
      // nobody withdrew the call.
      fetchMock.mockImplementation(async () => {
        throw new DOMException('The operation was aborted.', 'AbortError');
      });
      const caller = new AbortController();

      const { failedKinds } = await settled(() =>
        new PubChemClient().getInteractions(2244, [kind], 10, 0, caller.signal),
      );

      expect(caller.signal.aborted).toBe(false);
      expect(failedKinds).toEqual([
        {
          kind,
          message: 'PubChem ended the request before answering. Retry shortly.',
          retryable: true,
        },
      ]);
    },
  );

  it.each(kinds)(
    'still fails the whole call as cancelled when the caller aborts %s mid-request',
    async (kind) => {
      const caller = new AbortController();
      fetchMock.mockImplementation((_input, init) => {
        const pending = new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
            once: true,
          });
        });
        // The request is in flight: the caller withdraws now.
        caller.abort();
        return pending;
      });

      const error = await new PubChemClient()
        .getInteractions(2244, [kind], 10, 0, caller.signal)
        .then(
          () => undefined,
          (e: unknown) => e,
        );

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.RequestCancelled,
        message: 'PubChem request cancelled by the caller.',
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('records each kind of a mixed call on its own', async () => {
    fetchMock.mockImplementation(async (input) =>
      new URL(String(input)).pathname.endsWith('/assaysummary/JSON')
        ? fault400()
        : textResponse('busy', 503),
    );

    const { failedKinds } = await settled(() =>
      new PubChemClient().getInteractions(2244, ['target', 'drug-food'], 10, 0),
    );

    expect(failedKinds).toEqual([
      { kind: 'target', message: expect.any(String), retryable: false },
      { kind: 'drug-food', message: expect.any(String), retryable: true },
    ]);
  });
});

describe('PubChemClient.getInteractions — patent-cooccurrence from PubChem’s link_db panel service (#112)', () => {
  /** link_db `GetAllLinks` for caffeine, captured live: 25 neighbors, 5 sample families each. */
  const CAFFEINE = readFileSync(
    new URL('../../fixtures/linkdb-2519-patent-chemical.json', import.meta.url),
    'utf8',
  );
  /** link_db's answer, at HTTP 200, both for a nonexistent CID and for one without patent links. */
  const NO_LINKS = {
    Fault: { Code: 'NotFound', Message: 'Exception during execution: No links found' },
  };
  /** The neighbors of the caffeine capture, in the order PubChem serves them. */
  const NEIGHBOR_CIDS = [
    3043224, 1326, 5429, 163015940, 2153, 89594, 9064, 1188, 1794427, 439709, 159832, 439378,
    101638830, 440995, 14985, 65064, 54712606, 1983, 107526, 370, 163030431, 162945406, 162880487,
    80220, 1123,
  ];
  const PATENT_KEYS = ['families', 'partnerCid', 'patents', 'samplePatents'];
  const kind = 'patent-cooccurrence';
  const caffeine = () => textResponse(CAFFEINE, 200, 'application/json');
  const HTML_PAGE =
    '<!DOCTYPE html><html><head><title>PubChem</title></head><body>secret-upstream-text</body></html>';

  const linkDbUrls = () =>
    fetchMock.mock.calls
      .map(([u]) => new URL(String(u)))
      .filter((u) => u.pathname === '/link_db/link_db_server.cgi');

  /** A fetch PubChem never answers: rejects with the signal's reason once it aborts. */
  const hangUntilAborted: typeof fetch = (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
    });

  /** Runs a call under fake timers, so retry backoff and attempt timeouts never wait in real
   * time. */
  async function settled<T>(call: () => Promise<T>): Promise<T> {
    vi.useFakeTimers();
    try {
      const pending = call();
      await vi.runAllTimersAsync();
      return await pending;
    } finally {
      vi.useRealTimers();
    }
  }

  it('maps caffeine’s neighbors in PubChem’s order, each with its CID, counts, and sample patents, and no score', async () => {
    fetchMock.mockImplementation(async () => caffeine());

    const { entries, pages, failedKinds } = await new PubChemClient().getInteractions(
      2519,
      [kind],
      50,
      0,
    );

    expect(failedKinds).toEqual([]);
    expect(pages).toEqual([{ kind, returnedCount: 25, totalRecords: 25, recordsConsumed: 25 }]);
    expect(entries.map((e) => e.partnerCid)).toEqual(NEIGHBOR_CIDS);
    expect(entries[2]).toStrictEqual({
      kind,
      partner: 'Theobromine (CID:5429)',
      partnerCid: 5429,
      source: 'PubChem Patent Co-occurrence',
      text: 'Named alongside CID 2519 in 3550 patents across 2444 patent families.',
      patents: 3550,
      families: 2444,
      samplePatents: [
        {
          id: 'US-8771769-B2',
          title: 'Infused roasted seeds and methods of making thereof',
          grantDate: '2014-07-08',
        },
        {
          id: 'US-7452695-B2',
          title: 'Methods for increasing polypeptide production',
          grantDate: '2008-11-18',
        },
        {
          id: 'US-7566401-B2',
          title:
            'Process for separating and isolating xanthines, individual polar protic monomers, and polar protic oligomers',
          grantDate: '2009-07-28',
        },
        {
          id: 'US-8568798-B2',
          title: 'Production and extraction of procyanidins from plant cell cultures',
          grantDate: '2013-10-29',
        },
        {
          id: 'US-4859658-A',
          title:
            'Compound compositions with improved analgesic antipyretic and anti-inflammatory activity',
          grantDate: '1989-08-22',
        },
      ],
    });
    expect(entries[24]).toMatchObject({
      partner: 'Taurine (CID:1123)',
      patents: 1131,
      families: 838,
    });
    // Every neighbor carries the same fields, and PubChem's co-occurrence score is not one.
    for (const e of entries) {
      expect(Object.keys(e).sort()).toEqual(
        [...PATENT_KEYS, 'kind', 'partner', 'source', 'text'].sort(),
      );
      expect(e.samplePatents).toHaveLength(5);
    }
    expect(JSON.stringify(entries)).not.toContain('655130');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url] = linkDbUrls();
    expect(url?.origin).toBe('https://pubchem.ncbi.nlm.nih.gov');
    expect(Object.fromEntries(url?.searchParams ?? [])).toEqual({
      format: 'JSON',
      type: 'PatentChemicalChemical',
      operation: 'GetAllLinks',
      id_1: '2519',
    });
  });

  it('slices the served list locally — first, second, last, and past-end pages', async () => {
    fetchMock.mockImplementation(async () => caffeine());
    const client = new PubChemClient();
    const page = (offset: number) => client.getInteractions(2519, [kind], 10, offset);

    const first = await page(0);
    expect(first.entries.map((e) => e.partnerCid)).toEqual(NEIGHBOR_CIDS.slice(0, 10));
    expect(first.pages).toEqual([
      { kind, returnedCount: 10, totalRecords: 25, recordsConsumed: 10 },
    ]);

    const second = await page(10);
    expect(second.entries.map((e) => e.partnerCid)).toEqual(NEIGHBOR_CIDS.slice(10, 20));

    const last = await page(20);
    expect(last.entries.map((e) => e.partnerCid)).toEqual(NEIGHBOR_CIDS.slice(20));
    expect(last.pages).toEqual([{ kind, returnedCount: 5, totalRecords: 25, recordsConsumed: 5 }]);

    const past = await page(30);
    expect(past.entries).toEqual([]);
    expect(past.pages).toEqual([{ kind, returnedCount: 0, totalRecords: 25, recordsConsumed: 0 }]);
    expect(linkDbUrls()).toHaveLength(4);
  });

  it('reads the NotFound fault PubChem answers at HTTP 200 as an empty page, not a failed kind', async () => {
    fetchMock.mockImplementation(async () => jsonResponse(NO_LINKS));

    const { entries, pages, failedKinds } = await new PubChemClient().getInteractions(
      24848983,
      [kind],
      10,
      0,
    );

    expect(failedKinds).toEqual([]);
    expect(entries).toEqual([]);
    // Both a missing CID and a patent-free one answer this fault, so no record claim is made.
    expect(pages).toStrictEqual([{ kind, returnedCount: 0, totalRecords: 0, recordsConsumed: 0 }]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'a fault other than NotFound',
      () => jsonResponse({ Fault: { Code: 'ServerBusy', Message: 'secret-upstream-text' } }),
    ],
    ['an HTTP 200 HTML page', () => textResponse(HTML_PAGE, 200, 'text/html')],
    [
      'HTTP 200 JSON with neither LinkDataSet nor Fault',
      () => jsonResponse({ error: 'secret-upstream-text' }),
    ],
    [
      'a LinkDataSet whose LinkData is not a list',
      () => jsonResponse({ LinkDataSet: { LinkData: 'secret-upstream-text' } }),
    ],
    ['a JSON null', () => textResponse('null', 200, 'application/json')],
    ['an HTTP 404 HTML page', () => textResponse(HTML_PAGE, 404, 'text/html')],
    ['an HTTP 403', () => textResponse('secret-upstream-text', 403)],
  ])(
    'fails patent-cooccurrence as link_db_unavailable on %s, unretried and without the body',
    async (_label, respond) => {
      fetchMock.mockImplementation(async () => respond());

      const { entries, pages, failedKinds } = await settled(() =>
        new PubChemClient().getInteractions(2519, [kind], 10, 0),
      );

      expect(entries).toEqual([]);
      expect(pages).toEqual([]);
      expect(failedKinds).toEqual([
        {
          kind,
          reason: 'link_db_unavailable',
          message: expect.stringContaining('patent co-occurrence service'),
          retryable: false,
        },
      ]);
      expect(failedKinds[0]!.message).not.toMatch(/DOCTYPE|<html|secret-upstream-text|ServerBusy/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['an HTTP 503', async () => textResponse('busy', 503)],
    ['a timeout', hangUntilAborted],
  ] satisfies Array<[string, typeof fetch]>)(
    'keeps %s a retryable failure with no reason, after its one retry',
    async (_label, respond) => {
      fetchMock.mockImplementation(respond);

      const { failedKinds } = await settled(() =>
        new PubChemClient().getInteractions(2519, [kind], 10, 0),
      );

      expect(failedKinds).toEqual([{ kind, message: expect.any(String), retryable: true }]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it('ends a body that stalls after its headers inside the call’s one deadline, as a retryable timeout', async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementation(async (_input, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"LinkDataSet":'));
            const signal = init?.signal;
            signal?.addEventListener('abort', () => controller.error(signal.reason), {
              once: true,
            });
          },
        });
        return new Response(stream, { status: 200 });
      });
      const state: { result?: Awaited<ReturnType<PubChemClient['getInteractions']>> } = {};
      void new PubChemClient()
        .getInteractions(2519, [kind], 10, 0, new AbortController().signal)
        .then((result) => {
          state.result = result;
        });

      // 30 s for the first attempt, a 1 s backoff, and the retry gets what the 50 s budget has left.
      await vi.advanceTimersByTimeAsync(49_990);
      expect(state.result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(20);

      expect(state.result?.failedKinds).toEqual([
        {
          kind,
          message: 'PubChem did not respond in time; the request timed out. Retry shortly.',
          retryable: true,
        },
      ]);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps a sparse link’s missing fields absent rather than defaulted', async () => {
    fetchMock.mockImplementation(async () =>
      jsonResponse({
        LinkDataSet: {
          LinkData: [
            {
              ID_1: { CID: 1 },
              ID_2: { CID: 702 },
              Evidence: { PatentChemicalChemical: { NeighborName: 'Ethanol' } },
            },
            {
              ID_1: { CID: 1 },
              ID_2: { CID: 962 },
              Evidence: {
                PatentChemicalChemical: {
                  NPatents: 3,
                  PatentFamily: [
                    { RepresentativePatent: 'US-1-A', RepresentativePatentTitle: 'Water' },
                    { RepresentativePatentTitle: 'A family with no patent ID' },
                    { RepresentativePatent: 'EP-2-B1' },
                  ],
                },
              },
            },
            {
              ID_1: { CID: 1 },
              Evidence: { PatentChemicalChemical: { NeighborName: 'Unnamed', NPatentFamilies: 1 } },
            },
            // Neither a name nor a CID: nothing to report the neighbor as.
            { ID_1: { CID: 1 }, ID_2: {}, Evidence: {} },
          ],
        },
      }),
    );

    const { entries, pages } = await new PubChemClient().getInteractions(1, [kind], 10, 0);

    const source = 'PubChem Patent Co-occurrence';
    expect(entries).toStrictEqual([
      {
        kind,
        partner: 'Ethanol (CID:702)',
        partnerCid: 702,
        source,
        text: 'Named alongside CID 1 in patents; PubChem states no count.',
      },
      {
        kind,
        partner: 'CID:962',
        partnerCid: 962,
        source,
        text: 'Named alongside CID 1 in 3 patents.',
        patents: 3,
        samplePatents: [{ id: 'US-1-A', title: 'Water' }],
      },
      {
        kind,
        partner: 'Unnamed',
        source,
        text: 'Named alongside CID 1 in 1 patent family.',
        families: 1,
      },
    ]);
    expect(pages).toEqual([{ kind, returnedCount: 3, totalRecords: 4, recordsConsumed: 4 }]);
  });

  it('reads CID 0 as no partner CID: a named row keeps its name alone, an unnamed one yields no entry', async () => {
    fetchMock.mockImplementation(async () =>
      jsonResponse({
        LinkDataSet: {
          LinkData: [
            {
              ID_2: { CID: 0 },
              Evidence: { PatentChemicalChemical: { NeighborName: 'Placeholder', NPatents: 2 } },
            },
            { ID_2: { CID: 0 }, Evidence: {} },
          ],
        },
      }),
    );

    const { entries, pages } = await new PubChemClient().getInteractions(1, [kind], 10, 0);

    expect(entries).toStrictEqual([
      {
        kind,
        partner: 'Placeholder',
        source: 'PubChem Patent Co-occurrence',
        text: 'Named alongside CID 1 in 2 patents.',
        patents: 2,
      },
    ]);
    expect(pages).toEqual([{ kind, returnedCount: 1, totalRecords: 2, recordsConsumed: 2 }]);
  });

  it('sets the patent fields on patent-cooccurrence entries only, and asks link_db only when that kind is requested', async () => {
    fetchMock.mockImplementation(async (input) => {
      const { pathname } = new URL(String(input));
      if (pathname.startsWith('/link_db/')) return caffeine();
      if (pathname.startsWith('/sdq/')) {
        return sdqResponse([{ cid: 2519, name2: 'Lepirudin', descr: 'Risk of bleeding.' }]);
      }
      if (pathname.endsWith('/assaysummary/JSON')) {
        return jsonResponse(assayTable([[1, 'Active', '', 1956, 0.5, 'IC50']]));
      }
      if (pathname.includes('/gene/')) {
        return jsonResponse({ Fault: { Code: 'PUGREST.NotFound', Message: 'No gene' } }, 404);
      }
      return jsonResponse({
        Record: {
          Section: [
            {
              TOCHeading: 'Drug-Food Interactions',
              Information: [{ Value: { StringWithMarkup: [{ String: 'Take with food.' }] } }],
            },
          ],
        },
      });
    });
    const client = new PubChemClient();

    const all = await client.getInteractions(
      2519,
      ['drug-drug', 'drug-food', 'target', kind],
      2,
      0,
    );

    expect(all.failedKinds).toEqual([]);
    expect([...new Set(all.entries.map((e) => e.kind))]).toEqual([
      'drug-drug',
      'drug-food',
      'target',
      kind,
    ]);
    for (const e of all.entries) {
      const keys = Object.keys(e);
      if (e.kind === kind) expect(keys).toEqual(expect.arrayContaining(PATENT_KEYS));
      else for (const key of PATENT_KEYS) expect(keys).not.toContain(key);
    }
    expect(linkDbUrls()).toHaveLength(1);

    fetchMock.mockClear();
    await client.getInteractions(2519, ['drug-drug', 'drug-food', 'target'], 2, 0);
    expect(fetchMock).toHaveBeenCalled();
    expect(linkDbUrls()).toEqual([]);
  });

  it('fails the whole call as cancelled when the caller aborts mid-request', async () => {
    const caller = new AbortController();
    fetchMock.mockImplementation((_input, init) => {
      const pending = hangUntilAborted(_input, init);
      caller.abort();
      return pending;
    });

    const error = await new PubChemClient()
      .getInteractions(2519, [kind], 10, 0, caller.signal)
      .then(
        () => undefined,
        (e: unknown) => e,
      );

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
      message: 'PubChem request cancelled by the caller.',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('PubChemClient 3D structure (#15)', () => {
  it('getConformerIds parses the ConformerID list', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ InformationList: { Information: [{ CID: 2244, ConformerID: ['A', 'B'] }] } }),
    );
    const client = new PubChemClient();
    expect(await client.getConformerIds(2244)).toEqual(['A', 'B']);
  });

  it('getConformerIds returns [] on 404', async () => {
    fetchMock.mockResolvedValueOnce(textResponse('Not Found', 404));
    const client = new PubChemClient();
    expect(await client.getConformerIds(999999999)).toEqual([]);
  });

  it('getSdf3d returns the raw SDF body', async () => {
    fetchMock.mockResolvedValueOnce(textResponse('SDF-BODY', 200, 'chemical/x-mdl-sdfile'));
    const client = new PubChemClient();
    expect(await client.getSdf3d(2244)).toBe('SDF-BODY');
  });

  it('getSdf3d throws a typed no_3d_structure not-found on 404', async () => {
    fetchMock.mockResolvedValueOnce(textResponse('Not Found', 404));
    const client = new PubChemClient();
    await expect(client.getSdf3d(1)).rejects.toMatchObject({
      data: { reason: 'no_3d_structure' },
    });
  });

  it('getSdf3d retries once on 5xx then returns the SDF — fetchText shares the resilient core (#16)', async () => {
    fetchMock
      .mockResolvedValueOnce(textResponse('Service Unavailable', 503))
      .mockResolvedValueOnce(textResponse('SDF-BODY', 200, 'chemical/x-mdl-sdfile'));
    const client = new PubChemClient();
    expect(await client.getSdf3d(2244)).toBe('SDF-BODY');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  }, 10_000);

  it('getConformerSdf fetches one conformer record by its ID (#99)', async () => {
    fetchMock.mockResolvedValueOnce(textResponse('SDF-BODY', 200, 'chemical/x-mdl-sdfile'));

    expect(await new PubChemClient().getConformerSdf('000008C40000000B')).toBe('SDF-BODY');
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      'https://pubchem.ncbi.nlm.nih.gov/rest/pug/conformers/000008C40000000B/SDF',
    );
  });

  it("getConformerSdf reads PubChem's conformer 404 as conformer_not_found, not no_3d_structure (#99)", async () => {
    fetchMock.mockResolvedValueOnce(
      textResponse(
        'Status: 404\nCode: PUGREST.NotFound\nMessage: No 3D records found for the given conformer(s)\n',
        404,
      ),
    );

    await expect(new PubChemClient().getConformerSdf('000008C4FFFFFFFE')).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: 'PubChem has no 3D record for conformer 000008C4FFFFFFFE.',
      data: { reason: 'conformer_not_found', conformerId: '000008C4FFFFFFFE' },
    });
  });

  it('getConformerSdf passes a failure other than 404 through untyped (#99)', async () => {
    fetchMock.mockResolvedValueOnce(
      textResponse(
        "Status: 400\nCode: PUGREST.BadRequest\nMessage: Can't parse conformer id\n",
        400,
      ),
    );

    const error = await new PubChemClient().getConformerSdf('XYZ').then(
      () => undefined,
      (e: unknown) => e,
    );

    expect(error).toMatchObject({ data: { status: 400 } });
    expect(error).not.toMatchObject({ data: { reason: expect.anything() } });
  });
});

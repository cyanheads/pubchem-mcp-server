/**
 * @fileoverview Client-level tests for PubChemClient parsing logic.
 * Mocks `fetch` directly to exercise getAssaySummary (parseAssayTable) and getDescription
 * with realistic PubChem response shapes — including the empty-cell and duplicate-row
 * cases that drove issues #6 and #7.
 * @module services/pubchem/pubchem-client.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PubChemClient } from '@/services/pubchem/pubchem-client.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockRejectedValue(new Error('unmocked fetch'));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('PubChemClient.getAssaySummary parseAssayTable (#6)', () => {
  it('skips empty-string activity values instead of producing 0 uM (regression)', async () => {
    // Mirrors PubChem's actual response for AID 1195 (FDAMDD) — empty string in Activity Value.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Table: {
          Columns: {
            Column: [
              'AID',
              'Assay Name',
              'Activity Outcome',
              'Target Accession',
              'Target GeneID',
              'Activity Value [uM]',
              'Activity Name',
            ],
          },
          Row: [
            { Cell: [1195, 'FDAMDD', 'Active', '', '', '', ''] },
            { Cell: [1811, 'PDB binding affinity', 'Active', '1OXR_A', '', '   ', ''] },
            { Cell: [240795, 'COX-1 inhibition', 'Active', 'P05979', '443551', '0.3', 'IC50'] },
          ],
        },
      }),
    );

    const client = new PubChemClient();
    const { rows } = await client.getAssaySummary(2244);

    expect(rows).toHaveLength(3);
    // Empty-cell AIDs must NOT have a phantom 0-µM activity value.
    expect(rows.find((r) => r.aid === 1195)!.activityValues).toEqual([]);
    expect(rows.find((r) => r.aid === 1811)!.activityValues).toEqual([]);
    // Real value should still come through unchanged.
    expect(rows.find((r) => r.aid === 240795)!.activityValues).toEqual([
      { name: 'IC50', value: 0.3, unit: 'uM' },
    ]);
  });

  it('does NOT filter genuine zero values when delivered as numbers', async () => {
    // A literal numeric 0 is real (e.g. depositor reported 0% inhibition); only blanks should be dropped.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Table: {
          Columns: {
            Column: [
              'AID',
              'Assay Name',
              'Activity Outcome',
              'Activity Value [%]',
              'Activity Name',
            ],
          },
          Row: [{ Cell: [50000, 'Inhibition assay', 'Inactive', 0, 'Inhibition'] }],
        },
      }),
    );

    const client = new PubChemClient();
    const { rows } = await client.getAssaySummary(1);

    expect(rows[0]!.activityValues).toEqual([{ name: 'Inhibition', value: 0, unit: '%' }]);
  });

  it('dedupes identical activity entries within an AID (regression)', async () => {
    // PubChem returns multiple replicate rows for AID 92967 — same IC50 value appears twice.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Table: {
          Columns: {
            Column: [
              'AID',
              'Assay Name',
              'Activity Outcome',
              'Target Accession',
              'Target GeneID',
              'Activity Value [uM]',
              'Activity Name',
            ],
          },
          Row: [
            {
              Cell: [
                92967,
                'Arachidonic acid platelet aggregation',
                'Active',
                'P05106',
                3690,
                5,
                'IC50',
              ],
            },
            {
              Cell: [
                92967,
                'Arachidonic acid platelet aggregation',
                'Active',
                'P05106',
                3690,
                5,
                'IC50',
              ],
            },
          ],
        },
      }),
    );

    const client = new PubChemClient();
    const { rows } = await client.getAssaySummary(2244);

    expect(rows).toHaveLength(1);
    expect(rows[0]!.activityValues).toEqual([{ name: 'IC50', value: 5, unit: 'uM' }]);
  });

  it('keeps distinct activity entries that share the same AID', async () => {
    // Same AID, different IC50 values (e.g. against COX-1 and COX-2) — must NOT dedup.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Table: {
          Columns: {
            Column: [
              'AID',
              'Assay Name',
              'Activity Outcome',
              'Activity Value [uM]',
              'Activity Name',
            ],
          },
          Row: [
            { Cell: [12345, 'Multi-target', 'Active', 0.3, 'IC50'] },
            { Cell: [12345, 'Multi-target', 'Active', 2.4, 'IC50'] },
            { Cell: [12345, 'Multi-target', 'Active', 0.3, 'EC50'] },
          ],
        },
      }),
    );

    const client = new PubChemClient();
    const { rows } = await client.getAssaySummary(2244);

    expect(rows).toHaveLength(1);
    expect(rows[0]!.activityValues).toEqual([
      { name: 'IC50', value: 0.3, unit: 'uM' },
      { name: 'IC50', value: 2.4, unit: 'uM' },
      { name: 'EC50', value: 0.3, unit: 'uM' },
    ]);
  });

  it('handles an empty result set', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Table: {
          Columns: { Column: ['AID', 'Assay Name', 'Activity Outcome'] },
          Row: [],
        },
      }),
    );

    const client = new PubChemClient();
    const { rows } = await client.getAssaySummary(99999999);

    expect(rows).toEqual([]);
  });

  it('rejects NaN/Infinity activity values', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Table: {
          Columns: {
            Column: [
              'AID',
              'Assay Name',
              'Activity Outcome',
              'Activity Value [uM]',
              'Activity Name',
            ],
          },
          Row: [
            { Cell: [1, 'NaN cell', 'Active', 'not a number', 'IC50'] },
            { Cell: [2, 'Real value', 'Active', 1.5, 'IC50'] },
          ],
        },
      }),
    );

    const client = new PubChemClient();
    const { rows } = await client.getAssaySummary(2244);

    expect(rows.find((r) => r.aid === 1)!.activityValues).toEqual([]);
    expect(rows.find((r) => r.aid === 2)!.activityValues).toEqual([
      { name: 'IC50', value: 1.5, unit: 'uM' },
    ]);
  });
});

/** Assay table in PubChem's column layout, one row per `[aid, outcome, accession, geneId, value]`. */
function targetTable(rows: Array<[number, string, string, number | '', number | '']>) {
  return jsonResponse({
    Table: {
      Columns: {
        Column: [
          'AID',
          'Assay Name',
          'Activity Outcome',
          'Target Accession',
          'Target GeneID',
          'Activity Value [uM]',
          'Activity Name',
        ],
      },
      Row: rows.map(([aid, outcome, accession, geneId, value]) => ({
        Cell: [aid, `Assay ${aid}`, outcome, accession, geneId, value, value === '' ? '' : 'IC50'],
      })),
    },
  });
}

describe('PubChemClient.getAssaySummary target identifier groups (#65)', () => {
  it('connects identifiers through every row that pairs them, later rows of an AID included', async () => {
    fetchMock.mockResolvedValueOnce(
      targetTable([
        [1, 'Active', 'P23219', 5742, 1],
        [2, 'Active', 'NP_542158', 5742, 2],
        [3, 'Active', 'P05979', 443551, 3],
        [3, 'Inactive', 'P35354', 5743, 4], // second row of AID 3 pairs COX-2
        [4, 'Active', '1ZHH_A', '', 5], // never paired
        [5, 'Active', '', 7157, ''], // never paired
      ]),
    );

    const { targetGroups } = await new PubChemClient().getAssaySummary(2244);

    expect(targetGroups).toHaveLength(3);
    const cox1 = targetGroups.find((g) => g.geneIds.includes(5742))!;
    expect(cox1.accessions.toSorted()).toEqual(['NP_542158', 'P23219']);
    expect(cox1.geneIds).toEqual([5742]);
    expect(targetGroups.find((g) => g.geneIds.includes(5743))!.accessions).toEqual(['P35354']);
    expect(targetGroups.find((g) => g.geneIds.includes(443551))!.accessions).toEqual(['P05979']);
    expect(targetGroups.some((g) => g.accessions.includes('1ZHH_A'))).toBe(false);
    expect(targetGroups.some((g) => g.geneIds.includes(7157))).toBe(false);
  });

  it('joins several genes deposited against one accession into one group', async () => {
    fetchMock.mockResolvedValueOnce(
      targetTable([
        [1, 'Active', 'Q9NQU5', 56924, 1],
        [1, 'Active', 'Q9NQU5', 106821730, 1],
        [2, 'Active', 'NP_001263645', 106821730, 2],
      ]),
    );

    const { targetGroups } = await new PubChemClient().getAssaySummary(44259);

    expect(targetGroups).toHaveLength(1);
    expect(targetGroups[0]!.geneIds.toSorted((a, b) => a - b)).toEqual([56924, 106821730]);
    expect(targetGroups[0]!.accessions.toSorted()).toEqual(['NP_001263645', 'Q9NQU5']);
  });

  it('returns no rows and no groups for a compound PubChem has no assays for', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ Fault: { Code: 'PUGREST.NotFound', Message: 'No data found' } }, 404),
    );

    await expect(new PubChemClient().getAssaySummary(99999999)).resolves.toEqual({
      rows: [],
      targetGroups: [],
    });
  });
});

describe('PubChemClient.getAssaySummary multi-target assays (#73)', () => {
  it("keeps each target's outcome and values with the target they came from", async () => {
    // AID 1801480 on aspirin: Active against sheep COX-1, Inactive against human COX-2.
    fetchMock.mockResolvedValueOnce(
      targetTable([
        [1801480, 'Active', 'P05979', 443551, 1.7],
        [1801480, 'Inactive', 'P35354', 5743, 100],
      ]),
    );

    const { rows } = await new PubChemClient().getAssaySummary(2244);

    expect(rows).toEqual([
      {
        aid: 1801480,
        assayName: 'Assay 1801480',
        outcome: 'Active',
        targetAccession: 'P05979',
        targetGeneId: 443551,
        activityValues: [{ name: 'IC50', value: 1.7, unit: 'uM' }],
        otherTargets: [
          {
            accession: 'P35354',
            geneId: 5743,
            outcome: 'Inactive',
            activityValues: [{ name: 'IC50', value: 100, unit: 'uM' }],
          },
        ],
      },
    ]);
  });

  it('lists every further target in table order, a target without identifiers included', async () => {
    fetchMock.mockResolvedValueOnce(
      targetTable([
        [7, 'Active', 'P23219', 5742, 1],
        [7, 'Inactive', '', 7157, ''],
        [7, 'Inconclusive', 'Q9Y6K9', '', 3],
        [7, 'Active', '', '', 4],
      ]),
    );

    const { rows } = await new PubChemClient().getAssaySummary(2244);

    expect(rows[0]!.otherTargets).toEqual([
      { geneId: 7157, outcome: 'Inactive', activityValues: [] },
      {
        accession: 'Q9Y6K9',
        outcome: 'Inconclusive',
        activityValues: [{ name: 'IC50', value: 3, unit: 'uM' }],
      },
      { outcome: 'Active', activityValues: [{ name: 'IC50', value: 4, unit: 'uM' }] },
    ]);
  });

  it('keeps rows of one target as one target, values merged', async () => {
    // Two substances tested against the same target: one target, Active as one of its rows is.
    fetchMock.mockResolvedValueOnce(
      targetTable([
        [924, 'Inactive', 'NP_000537', 7157, ''],
        [924, 'Active', 'NP_000537', 7157, 10],
      ]),
    );

    const { rows } = await new PubChemClient().getAssaySummary(445154);

    expect(rows).toEqual([
      {
        aid: 924,
        assayName: 'Assay 924',
        outcome: 'Active',
        targetAccession: 'NP_000537',
        targetGeneId: 7157,
        activityValues: [{ name: 'IC50', value: 10, unit: 'uM' }],
      },
    ]);
  });

  it('treats rows naming one target by different identifiers of its group as one target', async () => {
    fetchMock.mockResolvedValueOnce(
      targetTable([
        [1347071, 'Active', '', 351, 1], // Gene ID only
        [1347071, 'Active', 'P05067', 351, 2], // same gene, accession filled
        [49334, 'Active', 'P49674', 1454, 3],
        [49334, 'Active', 'P49674', 102800317, 4], // readthrough gene of the same protein
      ]),
    );

    const { rows } = await new PubChemClient().getAssaySummary(2244);

    expect(rows.map((r) => r.otherTargets)).toEqual([undefined, undefined]);
    expect(rows[0]).toMatchObject({
      targetAccession: 'P05067',
      targetGeneId: 351,
      activityValues: [{ value: 1 }, { value: 2 }],
    });
    expect(rows[1]).toMatchObject({ targetAccession: 'P49674', targetGeneId: 1454 });
  });
});

describe('PubChemClient.getAssaySummary fills a target identifier from any of its rows (#122)', () => {
  it('fills the accession the first row of an AID leaves out', async () => {
    // Erlotinib's AIDs 1347055 and 1347085: each substance has a Gene ID row, then a paired one.
    fetchMock.mockResolvedValueOnce(
      targetTable([
        [1347055, 'Inactive', '', 2271, ''],
        [1347055, 'Inactive', 'AAH17444', 2271, ''],
        [1347055, 'Inactive', '', 2271, ''],
        [1347085, 'Inconclusive', '', 956592, ''],
        [1347085, 'Inconclusive', 'P09992', 956592, ''],
      ]),
    );

    const { rows } = await new PubChemClient().getAssaySummary(176870);

    expect(rows).toEqual([
      {
        aid: 1347055,
        assayName: 'Assay 1347055',
        outcome: 'Inactive',
        targetAccession: 'AAH17444',
        targetGeneId: 2271,
        activityValues: [],
      },
      {
        aid: 1347085,
        assayName: 'Assay 1347085',
        outcome: 'Inconclusive',
        targetAccession: 'P09992',
        targetGeneId: 956592,
        activityValues: [],
      },
    ]);
  });

  it('fills the Gene ID the first row leaves out, from a row naming another accession of the target', async () => {
    fetchMock.mockResolvedValueOnce(
      targetTable([
        [1, 'Active', 'P23219', '', 1],
        [1, 'Active', 'NP_542158', 5742, 2],
        [2, 'Active', 'P23219', 5742, 3], // pairs P23219 with the same gene
      ]),
    );

    const { rows } = await new PubChemClient().getAssaySummary(2244);

    expect(rows[0]).toMatchObject({ targetAccession: 'P23219', targetGeneId: 5742 });
    expect(rows[0]).not.toHaveProperty('otherTargets');
  });

  it('fills each further target from its own rows, never from another target of the AID', async () => {
    fetchMock.mockResolvedValueOnce(
      targetTable([
        [3, 'Active', '', 5742, 1],
        [3, 'Inactive', '', 5743, 2],
        [3, 'Inactive', 'Q9Y6K9', '', 3], // paired nowhere
        [3, 'Inactive', 'P35354', 5743, 4],
      ]),
    );

    const { rows } = await new PubChemClient().getAssaySummary(2244);

    expect(rows[0]).toMatchObject({ aid: 3, targetGeneId: 5742 });
    expect(rows[0]).not.toHaveProperty('targetAccession');
    expect(rows[0]!.otherTargets?.map(({ accession, geneId }) => [accession, geneId])).toEqual([
      ['P35354', 5743],
      ['Q9Y6K9', undefined],
    ]);
  });

  it('keeps the first accession and Gene ID a target’s rows name, and takes none from another AID', async () => {
    fetchMock.mockResolvedValueOnce(
      targetTable([
        [4, 'Active', 'P49674', 1454, 1],
        [4, 'Active', 'NP_001885', 102800317, 2], // joined to the target through AID 5
        [5, 'Active', 'P49674', 102800317, 3],
        [6, 'Active', '', 1454, 4], // its pair is on AID 4's rows only
      ]),
    );

    const { rows } = await new PubChemClient().getAssaySummary(2244);

    expect(rows.map((r) => [r.aid, r.targetAccession, r.targetGeneId])).toEqual([
      [4, 'P49674', 1454],
      [5, 'P49674', 102800317],
      [6, undefined, 1454],
    ]);
  });
});

describe('PubChemClient.getAssaySummary assay type and PubMed IDs (#79)', () => {
  /** PubChem's full assaysummary column layout, as served for every compound. */
  const COLUMNS = [
    'AID',
    'Panel Member ID',
    'SID',
    'CID',
    'Activity Outcome',
    'Target Accession',
    'Target GeneID',
    'Activity Value [uM]',
    'Activity Name',
    'Assay Name',
    'Assay Type',
    'PubMed ID',
    'RNAi',
  ];

  /** Serve rows of `[aid, outcome, accession, geneId, assayType, pubmedId]` on PubChem's host. */
  function serve(rows: Array<[number, string, string, number | '', string, string | number]>) {
    fetchMock.mockImplementation(async (request) => {
      const url = new URL(request instanceof Request ? request.url : String(request));
      if (url.hostname !== 'pubchem.ncbi.nlm.nih.gov') throw new Error('unmocked fetch');
      return jsonResponse({
        Table: {
          Columns: { Column: COLUMNS },
          Row: rows.map(([aid, outcome, accession, geneId, assayType, pmid]) => ({
            Cell: [
              String(aid),
              '',
              '1',
              '2244',
              outcome,
              accession,
              String(geneId),
              '',
              '',
              `Assay ${aid}`,
              assayType,
              String(pmid),
              '',
            ],
          })),
        },
      });
    });
  }

  it('reads each AID’s assay type verbatim and its distinct PMIDs, highest first', async () => {
    serve([
      [1, 'Active', 'P00533', 1956, 'Confirmatory', '15284455'],
      [1, 'Active', 'P04626', 2064, 'Confirmatory', '21366347'], // second target, newer paper
      [1, 'Inactive', 'P00533', 1956, 'Confirmatory', '15284455'], // repeated PMID
      [2, 'Inactive', '', '', 'Screening', ''],
    ]);

    const { rows } = await new PubChemClient().getAssaySummary(176870);

    expect(rows[0]).toMatchObject({
      aid: 1,
      assayType: 'Confirmatory',
      pmids: [21366347, 15284455],
    });
    expect(rows[1]).toEqual({
      aid: 2,
      assayName: 'Assay 2',
      assayType: 'Screening',
      outcome: 'Inactive',
      activityValues: [],
    });
  });

  it('omits a blank assay type, and skips a PubMed ID cell that is not a positive integer', async () => {
    serve([
      [3, 'Active', '', '', '', '0'],
      [3, 'Active', '', '', '  ', 'n/a'],
      [4, 'Active', '', '', 'Other', 31415926],
    ]);

    const { rows } = await new PubChemClient().getAssaySummary(2244);

    expect(rows[0]).not.toHaveProperty('assayType');
    expect(rows[0]).not.toHaveProperty('pmids');
    expect(rows[1]).toMatchObject({ assayType: 'Other', pmids: [31415926] });
  });

  it('takes the first non-blank assay type an AID’s rows carry', async () => {
    serve([
      [5, 'Active', '', '', '', ''],
      [5, 'Active', 'P23219', 5742, 'Summary', ''],
      [5, 'Active', 'P35354', 5743, 'Other', ''],
    ]);

    const { rows } = await new PubChemClient().getAssaySummary(2244);

    expect(rows[0]!.assayType).toBe('Summary');
  });

  it('adds neither key for a table without the two columns', async () => {
    fetchMock.mockResolvedValueOnce(targetTable([[6, 'Active', 'P23219', 5742, 1]]));

    const { rows } = await new PubChemClient().getAssaySummary(2244);

    expect(Object.keys(rows[0]!).toSorted()).toEqual([
      'activityValues',
      'aid',
      'assayName',
      'outcome',
      'targetAccession',
      'targetGeneId',
    ]);
  });
});

describe('PubChemClient.getAssaySummary settles each target over all its rows (#107)', () => {
  const ic50 = (value: number, outcome?: string) => ({
    name: 'IC50',
    value,
    unit: 'uM',
    ...(outcome !== undefined && { outcome }),
  });

  it('reads a target Active when any of its rows is, whatever the first row says', async () => {
    // Celecoxib's AID 1347031 (PGR): Inconclusive, Active, Active; AID 743042 (AR): Inactive
    // with no value, then two Active rows with values.
    fetchMock.mockResolvedValueOnce(
      targetTable([
        [1347031, 'Inconclusive', 'ABB72139', 5241, ''],
        [1347031, 'Active', 'ABB72139', 5241, ''],
        [1347031, 'Active', 'ABB72139', 5241, ''],
        [743042, 'Inactive', 'AAI32976', 367, ''],
        [743042, 'Active', 'AAI32976', 367, 60.882],
        [743042, 'Active', 'AAI32976', 367, 68.5896],
      ]),
    );

    const { rows } = await new PubChemClient().getAssaySummary(2662);

    expect(rows.map((r) => [r.aid, r.outcome])).toEqual([
      [1347031, 'Active'],
      [743042, 'Active'],
    ]);
    expect(rows[1]!.activityValues).toEqual([ic50(60.882), ic50(68.5896)]);
    for (const value of rows[1]!.activityValues) expect(value).not.toHaveProperty('outcome');
  });

  it("keeps a value from a row whose outcome differs from its target's, tagged with that outcome", async () => {
    // Celecoxib's AID 2283747 (AR): two Active AC50 rows, then an Inactive one far lower.
    fetchMock.mockResolvedValueOnce(
      targetTable([
        [2283747, 'Active', '', 367, 62.323],
        [2283747, 'Active', '', 367, 69.3754],
        [2283747, 'Inactive', '', 367, 0.000143155],
      ]),
    );

    const { rows } = await new PubChemClient().getAssaySummary(2662);

    expect(rows).toEqual([
      {
        aid: 2283747,
        assayName: 'Assay 2283747',
        outcome: 'Active',
        targetGeneId: 367,
        activityValues: [ic50(62.323), ic50(69.3754), ic50(0.000143155, 'Inactive')],
      },
    ]);
  });

  it.each<[string, string[], string]>([
    ['Inactive, then Inconclusive (AID 624296)', ['Inactive', 'Inconclusive'], 'Inconclusive'],
    ['Unspecified, then Inactive', ['Unspecified', 'Inactive'], 'Inactive'],
    ['Inactive, then Probe', ['Inactive', 'Probe'], 'Probe'],
    ['Probe, then Active', ['Probe', 'Active'], 'Active'],
    ['Inconclusive, then Probe', ['Inconclusive', 'Probe'], 'Probe'],
    ['an unknown outcome, then Unspecified', ['Pending', 'Unspecified'], 'Unspecified'],
    ['a blank outcome, then an unknown one', ['', 'Pending'], 'Pending'],
    ['two unknown outcomes: the first', ['Pending', 'Withdrawn'], 'Pending'],
    ['two blank outcomes', ['', ''], ''],
  ])('settles %s on %j', async (_label, outcomes, settled) => {
    fetchMock.mockResolvedValueOnce(
      targetTable(outcomes.map((outcome, i) => [9, outcome, 'P35354', 5743, i + 1])),
    );

    const { rows } = await new PubChemClient().getAssaySummary(2244);

    expect(rows[0]!.outcome).toBe(settled);
    expect(rows[0]!.activityValues).toEqual(
      outcomes.map((outcome, i) => ic50(i + 1, outcome === settled ? undefined : outcome)),
    );
  });

  it('lists a value two rows share once, untagged when either row carries the target outcome (#6)', async () => {
    fetchMock.mockResolvedValueOnce(
      targetTable([
        [10, 'Active', 'P35354', 5743, 5],
        [10, 'Inactive', 'P35354', 5743, 5],
        [10, 'Inactive', 'P35354', 5743, 7],
        [10, 'Inconclusive', 'P35354', 5743, 7],
        [10, 'Inactive', 'P35354', 5743, 7],
      ]),
    );

    const { rows } = await new PubChemClient().getAssaySummary(2244);

    // 7 comes only from non-Active rows: it carries the most decisive of their outcomes.
    expect(rows[0]!.activityValues).toEqual([ic50(5), ic50(7, 'Inconclusive')]);
  });

  it('settles every target of a multi-target assay on its own rows, otherTargets included', async () => {
    fetchMock.mockResolvedValueOnce(
      targetTable([
        [11, 'Inactive', 'P23219', 5742, 1],
        [11, 'Active', 'P35354', 5743, 2],
        [11, 'Active', 'P23219', 5742, ''],
        [11, 'Inactive', 'P35354', 5743, 3],
        [11, 'Unspecified', 'Q9Y6K9', '', 4],
        [11, 'Inactive', 'Q9Y6K9', '', ''],
      ]),
    );

    const { rows } = await new PubChemClient().getAssaySummary(2244);

    expect(rows).toEqual([
      {
        aid: 11,
        assayName: 'Assay 11',
        outcome: 'Active',
        targetAccession: 'P23219',
        targetGeneId: 5742,
        activityValues: [ic50(1, 'Inactive')],
        otherTargets: [
          {
            accession: 'P35354',
            geneId: 5743,
            outcome: 'Active',
            activityValues: [ic50(2), ic50(3, 'Inactive')],
          },
          { accession: 'Q9Y6K9', outcome: 'Inactive', activityValues: [ic50(4, 'Unspecified')] },
        ],
      },
    ]);
  });
});

describe('PubChemClient fast-search record cap (#41)', () => {
  const cidResponse = (cids: number[]) => jsonResponse({ IdentifierList: { CID: cids } });
  const requestedUrl = () => String(fetchMock.mock.calls[0]![0]);

  it('bounds fastformula with MaxRecords', async () => {
    fetchMock.mockResolvedValueOnce(cidResponse([5988, 79025]));

    const client = new PubChemClient();
    const cids = await client.searchByFormula('C6H12O6', false, 21);

    expect(cids).toEqual([5988, 79025]);
    expect(requestedUrl()).toBe(
      'https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/fastformula/C6H12O6/cids/JSON?MaxRecords=21',
    );
  });

  it('keeps AllowOtherElements alongside the cap', async () => {
    fetchMock.mockResolvedValueOnce(cidResponse([5988]));

    const client = new PubChemClient();
    await client.searchByFormula('C6H12O6', true, 21);

    const url = requestedUrl();
    expect(url).toContain('MaxRecords=21');
    expect(url).toContain('AllowOtherElements=true');
  });

  it('bounds fastsubstructure on the SMILES POST path', async () => {
    fetchMock.mockResolvedValueOnce(cidResponse([135, 243]));

    const client = new PubChemClient();
    await client.searchByStructure('substructure', 'c1ccccc1C(=O)O', 'smiles', undefined, 21);

    expect(requestedUrl()).toBe(
      'https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/fastsubstructure/smiles/cids/JSON?MaxRecords=21',
    );
    const init = fetchMock.mock.calls[0]![1] as RequestInit;
    expect(init.method).toBe('POST');
    expect(String(init.body)).toBe('smiles=c1ccccc1C%28%3DO%29O');
  });

  it('bounds fastsuperstructure on the CID GET path', async () => {
    fetchMock.mockResolvedValueOnce(cidResponse([2244]));

    const client = new PubChemClient();
    await client.searchByStructure('superstructure', '2244', 'cid', undefined, 21);

    expect(requestedUrl()).toBe(
      'https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/fastsuperstructure/cid/2244/cids/JSON?MaxRecords=21',
    );
  });

  it('bounds fastsimilarity_2d alongside Threshold', async () => {
    fetchMock.mockResolvedValueOnce(cidResponse([2244]));

    const client = new PubChemClient();
    await client.searchByStructure('similarity', '2244', 'cid', 85, 21);

    const url = requestedUrl();
    expect(url).toContain('/compound/fastsimilarity_2d/cid/2244/cids/JSON?');
    expect(url).toContain('MaxRecords=21');
    expect(url).toContain('Threshold=85');
  });

  it('defaults the similarity threshold to 90 when unset', async () => {
    fetchMock.mockResolvedValueOnce(cidResponse([2244]));

    const client = new PubChemClient();
    await client.searchByStructure('similarity', '2244', 'cid', undefined, 21);

    expect(requestedUrl()).toContain('Threshold=90');
  });

  /* The MaxRecords on a search URL bounds that request, not the ListKey PubChem hands back
   * when it answers asynchronously. Without carrying the cap into the retrieval, an async
   * answer returns the whole match set and the caller reads PubChem's 1,000,000 ceiling as
   * a floor — the misreport the cap exists to prevent. */
  it('carries the cap into an async ListKey retrieval and enforces it locally', async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValueOnce(jsonResponse({ Waiting: { ListKey: 'abc123' } }));
      // PubChem ignoring listkey_count is the case the slice covers: 5 CIDs for a cap of 3.
      fetchMock.mockResolvedValueOnce(cidResponse([1, 2, 3, 4, 5]));

      const client = new PubChemClient();
      const pending = client.searchByStructure('substructure', 'C', 'smiles', undefined, 3);
      await vi.advanceTimersByTimeAsync(1500);
      const cids = await pending;

      expect(cids).toEqual([1, 2, 3]);
      expect(String(fetchMock.mock.calls[1]![0])).toBe(
        'https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/listkey/abc123/cids/JSON?listkey_count=3',
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('leaves an unbounded identifier lookup unbounded when it goes async', async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValueOnce(jsonResponse({ Waiting: { ListKey: 'def456' } }));
      fetchMock.mockResolvedValueOnce(cidResponse([1, 2, 3, 4, 5]));

      const client = new PubChemClient();
      const pending = client.searchByName('aspirin');
      await vi.advanceTimersByTimeAsync(1500);
      const cids = await pending;

      expect(cids).toEqual([1, 2, 3, 4, 5]);
      expect(String(fetchMock.mock.calls[1]![0])).toBe(
        'https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/listkey/def456/cids/JSON',
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('PubChemClient.getDescription (#7)', () => {
  it('dedupes byte-identical descriptions reposted by multiple depositors and tags sources', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Record: {
          RecordType: 'CID',
          RecordNumber: 2244,
          Reference: [
            { ReferenceNumber: 1, SourceName: 'DrugBank' },
            { ReferenceNumber: 2, SourceName: 'Wikipedia' },
            { ReferenceNumber: 3, SourceName: 'ChEBI' },
          ],
          Section: [
            {
              TOCHeading: 'Names and Identifiers',
              Section: [
                {
                  TOCHeading: 'Record Description',
                  Information: [
                    {
                      ReferenceNumber: 1,
                      Value: {
                        StringWithMarkup: [
                          { String: 'Aspirin is a commonly used drug for pain and fever.' },
                        ],
                      },
                    },
                    {
                      // Exact byte-duplicate from a different depositor — should be dropped.
                      ReferenceNumber: 2,
                      Value: {
                        StringWithMarkup: [
                          { String: 'Aspirin is a commonly used drug for pain and fever.' },
                        ],
                      },
                    },
                    {
                      ReferenceNumber: 3,
                      Value: {
                        StringWithMarkup: [
                          { String: 'Acetylsalicylic acid is a member of the benzoic acids.' },
                        ],
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      }),
    );

    const client = new PubChemClient();
    const descriptions = await client.getDescription(2244);

    // Two distinct entries: the duplicate Wikipedia repost is dropped.
    expect(descriptions).toHaveLength(2);
    expect(descriptions[0]).toEqual({
      source: 'DrugBank',
      text: 'Aspirin is a commonly used drug for pain and fever.',
    });
    expect(descriptions[1]).toEqual({
      source: 'ChEBI',
      text: 'Acetylsalicylic acid is a member of the benzoic acids.',
    });
  });

  it('keeps paraphrased descriptions that share a theme but differ in wording', async () => {
    // Real-world depositor descriptions rarely share an exact prefix; we should NOT collapse them.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Record: {
          RecordType: 'CID',
          RecordNumber: 2244,
          Reference: [
            { ReferenceNumber: 1, SourceName: 'A' },
            { ReferenceNumber: 2, SourceName: 'B' },
          ],
          Section: [
            {
              TOCHeading: 'Record Description',
              Information: [
                {
                  ReferenceNumber: 1,
                  Value: {
                    StringWithMarkup: [{ String: 'Aspirin is an NSAID used for pain.' }],
                  },
                },
                {
                  ReferenceNumber: 2,
                  Value: {
                    StringWithMarkup: [
                      { String: 'Aspirin is a non-steroidal anti-inflammatory used for pain.' },
                    ],
                  },
                },
              ],
            },
          ],
        },
      }),
    );

    const client = new PubChemClient();
    const descriptions = await client.getDescription(2244);

    expect(descriptions).toHaveLength(2);
  });

  it('preserves descriptions without source attribution when ReferenceNumber is missing', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Record: {
          RecordType: 'CID',
          RecordNumber: 1,
          Section: [
            {
              TOCHeading: 'Record Description',
              Information: [
                {
                  Value: {
                    StringWithMarkup: [{ String: 'A description without a reference.' }],
                  },
                },
              ],
            },
          ],
        },
      }),
    );

    const client = new PubChemClient();
    const descriptions = await client.getDescription(1);

    expect(descriptions).toEqual([{ text: 'A description without a reference.' }]);
  });

  it('returns an empty array when no Record Description section exists', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Record: {
          RecordType: 'CID',
          RecordNumber: 1,
          Section: [{ TOCHeading: 'Some Other Section' }],
        },
      }),
    );

    const client = new PubChemClient();
    const descriptions = await client.getDescription(1);

    expect(descriptions).toEqual([]);
  });

  it('returns an empty array when the API returns 404', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain' } }),
    );

    const client = new PubChemClient();
    const descriptions = await client.getDescription(999999999);

    expect(descriptions).toEqual([]);
  });

  it('case-insensitive dedup ignores whitespace differences', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Record: {
          RecordType: 'CID',
          RecordNumber: 1,
          Reference: [
            { ReferenceNumber: 1, SourceName: 'A' },
            { ReferenceNumber: 2, SourceName: 'B' },
          ],
          Section: [
            {
              TOCHeading: 'Record Description',
              Information: [
                {
                  ReferenceNumber: 1,
                  Value: { StringWithMarkup: [{ String: 'The Same Description Text Here' }] },
                },
                {
                  ReferenceNumber: 2,
                  Value: {
                    StringWithMarkup: [{ String: 'the   same\ndescription   text\there' }],
                  },
                },
              ],
            },
          ],
        },
      }),
    );

    const client = new PubChemClient();
    const descriptions = await client.getDescription(1);

    // Whitespace and casing differences alone should not bypass dedup.
    expect(descriptions).toHaveLength(1);
    expect(descriptions[0]!.source).toBe('A');
  });
});

describe('PubChemClient rejected fast-search query (#52)', () => {
  const rejected = () =>
    jsonResponse(
      { Fault: { Code: 'PUGREST.ServerError', Message: 'Search status indicates failure' } },
      500,
    );

  /** Captures the rejection a client call settles with. */
  const failureOf = (promise: Promise<unknown>) =>
    promise.then(
      () => {
        throw new Error('expected the search to reject');
      },
      (e: unknown) =>
        e as {
          code: number;
          message: string;
          data: { reason?: string; fault?: string; recovery?: { hint?: string } };
        },
    );

  it.each(['substructure', 'superstructure', 'similarity'] as const)(
    'maps the fault on a %s SMILES query to search_query_rejected with a SMILES hint',
    async (mode) => {
      fetchMock.mockResolvedValueOnce(rejected());

      const error = await failureOf(
        new PubChemClient().searchByStructure(mode, '*c1ccccc1', 'smiles', 90, 21),
      );

      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.message).toContain(mode);
      expect(error.message).toContain('SMILES');
      expect(error.data).toMatchObject({
        reason: 'search_query_rejected',
        fault: 'PUGREST.ServerError: Search status indicates failure',
      });
      expect(error.data.recovery?.hint).toMatch(/SMILES syntax/);
      expect(error.data.recovery?.hint).toContain('"*"');
    },
  );

  it('names the CID in the message and hint on a CID query', async () => {
    fetchMock.mockResolvedValueOnce(rejected());

    const error = await failureOf(
      new PubChemClient().searchByStructure('similarity', '999999999', 'cid', 90, 21),
    );

    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.message).toContain('CID 999999999');
    expect(error.data.reason).toBe('search_query_rejected');
    expect(error.data.recovery?.hint).toContain('pubchem_get_compound_details');
  });

  it('points a formula query at Hill notation', async () => {
    fetchMock.mockResolvedValueOnce(rejected());

    const error = await failureOf(new PubChemClient().searchByFormula('not-a-formula', false, 21));

    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.message).toContain('formula');
    expect(error.data.reason).toBe('search_query_rejected');
    expect(error.data.fault).toBe('PUGREST.ServerError: Search status indicates failure');
    expect(error.data.recovery?.hint).toContain('Hill notation');
  });

  it('maps the fault when it arrives on the ListKey poll of an async search', async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValueOnce(jsonResponse({ Waiting: { ListKey: 'abc123' } }));
      fetchMock.mockResolvedValueOnce(rejected());

      const pending = failureOf(
        new PubChemClient().searchByStructure('substructure', 'C1CC', 'smiles', undefined, 21),
      );
      await vi.advanceTimersByTimeAsync(1500);
      const error = await pending;

      expect(error.data.reason).toBe('search_query_rejected');
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('PubChemClient identifier lookups — CID 0 and rejected identifiers (#55, #56)', () => {
  const cidResponse = (cids: number[]) => jsonResponse({ IdentifierList: { CID: cids } });

  it('reads CID 0 — PubChem\'s "structure not in the database" — as no match', async () => {
    fetchMock.mockResolvedValueOnce(cidResponse([0]));

    const cids = await new PubChemClient().searchBySmiles(
      'FC(F)(F)C1=CC(=CC(=C1)C#CC#CC#CC2=CC=CC=N2)OCCCCCCCCBr',
    );

    expect(cids).toEqual([]);
  });

  it('drops CID 0 from any CID list while keeping the real CIDs', async () => {
    fetchMock.mockResolvedValueOnce(cidResponse([2244, 0, 3672]));

    expect(await new PubChemClient().searchByName('aspirin')).toEqual([2244, 3672]);
  });

  it('drops CID 0 from an async ListKey answer', async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockResolvedValueOnce(jsonResponse({ Waiting: { ListKey: 'k0' } }));
      fetchMock.mockResolvedValueOnce(cidResponse([0, 5, 6]));

      const pending = new PubChemClient().searchByInchiKey('BSYNRYMUTXBXSQ-UHFFFAOYSA-N');
      await vi.advanceTimersByTimeAsync(1500);

      expect(await pending).toEqual([5, 6]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks a 400 on an identifier lookup as a rejected identifier, keeping the fault', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          Fault: {
            Code: 'PUGREST.BadRequest',
            Message: 'Unable to standardize the given structure',
          },
        },
        400,
      ),
    );

    await expect(new PubChemClient().searchBySmiles('not-a-smiles')).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'identifier_rejected',
        fault: 'PUGREST.BadRequest: Unable to standardize the given structure',
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe('PubChemClient.searchByInchi (#80)', () => {
  const ASPIRIN = 'InChI=1S/C9H8O4/c1-6(10)13-8-5-3-2-4-7(8)9(11)12/h2-5H,1H3,(H,11,12)';
  const cidResponse = (cids: number[]) => jsonResponse({ IdentifierList: { CID: cids } });

  it.each([
    ['a standard InChI', ASPIRIN],
    ['a non-standard InChI', ASPIRIN.replace('InChI=1S/', 'InChI=1/')],
    ['a space-padded InChI', `  ${ASPIRIN}  `],
    ['a lowercased InChI', ASPIRIN.toLowerCase()],
  ])('POSTs %s to the inchi endpoint exactly as given', async (_label, inchi) => {
    fetchMock.mockResolvedValueOnce(cidResponse([2244]));

    expect(await new PubChemClient().searchByInchi(inchi)).toEqual([2244]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [input, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(input)).toBe(
      'https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/inchi/cids/JSON',
    );
    expect(init?.method).toBe('POST');
    expect(new Headers(init?.headers).get('Content-Type')).toBe(
      'application/x-www-form-urlencoded',
    );
    expect(new URLSearchParams(String(init?.body)).get('inchi')).toBe(inchi);
  });

  it('reads CID 0 — a valid InChI with no PubChem record — as no match', async () => {
    fetchMock.mockResolvedValueOnce(cidResponse([0]));

    expect(await new PubChemClient().searchByInchi('InChI=1S/C123H248/c1-3')).toEqual([]);
  });

  it('marks a 400 on an InChI lookup as a rejected identifier, keeping the fault', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          Fault: {
            Code: 'PUGREST.BadRequest',
            Message: 'Unable to standardize the given structure',
          },
        },
        400,
      ),
    );

    await expect(new PubChemClient().searchByInchi(ASPIRIN.toLowerCase())).rejects.toMatchObject({
      code: JsonRpcErrorCode.ValidationError,
      data: {
        reason: 'identifier_rejected',
        fault: 'PUGREST.BadRequest: Unable to standardize the given structure',
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

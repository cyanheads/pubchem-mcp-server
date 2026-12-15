/**
 * @fileoverview Extended client-level tests for PubChemClient.
 * Covers getSafetyData (GHS parsing), getClassification (pharmacology parsing),
 * getXrefs, getSynonyms, searchAssaysByTarget, error handling (5xx retry,
 * network errors, timeout), and property name normalization.
 * @module services/pubchem/pubchem-client-extended.test
 */

import { readFileSync } from 'node:fs';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PubChemClient } from '@/services/pubchem/pubchem-client.js';
import type { GHSClassification } from '@/services/pubchem/types.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function textResponse(text: string, status = 200): Response {
  return new Response(text, { status, headers: { 'Content-Type': 'text/plain' } });
}

/** PUG View's fault envelope. Both "no such CID" and "no data under this heading" arrive as
 * HTTP 404 PUGVIEW.NotFound — only Message separates them. */
function pugViewFault(message: string, status = 404): Response {
  return new Response(JSON.stringify({ Fault: { Code: 'PUGVIEW.NotFound', Message: message } }), {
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

// ── getSafetyData ─────────────────────────────────────────────────────

describe('PubChemClient.getSafetyData — GHS parsing', () => {
  it('parses signal word, pictograms, hazard statements, and precautionary statements', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Record: {
          RecordType: 'CID',
          RecordNumber: 2244,
          Reference: [{ ReferenceNumber: 1, SourceName: 'European Chemicals Agency' }],
          Section: [
            {
              TOCHeading: 'Safety and Hazards',
              Section: [
                {
                  TOCHeading: 'GHS Classification',
                  // Every entry names the reference that deposited it, as on the wire — the
                  // source is attributed through ReferenceNumber, not Reference[0].
                  Information: [
                    {
                      ReferenceNumber: 1,
                      Name: 'Signal',
                      Value: { StringWithMarkup: [{ String: 'Danger' }] },
                    },
                    {
                      ReferenceNumber: 1,
                      Name: 'Pictogram(s)',
                      Value: {
                        StringWithMarkup: [
                          {
                            String: 'GHS02 Flammable',
                            Markup: [{ Start: 0, Length: 5, Extra: 'GHS02', Type: 'Icon' }],
                          },
                        ],
                      },
                    },
                    {
                      // Verbatim from CID 2244 (aspirin). PubChem interposes the
                      // depositor-agreement percentage between the code and the colon, and
                      // appends the GHS hazard class in brackets.
                      ReferenceNumber: 1,
                      Name: 'GHS Hazard Statements',
                      Value: {
                        StringWithMarkup: [
                          {
                            String:
                              'H302 (95.6%): Harmful if swallowed [Warning Acute toxicity, oral]',
                          },
                          {
                            String:
                              'H315 (20.6%): Causes skin irritation [Warning Skin corrosion/irritation]',
                          },
                        ],
                      },
                    },
                    {
                      // Verbatim from CID 2244 (aspirin) — both strings, including the
                      // trailing "(click each P-code to see the statement)" prose PubChem
                      // appends to every list. Splitting on the delimiter and anchoring each
                      // token drops whichever code that prose is glued to.
                      ReferenceNumber: 1,
                      Name: 'Precautionary Statement Codes',
                      Value: {
                        StringWithMarkup: [
                          {
                            String:
                              'P261, P264, P264+P265, P270, P271, P280, P301+P317, P302+P352, P304+P340, P305+P351+P338, P319, P321, P330, P332+P317, P337+P317, P362+P364, P403+P233, P405, and P501 (click each P-code to see the statement)',
                          },
                          {
                            String:
                              'P203, P233, P260, P264, P264+P265, P270, P271, P280, P284, P301+P317, P304+P340, P305+P351+P338, P308+P316, P318, P319, P321, P330, P337+P317, P342+P316, P403, P405, and P501 (click each P-code to see the statement)',
                          },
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
    const result = await client.getSafetyData(2244);

    expect(result.status).toBe('ok');
    const ghs = (result as { status: 'ok'; ghs: GHSClassification }).ghs;
    expect(ghs.signalWord).toBe('Danger');
    expect(ghs.pictograms).toContain('Flammable');
    // The depositor-agreement percentage is skipped rather than failing the parse — requiring
    // the colon to follow the code immediately dropped every annotated statement.
    expect(ghs.hazardStatements).toContainEqual({
      code: 'H302',
      statement: 'Harmful if swallowed [Warning Acute toxicity, oral]',
    });
    expect(ghs.hazardStatements).toContainEqual({
      code: 'H315',
      statement: 'Causes skin irritation [Warning Skin corrosion/irritation]',
    });
    // Precautionary codes decode to their exact UN GHS Rev. 10 Annex 3 text via the table.
    expect(ghs.precautionaryStatements).toContainEqual({
      code: 'P261',
      statement: 'Avoid breathing dust/fume/gas/mist/vapours/spray.',
      decoded: true,
    });
    // P280 carries the current Rev. 10 form — adds hearing protection and the trailing "/…".
    expect(ghs.precautionaryStatements).toContainEqual({
      code: 'P280',
      statement:
        'Wear protective gloves/protective clothing/eye protection/face protection/hearing protection/…',
      decoded: true,
    });
    // A P316-family code (Rev. 8+, actively deposited by PubChem) decodes to its Rev. 10 text.
    expect(ghs.precautionaryStatements).toContainEqual({
      code: 'P318',
      statement: 'IF exposed or concerned, get medical advice.',
      decoded: true,
    });
    // Combined `+` codes (pairs and triples) are preserved as single entries, each decoded to
    // one statement.
    expect(ghs.precautionaryStatements).toContainEqual({
      code: 'P264+P265',
      statement: 'Wash hands thoroughly after handling. Do not touch eyes.',
      decoded: true,
    });
    expect(ghs.precautionaryStatements).toContainEqual({
      code: 'P305+P351+P338',
      statement:
        'IF IN EYES: Rinse cautiously with water for several minutes. Remove contact lenses, if present and easy to do. Continue rinsing.',
      decoded: true,
    });
    // Codes with no Rev. 10 text report decoded:false alongside the "" fallback (#34), so a
    // consumer can tell an undecoded code from a statement the depositor left empty:
    // P321 (free-fill first-aid reference) and P501 (free-fill disposal method).
    expect(ghs.precautionaryStatements).toContainEqual({
      code: 'P321',
      statement: '',
      decoded: false,
    });
    // P501 is the final code in both lists, so the appended prose is glued to it — it must
    // still be reported rather than dropped along with the prose.
    expect(ghs.precautionaryStatements).toContainEqual({
      code: 'P501',
      statement: '',
      decoded: false,
    });
    // The terminal Oxford "and" and the trailing prose contribute no codes of their own.
    const codes = ghs.precautionaryStatements.map((p) => p.code);
    expect(codes).not.toContain('and P501');
    expect(codes.every((c) => /^P\d{3}(\+P\d{3})*$/.test(c))).toBe(true);
    expect(ghs.source).toBe('European Chemicals Agency');
  });

  /** Builds a minimal GHS record around one hazard-statement list and one precautionary list. */
  function ghsRecord(cid: number, hazards: string[], precautionary: string[]) {
    return {
      Record: {
        RecordType: 'CID',
        RecordNumber: cid,
        Section: [
          {
            TOCHeading: 'GHS Classification',
            Information: [
              { Name: 'Signal', Value: { StringWithMarkup: [{ String: 'Danger' }] } },
              {
                Name: 'GHS Hazard Statements',
                Value: { StringWithMarkup: hazards.map((String_) => ({ String: String_ })) },
              },
              {
                Name: 'Precautionary Statement Codes',
                Value: { StringWithMarkup: precautionary.map((String_) => ({ String: String_ })) },
              },
            ],
          },
        ],
      },
    };
  }

  it('keeps the final P-code when PubChem appends prose to the list', async () => {
    // Verbatim from CID 702 (ethanol). The list ends "…, and P501 (click each P-code to see
    // the statement)" — the prose is attached to the last code, not to a token of its own.
    const ghs = await ghsFrom(
      ghsRecord(
        702,
        ['H225: Highly Flammable liquid and vapor [Danger Flammable liquids]'],
        [
          'P210, P233, P240, P241, P242, P243, P280, P303+P361+P353, P370+P378, P403+P235, and P501 (click each P-code to see the statement)',
        ],
      ),
      702,
    );

    expect(ghs.precautionaryStatements.map((p) => p.code)).toEqual([
      'P210',
      'P233',
      'P240',
      'P241',
      'P242',
      'P243',
      'P280',
      'P303+P361+P353',
      'P370+P378',
      'P403+P235',
      'P501',
    ]);
  });

  it('extracts P-codes independently of the delimiter and the appended wording', async () => {
    // The parse must not depend on commas or on the exact prose PubChem appends, so a change
    // to either costs no data.
    const ghs = await ghsFrom(
      ghsRecord(
        1,
        ['H302: Harmful if swallowed'],
        ['P210; P264+P265; P405; P501 (see each P-code for the full statement text)'],
      ),
      1,
    );

    expect(ghs.precautionaryStatements.map((p) => p.code)).toEqual([
      'P210',
      'P264+P265',
      'P405',
      'P501',
    ]);
  });

  /** The precautionary entries of a record whose one code list is `codes`. */
  const decodeCodes = async (codes: string[]) =>
    (await ghsFrom(ghsRecord(9554, ['H302: Harmful if swallowed'], [codes.join(', ')]), 9554))
      .precautionaryStatements;

  it.each([
    ['P264+P265', 'Wash hands thoroughly after handling. Do not touch eyes.'],
    ['P301+P316', 'IF SWALLOWED: Get emergency medical help immediately.'],
    ['P301+P317', 'IF SWALLOWED: Get medical help.'],
    ['P301+P330+P331', 'IF SWALLOWED: Rinse mouth. Do NOT induce vomiting.'],
    ['P302+P334', 'IF ON SKIN: Immerse in cool water [or wrap in wet bandages].'],
    ['P302+P352', 'IF ON SKIN: Wash with plenty of water/…'],
    [
      'P303+P361+P353',
      'IF ON SKIN (or hair): Take off immediately all contaminated clothing. Rinse affected areas with water [or shower].',
    ],
    ['P304+P340', 'IF INHALED: Remove person to fresh air and keep comfortable for breathing.'],
    [
      'P305+P351+P338',
      'IF IN EYES: Rinse cautiously with water for several minutes. Remove contact lenses, if present and easy to do. Continue rinsing.',
    ],
    [
      'P305+P354+P338',
      'IF IN EYES: Immediately rinse with water for several minutes. Remove contact lenses, if present and easy to do. Continue rinsing.',
    ],
    ['P308+P316', 'IF exposed or concerned: Get emergency medical help immediately.'],
    ['P332+P317', 'If skin irritation occurs: Get medical help.'],
    ['P333+P317', 'If skin irritation or rash occurs: Get medical help.'],
    ['P337+P317', 'If eye irritation persists: Get medical help.'],
    ['P342+P316', 'If experiencing respiratory symptoms: Get emergency medical help immediately.'],
    ['P361+P364', 'Take off immediately all contaminated clothing and wash it before reuse.'],
    ['P362+P364', 'Take off contaminated clothing and wash it before reuse.'],
    ['P402+P404', 'Store in a dry place. Store in a closed container.'],
    ['P403+P233', 'Store in a well-ventilated place. Keep container tightly closed.'],
    ['P403+P235', 'Store in a well-ventilated place. Keep cool.'],
    ['P410+P403', 'Protect from sunlight. Store in a well-ventilated place.'],
  ])('decodes the combined code %s to its standard text', async (code, statement) => {
    expect(await decodeCodes([code])).toEqual([{ code, statement, decoded: true }]);
  });

  it('decodes a combined code from its component statements (#124)', async () => {
    expect(
      await decodeCodes([
        'P302+P361+P354',
        'P302+P317',
        'P306+P360',
        'P370+P376',
        'P370+P372+P380+P373',
      ]),
    ).toEqual([
      {
        code: 'P302+P361+P354',
        statement:
          'IF ON SKIN: Take off immediately all contaminated clothing. Immediately rinse with water for several minutes.',
        decoded: true,
      },
      { code: 'P302+P317', statement: 'IF ON SKIN: Get medical help.', decoded: true },
      {
        code: 'P306+P360',
        statement:
          'IF ON CLOTHING: Rinse immediately contaminated clothing and skin with plenty of water before removing clothes.',
        decoded: true,
      },
      {
        code: 'P370+P376',
        statement: 'In case of fire: Stop leak if safe to do so.',
        decoded: true,
      },
      {
        code: 'P370+P372+P380+P373',
        statement:
          'In case of fire: Explosion risk. Evacuate area. DO NOT fight fire when fire reaches explosives.',
        decoded: true,
      },
    ]);
  });

  it('leaves a combined code undecoded when any one component has no text, wherever it sits', async () => {
    const codes = ['P370+P378', 'P371+P380+P375', 'P301+P310+P331', 'P321+P352'];
    expect(await decodeCodes(codes)).toEqual(
      codes.map((code) => ({ code, statement: '', decoded: false })),
    );
  });

  it('parses hazard statements carrying a depositor-agreement percentage', async () => {
    // Verbatim from CID 962 (water), whose depositors report only the annotated form — the
    // record surfaced zero hazard statements because every one failed the parse.
    const ghs = await ghsFrom(
      ghsRecord(
        962,
        [
          'H315 (100%): Causes skin irritation [Warning Skin corrosion/irritation]',
          'H319 (100%): Causes serious eye irritation [Warning Serious eye damage/eye irritation]',
          'H335 (100%): May cause respiratory irritation [Warning Specific target organ toxicity, single exposure; Respiratory tract irritation]',
        ],
        ['P261, P264, P271, P280, and P501 (click each P-code to see the statement)'],
      ),
      962,
    );

    expect(ghs.hazardStatements.map((h) => h.code)).toEqual(['H315', 'H319', 'H335']);
    expect(ghs.hazardStatements[0]!.statement).toBe(
      'Causes skin irritation [Warning Skin corrosion/irritation]',
    );
  });

  it('still parses a hazard statement with no percentage annotation', async () => {
    const ghs = await ghsFrom(
      ghsRecord(1, ['H302: Harmful if swallowed [Warning Acute toxicity, oral]'], []),
      1,
    );

    expect(ghs.hazardStatements).toEqual([
      { code: 'H302', statement: 'Harmful if swallowed [Warning Acute toxicity, oral]' },
    ]);
  });

  it('parses subcategory-suffixed codes and asterisk-annotated statements', async () => {
    // Verbatim shapes from CID 23954 (H361f), CID 24261 (H350i), CID 887 (H360FD) and the
    // asterisk marker CID 241/887 carry. A suffixed code names a narrower classification than
    // its base, and on CID 23954 H361f is deposited with no bare H361 to fall back on.
    const ghs = await ghsFrom(
      ghsRecord(
        23954,
        [
          'H361f: Suspected of damaging fertility [Warning Reproductive toxicity]',
          'H350i: May cause cancer by inhalation [Danger Carcinogenicity]',
          'H360FD (100%): May damage fertility; May damage the unborn child [Danger Reproductive toxicity]',
          'H370 **: Causes damage to organs [Danger Specific target organ toxicity, single exposure]',
          'H361d ***: Suspected of damaging the unborn child [Warning Reproductive toxicity]',
        ],
        [],
      ),
      23954,
    );

    expect(ghs.hazardStatements).toEqual([
      {
        code: 'H361f',
        statement: 'Suspected of damaging fertility [Warning Reproductive toxicity]',
      },
      { code: 'H350i', statement: 'May cause cancer by inhalation [Danger Carcinogenicity]' },
      {
        code: 'H360FD',
        statement:
          'May damage fertility; May damage the unborn child [Danger Reproductive toxicity]',
      },
      {
        code: 'H370',
        statement:
          'Causes damage to organs [Danger Specific target organ toxicity, single exposure]',
      },
      {
        code: 'H361d',
        statement: 'Suspected of damaging the unborn child [Warning Reproductive toxicity]',
      },
    ]);
  });

  it('parses an unterminated asterisk run in linear time', async () => {
    // The annotation group used to nest `\*+` inside a `*` loop, so a code followed by a
    // run of asterisks and no `:` separator forced the engine to try every partition of
    // that run — 26ms at 24 asterisks, doubling with each one added. A depositor field of
    // this shape would pin the event loop for the life of the process.
    const statement = `H370 ${'*'.repeat(5000)}`;
    fetchMock.mockResolvedValueOnce(jsonResponse(ghsRecord(241, [statement], [])));

    const client = new PubChemClient();
    const started = performance.now();
    const result = await client.getSafetyData(241);
    const elapsedMs = performance.now() - started;

    // No separator, so nothing parses out of it — the point is that it returns at all.
    const ghs = (result as { status: 'ok'; ghs: GHSClassification }).ghs;
    expect(ghs.hazardStatements).toEqual([]);
    expect(elapsedMs).toBeLessThan(200);
  });

  it('keeps a suffixed code distinct from its base code', async () => {
    // H360 and H360D are different classifications, so dedup-by-code must not collapse them.
    const ghs = await ghsFrom(
      ghsRecord(
        6228,
        [
          'H360: May damage fertility or the unborn child [Danger Reproductive toxicity]',
          'H360D: May damage the unborn child [Danger Reproductive toxicity]',
        ],
        [],
      ),
      6228,
    );

    expect(ghs.hazardStatements.map((h) => h.code)).toEqual(['H360', 'H360D']);
  });

  // #42 — PUG View answers both 404 outcomes as PUGVIEW.NotFound. Collapsing them made a
  // mistyped CID indistinguishable from a real compound carrying no safety classification.
  // An unrecognizable 404 falls back to no_ghs_data: understating what is known beats sending
  // the caller after a "wrong" CID that is fine.
  it.each([
    [
      'no GHS Classification section exists',
      () =>
        jsonResponse({
          Record: {
            RecordType: 'CID',
            RecordNumber: 999,
            Section: [{ TOCHeading: 'Names and Identifiers' }],
          },
        }),
      'no_ghs_data',
    ],
    [
      'the GHS section has no parseable data',
      () =>
        jsonResponse({
          Record: {
            RecordType: 'CID',
            RecordNumber: 1,
            Section: [{ TOCHeading: 'GHS Classification', Information: [] }],
          },
        }),
      'no_ghs_data',
    ],
    ['PUG View has no record for the CID', () => pugViewFault('No record found'), 'cid_not_found'],
    [
      'the CID exists but the heading carries no data',
      () => pugViewFault('No data found'),
      'no_ghs_data',
    ],
    [
      'a 404 carries no recognizable fault message',
      () => textResponse('Not Found', 404),
      'no_ghs_data',
    ],
  ])('reports the right status when %s', async (_label, respond, status) => {
    fetchMock.mockResolvedValueOnce(respond());

    const result = await new PubChemClient().getSafetyData(999999999);

    expect(result).toEqual({ status });
  });

  it('deduplicates hazard statement codes across depositors', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Record: {
          RecordType: 'CID',
          RecordNumber: 1,
          Section: [
            {
              TOCHeading: 'GHS Classification',
              Section: [
                {
                  TOCHeading: 'GHS Classification',
                  Information: [
                    {
                      Name: 'Signal',
                      Value: { StringWithMarkup: [{ String: 'Warning' }] },
                    },
                    {
                      Name: 'GHS Hazard Statements',
                      Value: {
                        StringWithMarkup: [
                          { String: 'H302: Harmful if swallowed' },
                          // Duplicate from another depositor
                          { String: 'H302: Harmful if swallowed' },
                        ],
                      },
                    },
                    {
                      Name: 'GHS Hazard Statements',
                      Value: {
                        StringWithMarkup: [{ String: 'H302: Harmful if swallowed' }],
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
    const result = await client.getSafetyData(1);

    expect(result.status).toBe('ok');
    const ghs = (result as { status: 'ok'; ghs: GHSClassification }).ghs;
    // H302 must appear only once
    expect(ghs.hazardStatements.filter((h) => h.code === 'H302')).toHaveLength(1);
  });
});

// ── getSafetyData — per-source classifications ───────────────────────

/** Captured PUG View `heading=GHS+Classification` responses (2026-10-14), `Record.Reference`
 * trimmed to the fields the parser reads; `Section` is verbatim. */
const FIXTURES = new URL('../../fixtures/', import.meta.url);

type PugViewFixture = {
  Record: {
    Reference: Array<{ ReferenceNumber: number; SourceName: string; Name?: string }>;
    Section: Array<Record<string, unknown>>;
  };
};

function ghsFixture(cid: number): PugViewFixture {
  return JSON.parse(readFileSync(new URL(`ghs-${cid}.json`, FIXTURES), 'utf8')) as PugViewFixture;
}

/** The fixture's GHS Classification `Information` array (Safety and Hazards > Hazards
 * Identification > GHS Classification on every captured record). */
function ghsInformation(record: PugViewFixture): Array<{ ReferenceNumber?: number }> {
  const find = (sections: Array<Record<string, unknown>>): Array<{ ReferenceNumber?: number }> => {
    for (const s of sections) {
      if (s.TOCHeading === 'GHS Classification') {
        return s.Information as Array<{ ReferenceNumber?: number }>;
      }
      if (s.Section) {
        const found = find(s.Section as Array<Record<string, unknown>>);
        if (found.length > 0) return found;
      }
    }
    return [];
  };
  return find(record.Record.Section);
}

/** Replace the fixture's GHS `Information` array in place. */
function setGhsInformation(record: PugViewFixture, infos: Array<{ ReferenceNumber?: number }>) {
  const current = ghsInformation(record);
  current.splice(0, current.length, ...infos);
}

const baseline = JSON.parse(
  readFileSync(new URL('ghs-toplevel-baseline.json', FIXTURES), 'utf8'),
) as Record<
  string,
  Pick<GHSClassification, 'pictograms' | 'hazardStatements' | 'precautionaryStatements'>
>;

async function safetyFrom(record: unknown, cid: number) {
  fetchMock.mockResolvedValueOnce(jsonResponse(record));
  return await new PubChemClient().getSafetyData(cid);
}

async function ghsFrom(record: unknown, cid: number): Promise<GHSClassification> {
  const result = await safetyFrom(record, cid);
  expect(result.status).toBe('ok');
  return (result as { status: 'ok'; ghs: GHSClassification }).ghs;
}

describe('PubChemClient.getSafetyData — per-source classifications (#63)', () => {
  // Characterization: the merged top-level unions are part of the contract and must not move.
  // The baseline file is the pre-change parser's own output over these fixtures.
  it.each([702, 2244, 5743])(
    'keeps the top-level pictogram, hazard, and precautionary unions for CID %i',
    async (cid) => {
      const ghs = await ghsFrom(ghsFixture(cid), cid);

      expect({
        pictograms: ghs.pictograms,
        hazardStatements: ghs.hazardStatements,
        precautionaryStatements: ghs.precautionaryStatements,
      }).toStrictEqual(baseline[String(cid)]);
    },
  );

  it('fetches only the GHS Classification heading', async () => {
    await ghsFrom(ghsFixture(5743), 5743);

    const url = new URL(String(fetchMock.mock.calls[0]?.[0]));
    expect(url.hostname).toBe('pubchem.ncbi.nlm.nih.gov');
    expect(url.pathname).toBe('/rest/pug_view/data/compound/5743/JSON');
    expect(url.searchParams.get('heading')).toBe('GHS Classification');
  });

  it("returns each source's classification intact for ethanol (CID 702)", async () => {
    const ghs = await ghsFrom(ghsFixture(702), 702);
    const classifications = ghs.classifications;

    expect(classifications).toHaveLength(11);
    // EU harmonised classification: H225 only, no notifier percentage on a regulation.
    expect(classifications[0]).toStrictEqual({
      source: 'Regulation (EC) No 1272/2008 of the European Parliament and of the Council',
      sourceRecord: 'ethanol; ethyl alcohol',
      signalWord: 'Danger',
      pictograms: ['Flammable'],
      hazardCodes: [{ code: 'H225' }],
    });
    // ECHA aggregate keeps the agreement percentages verbatim and the notification count.
    expect(classifications[1]).toMatchObject({
      source: 'European Chemicals Agency (ECHA)',
      sourceRecord: 'Ethanol (EC: 200-578-6)',
      signalWord: 'Danger',
      pictograms: ['Flammable', 'Irritant'],
    });
    expect(classifications[1]!.hazardCodes).toStrictEqual([
      { code: 'H225', agreement: '> 99.9%' },
      { code: 'H319', agreement: '37.7%' },
    ]);
    expect(classifications[1]!.notifications).toBe(
      'Aggregated GHS information provided per 13886 reports by companies from 79 notifications to the ECHA C&L Inventory. Each notification may be associated with multiple companies.',
    );
    // A single-company ECHA notification is a separate classification with its own 100%.
    expect(classifications[2]).toMatchObject({
      sourceRecord: 'Alcohol',
      signalWord: 'Warning',
      hazardCodes: [
        { code: 'H319', agreement: '100%' },
        { code: 'H412', agreement: '100%' },
      ],
      notifications:
        'The GHS information provided by 1 company from 1 notification to the ECHA C&L Inventory.',
    });
    // Classifications follow PubChem's order.
    expect(classifications.map((c) => c.source)).toEqual([
      'Regulation (EC) No 1272/2008 of the European Parliament and of the Council',
      'European Chemicals Agency (ECHA)',
      'European Chemicals Agency (ECHA)',
      'European Chemicals Agency (ECHA)',
      'European Chemicals Agency (ECHA)',
      'European Chemicals Agency (ECHA)',
      'NITE-CMC',
      'NITE-CMC',
      'NITE-CMC',
      'Hazardous Chemical Information System (HCIS), Safe Work Australia',
      'Hazardous Substances Data Bank (HSDB)',
    ]);
    expect(classifications.some((c) => c.notClassified)).toBe(false);
  });

  it('attributes a minority hazard code to the one classification that made it (CID 702 H350)', async () => {
    const ghs = await ghsFrom(ghsFixture(702), 702);
    const withH350 = ghs.classifications.filter((c) =>
      c.hazardCodes.some((h) => h.code === 'H350'),
    );

    expect(withH350).toHaveLength(1);
    expect(withH350[0]).toMatchObject({
      source: 'NITE-CMC',
      sourceRecord: 'Ethanol - FY2013 (Revised classification)',
    });
    // Still in the top-level union.
    expect(ghs.hazardStatements.map((h) => h.code)).toContain('H350');
  });

  it('credits source to the GHS contributors only, never Reference[0]', async () => {
    const dexamethasone = await ghsFrom(ghsFixture(5743), 5743);
    expect(dexamethasone.source).toBe('European Chemicals Agency (ECHA)');

    // CID 8929's Reference[0] is the Emergency Response Guidebook, which deposits no GHS entry.
    const record = ghsFixture(8929);
    expect(record.Record.Reference[0]!.SourceName).toBe('Emergency Response Guidebook (ERG)');
    const cyanide = await ghsFrom(record, 8929);
    expect(cyanide.source).toBe(
      'European Chemicals Agency (ECHA); NITE-CMC; Hazardous Chemical Information System (HCIS), Safe Work Australia',
    );

    // Distinct sources, PubChem order, five ECHA classifications named once.
    const ethanol = await ghsFrom(ghsFixture(702), 702);
    expect(ethanol.source).toBe(
      'Regulation (EC) No 1272/2008 of the European Parliament and of the Council; European Chemicals Agency (ECHA); NITE-CMC; Hazardous Chemical Information System (HCIS), Safe Work Australia; Hazardous Substances Data Bank (HSDB)',
    );
  });

  it('reports the most severe signal word regardless of block order (CID 2244)', async () => {
    const ghs = await ghsFrom(ghsFixture(2244), 2244);
    expect(ghs.signalWord).toBe('Danger');
    // The ECHA aggregate's own label says Warning — kept on its classification.
    expect(ghs.classifications[0]).toMatchObject({
      source: 'European Chemicals Agency (ECHA)',
      signalWord: 'Warning',
    });

    // Reverse the classification blocks so the ECHA Warning block is read last.
    const reversed = ghsFixture(2244);
    const infos = ghsInformation(reversed);
    const order = [...new Set(infos.map((i) => i.ReferenceNumber))].reverse();
    setGhsInformation(
      reversed,
      order.flatMap((ref) => infos.filter((i) => i.ReferenceNumber === ref)),
    );
    expect(ghsInformation(reversed).at(-1)?.ReferenceNumber).toBe(51);

    const reversedGhs = await ghsFrom(reversed, 2244);
    expect(reversedGhs.signalWord).toBe('Danger');
    expect(reversedGhs.classifications.at(-1)).toMatchObject({ signalWord: 'Warning' });
  });

  it('keeps a classification that carries no signal word (CID 241, NITE-CMC FY2014)', async () => {
    const ghs = await ghsFrom(ghsFixture(241), 241);
    const fy2014 = ghs.classifications.find(
      (c) => c.sourceRecord === 'Benzene - FY2014 (Revised classification)',
    );

    expect(fy2014).toBeDefined();
    expect(fy2014).not.toHaveProperty('signalWord');
    expect(fy2014!.hazardCodes.map((h) => h.code)).toEqual(['H401', 'H411']);
    expect(ghs.classifications).toHaveLength(7);
  });

  it('reads the agreement annotation and ignores asterisk markers', async () => {
    // Sparse shape: no ReferenceNumber, no Reference list — one classification, no source.
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Record: {
          RecordType: 'CID',
          RecordNumber: 23954,
          Section: [
            {
              TOCHeading: 'GHS Classification',
              Information: [
                {
                  Name: 'GHS Hazard Statements',
                  Value: {
                    StringWithMarkup: [
                      { String: 'H361f: Suspected of damaging fertility' },
                      {
                        String: 'H360FD (100%): May damage fertility; May damage the unborn child',
                      },
                      { String: 'H370 **: Causes damage to organs' },
                      { String: 'H370 (12.5%) *: Causes damage to organs' },
                    ],
                  },
                },
              ],
            },
          ],
        },
      }),
    );

    const result = await new PubChemClient().getSafetyData(23954);
    const ghs = (result as { status: 'ok'; ghs: GHSClassification }).ghs;

    expect(ghs.classifications).toHaveLength(1);
    expect(ghs.classifications[0]).not.toHaveProperty('source');
    expect(ghs.source).toBeUndefined();
    // First occurrence of a code wins within one classification, as in the top-level union.
    expect(ghs.classifications[0]!.hazardCodes).toStrictEqual([
      { code: 'H361f' },
      { code: 'H360FD', agreement: '100%' },
      { code: 'H370' },
    ]);
    // The top-level statements never carry the annotation.
    expect(ghs.hazardStatements).toStrictEqual([
      { code: 'H361f', statement: 'Suspected of damaging fertility' },
      { code: 'H360FD', statement: 'May damage fertility; May damage the unborn child' },
      { code: 'H370', statement: 'Causes damage to organs' },
    ]);
  });
});

describe('PubChemClient.getSafetyData — ECHA "Not Classified" verdicts (#71)', () => {
  it('reports not_classified for D-glucose (CID 5793), every block a verdict', async () => {
    const result = await safetyFrom(ghsFixture(5793), 5793);

    expect(result.status).toBe('not_classified');
    const ghs = (result as { status: 'not_classified'; ghs: GHSClassification }).ghs;
    expect(ghs.classifications).toStrictEqual([
      {
        source: 'European Chemicals Agency (ECHA)',
        sourceRecord: 'Glucose (EC: 200-075-1)',
        pictograms: [],
        hazardCodes: [],
        notClassified: true,
        notifications:
          'Reported as not meeting GHS hazard criteria by 946 of 969 companies (only 2.4% companies provided GHS information).',
      },
      {
        source: 'European Chemicals Agency (ECHA)',
        sourceRecord: 'D-Glucose (EC: 807-615-0)',
        pictograms: [],
        hazardCodes: [],
        notClassified: true,
        notifications: 'Reported as not meeting GHS hazard criteria by 3 of 3 companies.',
      },
      {
        // This block deposits no notifications summary; the verdict line still carries counts.
        source: 'European Chemicals Agency (ECHA)',
        sourceRecord: 'D-glucose (EC: 218-914-5)',
        pictograms: [],
        hazardCodes: [],
        notClassified: true,
        notifications: 'Reported as not meeting GHS hazard criteria by 1 of 1 companies.',
      },
    ]);
    expect(ghs.signalWord).toBeUndefined();
    expect(ghs.pictograms).toEqual([]);
    expect(ghs.hazardStatements).toEqual([]);
    expect(ghs.precautionaryStatements).toEqual([]);
    expect(ghs.source).toBe('European Chemicals Agency (ECHA)');
  });

  it('reports not_classified for folic acid (CID 135398658) with the notifier counts', async () => {
    const result = await safetyFrom(ghsFixture(135398658), 135398658);

    expect(result.status).toBe('not_classified');
    const ghs = (result as { status: 'not_classified'; ghs: GHSClassification }).ghs;
    expect(ghs.classifications).toHaveLength(1);
    expect(ghs.classifications[0]).toMatchObject({
      notClassified: true,
      hazardCodes: [],
      notifications:
        'Reported as not meeting GHS hazard criteria by 188 of 203 companies (only 7.4% companies provided GHS information).',
    });
  });

  it('keeps ok and flags the verdict block when hazard classifications sit beside it', async () => {
    // Ethanol's 11 classifications plus folic acid's not-classified ECHA block, renumbered.
    const mixed = ghsFixture(702);
    const verdict = ghsFixture(135398658);
    const verdictBlock = ghsInformation(verdict).map((info) => ({ ...info, ReferenceNumber: 900 }));
    setGhsInformation(mixed, [...ghsInformation(mixed), ...verdictBlock]);
    mixed.Record.Reference.push({
      ReferenceNumber: 900,
      SourceName: 'European Chemicals Agency (ECHA)',
      Name: 'Folic acid (EC: 200-419-0)',
    });

    const result = await safetyFrom(mixed, 702);

    expect(result.status).toBe('ok');
    const ghs = (result as { status: 'ok'; ghs: GHSClassification }).ghs;
    expect(ghs.classifications).toHaveLength(12);
    expect(ghs.classifications.at(-1)).toMatchObject({
      sourceRecord: 'Folic acid (EC: 200-419-0)',
      notClassified: true,
      hazardCodes: [],
    });
    expect(ghs.classifications.filter((c) => c.notClassified)).toHaveLength(1);
    // The verdict changes none of the merged top-level fields.
    expect(ghs.signalWord).toBe('Danger');
    expect({
      pictograms: ghs.pictograms,
      hazardStatements: ghs.hazardStatements,
      precautionaryStatements: ghs.precautionaryStatements,
    }).toStrictEqual(baseline['702']);
  });

  it('keeps no_ghs_data and cid_not_found for the two 404 faults', async () => {
    fetchMock.mockResolvedValueOnce(pugViewFault('No data found'));
    expect(await new PubChemClient().getSafetyData(11979316)).toEqual({ status: 'no_ghs_data' });

    fetchMock.mockResolvedValueOnce(pugViewFault('No record found'));
    expect(await new PubChemClient().getSafetyData(999999999)).toEqual({
      status: 'cid_not_found',
    });
  });
});

// ── getClassification ─────────────────────────────────────────────────

describe('PubChemClient.getClassification — pharmacology parsing', () => {
  it('parses FDA classes, mechanisms, MeSH, and ATC codes', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Record: {
          RecordType: 'CID',
          RecordNumber: 2244,
          Section: [
            {
              TOCHeading: 'Pharmacology and Biochemistry',
              Section: [
                {
                  // PubChem's real shapes — individual ("<Type> [TAG] - <Name>") and
                  // combined ("<Name> [TAG]; …"); either alone covers all classes.
                  TOCHeading: 'FDA Pharmacological Classification',
                  Information: [
                    {
                      Value: {
                        StringWithMarkup: [
                          { String: 'Mechanisms of Action [MoA] - Cyclooxygenase Inhibitors' },
                          {
                            String:
                              'Established Pharmacologic Class [EPC] - Nonsteroidal Anti-inflammatory Drug',
                          },
                          {
                            String: 'Physiologic Effects [PE] - Decreased Prostaglandin Production',
                          },
                          {
                            String:
                              'Chemical Structure [CS] - Anti-Inflammatory Agents, Non-Steroidal',
                          },
                          {
                            String:
                              'Anti-Inflammatory Agents, Non-Steroidal [CS]; Nonsteroidal Anti-inflammatory Drug [EPC]; Cyclooxygenase Inhibitors [MoA]; Platelet Aggregation Inhibitor [EPC]; Decreased Prostaglandin Production [PE]',
                          },
                        ],
                      },
                    },
                  ],
                },
                {
                  // PubChem's real shape: the class name in Name, its MeSH scope note as the value.
                  TOCHeading: 'MeSH Pharmacological Classification',
                  Information: [
                    {
                      ReferenceNumber: 293,
                      Name: 'Platelet Aggregation Inhibitors',
                      Value: {
                        StringWithMarkup: [
                          {
                            String:
                              'Drugs or agents which antagonize or impair any mechanism leading to blood platelet aggregation, whether during the phases of activation and shape change or following the dense-granule release reaction and stimulation of the prostaglandin-thromboxane system.',
                          },
                        ],
                      },
                    },
                    {
                      ReferenceNumber: 295,
                      Name: 'Antipyretics',
                      Value: {
                        StringWithMarkup: [
                          { String: 'Drugs that are used to reduce body temperature in fever.' },
                        ],
                      },
                    },
                  ],
                },
                {
                  TOCHeading: 'ATC Code',
                  Information: [
                    {
                      Value: {
                        StringWithMarkup: [
                          { String: 'N02BA01 - Acetylsalicylic acid' },
                          { String: 'B01AC06 - Acetylsalicylic acid' },
                          { String: 'N' }, // non-leaf code, should be skipped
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
    const result = await client.getClassification(2244);

    expect(result).not.toBeNull();
    // EPC → fdaClasses (the "Platelet Aggregation Inhibitor" class only appears in the
    // combined shape, proving both parses land); MoA → fdaMechanisms.
    expect(result!.fdaClasses).toContain('Nonsteroidal Anti-inflammatory Drug');
    expect(result!.fdaClasses).toContain('Platelet Aggregation Inhibitor');
    expect(result!.fdaMechanisms).toContain('Cyclooxygenase Inhibitors');
    // CS and PE have no output field — they must not leak into fdaClasses or fdaMechanisms.
    expect(result!.fdaClasses).not.toContain('Anti-Inflammatory Agents, Non-Steroidal');
    expect(result!.fdaClasses).not.toContain('Decreased Prostaglandin Production');
    expect(result!.fdaMechanisms).not.toContain('Decreased Prostaglandin Production');
    expect(result!.meshClasses).toEqual([
      {
        name: 'Platelet Aggregation Inhibitors',
        description:
          'Drugs or agents which antagonize or impair any mechanism leading to blood platelet aggregation, whether during the phases of activation and shape change or following the dense-granule release reaction and stimulation of the prostaglandin-thromboxane system.',
      },
      {
        name: 'Antipyretics',
        description: 'Drugs that are used to reduce body temperature in fever.',
      },
    ]);
    expect(result!.atcCodes.map((a) => a.code)).toContain('N02BA01');
    expect(result!.atcCodes.map((a) => a.code)).toContain('B01AC06');
  });

  it('returns null when no relevant sections exist', async () => {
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
    const result = await client.getClassification(1);

    expect(result).toBeNull();
  });

  it('returns null on 404', async () => {
    fetchMock.mockResolvedValueOnce(textResponse('Not Found', 404));

    const client = new PubChemClient();
    const result = await client.getClassification(999999999);

    expect(result).toBeNull();
  });

  it('deduplicates FDA classes', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Record: {
          RecordType: 'CID',
          RecordNumber: 1,
          Section: [
            {
              TOCHeading: 'FDA Pharmacological Classification',
              Information: [
                {
                  Value: {
                    StringWithMarkup: [
                      {
                        String: 'NSAID [EPC]; NSAID [EPC]; COX Inhibitor [MoA]',
                      },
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
    const result = await client.getClassification(1);

    if (result) {
      const nSaidCount = result.fdaClasses.filter((c) => c === 'NSAID').length;
      expect(nSaidCount).toBe(1);
    }
  });
});

// ── getClassification: MeSH (#95) ─────────────────────────────────────

/**
 * Real PUG View `MeSH Pharmacological Classification` sections for celecoxib (2662), aspirin
 * (2244) and haloperidol (3559), as the `Pharmacology and Biochemistry` heading returns them,
 * trimmed to the fields the parser reads: one `Information` entry per class, the class name in
 * `Name` and its MeSH scope note as the entry's one value string.
 */
type MeshInformation = {
  Name?: string;
  ReferenceNumber?: number;
  Value: { StringWithMarkup?: Array<{ String?: string; Markup?: unknown[] }> };
};
type MeshRecordFixture = {
  Record: { Section: Array<{ Section: Array<{ Information: MeshInformation[] }> }> };
};
const meshFixtures = JSON.parse(
  readFileSync(new URL('../../fixtures/pug-view-mesh.json', import.meta.url), 'utf8'),
) as Record<string, MeshRecordFixture>;

/** A deep copy of one fixture, so a test can reshape its MeSH entries without leaking. */
function meshFixture(cid: number): MeshRecordFixture {
  return structuredClone(meshFixtures[String(cid)]!);
}

function meshSection(record: MeshRecordFixture): { Information: MeshInformation[] } {
  return record.Record.Section[0]!.Section[0]!;
}

async function classifyMesh(record: MeshRecordFixture, cid: number) {
  fetchMock.mockResolvedValueOnce(jsonResponse(record));
  return new PubChemClient().getClassification(cid);
}

describe('PubChemClient.getClassification — MeSH classes on real PUG View sections (#95)', () => {
  it('returns celecoxib’s two MeSH classes by name with their scope notes, in PubChem’s order', async () => {
    const result = await classifyMesh(meshFixture(2662), 2662);

    expect(result!.meshClasses).toEqual([
      {
        name: 'Anti-Inflammatory Agents, Non-Steroidal',
        description:
          'Anti-inflammatory agents that are non-steroidal in nature. In addition to anti-inflammatory actions, they have analgesic, antipyretic, and platelet-inhibitory actions. They act by blocking the synthesis of prostaglandins by inhibiting cyclooxygenase, which converts arachidonic acid to cyclic endoperoxides, precursors of prostaglandins. Inhibition of prostaglandin synthesis accounts for their analgesic, antipyretic, and platelet-inhibitory actions; other mechanisms may contribute to their anti-inflammatory effects.',
      },
      {
        name: 'Cyclooxygenase 2 Inhibitors',
        description:
          'A subclass of cyclooxygenase inhibitors with specificity for CYCLOOXYGENASE-2.',
      },
    ]);
  });

  it.each<[number, string[]]>([
    [
      2244,
      [
        'Anti-Inflammatory Agents, Non-Steroidal',
        'Fibrinolytic Agents',
        'Platelet Aggregation Inhibitors',
        'Cyclooxygenase Inhibitors',
        'Antipyretics',
      ],
    ],
    [
      3559,
      ['Antiemetics', 'Antipsychotic Agents', 'Dopamine Antagonists', 'Anti-Dyskinesia Agents'],
    ],
  ])(
    'names every MeSH class of CID %i in PubChem’s order, each with its own scope note',
    async (cid, names) => {
      const record = meshFixture(cid);
      const notes = meshSection(record).Information.map(
        (i) => i.Value.StringWithMarkup![0]!.String,
      );

      const result = await classifyMesh(record, cid);

      expect(result!.meshClasses.map((m) => m.name)).toEqual(names);
      expect(result!.meshClasses.map((m) => m.description)).toEqual(notes);
    },
  );

  it('gives a named entry without a value string an empty description, and skips an unnamed one', async () => {
    const record = meshFixture(2662);
    const [nsaid, cox2] = meshSection(record).Information;
    // The skipped entries carry scope notes of their own, so a class paired with the note of
    // the entry at its index, skipped entries counted, reads text that is not its own.
    meshSection(record).Information = [
      { ...nsaid!, Value: {} },
      { Name: 'Antipyretics', Value: { StringWithMarkup: [{ Markup: [] }] } },
      { ReferenceNumber: 999, Value: { StringWithMarkup: [{ String: 'Orphan scope note.' }] } },
      { Name: '  ', Value: { StringWithMarkup: [{ String: 'Blank-name scope note.' }] } },
      cox2!,
    ];

    const result = await classifyMesh(record, 2662);

    expect(result!.meshClasses).toEqual([
      { name: 'Anti-Inflammatory Agents, Non-Steroidal', description: '' },
      { name: 'Antipyretics', description: '' },
      {
        name: 'Cyclooxygenase 2 Inhibitors',
        description:
          'A subclass of cyclooxygenase inhibitors with specificity for CYCLOOXYGENASE-2.',
      },
    ]);
  });

  it('returns a class name PubChem pads with whitespace trimmed', async () => {
    const record = meshFixture(2244);
    const antipyretics = meshSection(record).Information[4]!;
    antipyretics.Name = '  Antipyretics \t';

    const result = await classifyMesh(record, 2244);

    expect(result!.meshClasses[4]).toEqual({
      name: 'Antipyretics',
      description: 'Drugs that are used to reduce body temperature in fever.',
    });
  });

  it('keeps every value string of an entry that carries more than one', async () => {
    const record = meshFixture(2662);
    const cox2 = meshSection(record).Information[1]!;
    cox2.Value.StringWithMarkup!.push({ String: 'Second deposited string.' });

    const result = await classifyMesh(record, 2662);

    expect(result!.meshClasses[1]).toEqual({
      name: 'Cyclooxygenase 2 Inhibitors',
      description:
        'A subclass of cyclooxygenase inhibitors with specificity for CYCLOOXYGENASE-2.\nSecond deposited string.',
    });
  });

  it('returns null when the MeSH section holds only unnamed entries and nothing else classifies', async () => {
    const record = meshFixture(3559);
    for (const info of meshSection(record).Information) delete info.Name;

    expect(await classifyMesh(record, 3559)).toBeNull();
  });
});

// ── getClassification: ATC (#64) ──────────────────────────────────────

/**
 * Real PUG View `ATC Code` sections for aspirin (2244), ibuprofen (3672), dexamethasone (5743)
 * and atorvastatin (60823), trimmed to the fields the parser reads: every `Information` entry
 * in deposit order with its ReferenceNumber, Name and strings, plus the `Record.Reference`
 * entries those numbers point at. Each section opens with a bare code from NORMAN Suspect List
 * Exchange, then one five-string WHO ATC block per code, ATCvet blocks (`Q…`), and a WHO Model
 * List of Essential Medicines code list (`"C05AA09; H02AB02; L01AA01"` on 5743).
 */
type PugViewRecordFixture = {
  Record: {
    Section: Array<{ Section: Array<{ Information: Array<Record<string, unknown>> }> }>;
    Reference: Array<{ ReferenceNumber: number; SourceName: string }>;
  };
};
const atcFixtures = JSON.parse(
  readFileSync(new URL('../../fixtures/pug-view-atc.json', import.meta.url), 'utf8'),
) as Record<string, PugViewRecordFixture>;

/** A deep copy of one fixture, so a test can reshape its ATC entries without leaking. */
function atcFixture(cid: number): PugViewRecordFixture {
  return structuredClone(atcFixtures[String(cid)]!);
}

function atcInformation(record: PugViewRecordFixture): Array<Record<string, unknown>> {
  return record.Record.Section[0]!.Section[0]!.Information;
}

async function classify(record: PugViewRecordFixture, cid: number) {
  fetchMock.mockResolvedValueOnce(jsonResponse(record));
  return new PubChemClient().getClassification(cid);
}

describe('PubChemClient.getClassification — ATC codes on real PUG View sections (#64)', () => {
  const expectedCodes: Record<number, string[]> = {
    2244: ['N02BA01', 'A01AD05', 'B01AC06'],
    3672: ['M01AE01', 'M02AA13', 'C01EB16', 'R02AX02', 'G02CC01'],
    5743: [
      'H02AB02',
      'R01AD03',
      'A01AC02',
      'S01BA01',
      'S03BA01',
      'D07AB19',
      'D10AA03',
      'C05AA09',
      'S02BA06',
      'S01CB01',
      'D07XB05',
    ],
    60823: ['C10AA05'],
  };

  it.each([2244, 3672, 5743, 60823])(
    'returns the human ATC codes of CID %i in first-appearance order, without ATCvet or Essential Medicines extras',
    async (cid) => {
      const result = await classify(atcFixture(cid), cid);
      const codes = result!.atcCodes.map((a) => a.code);

      expect(codes).toEqual(expectedCodes[cid]);
      expect(codes.some((code) => code.startsWith('Q'))).toBe(false);
      expect(codes).not.toContain('L01AA01');
    },
  );

  it.each([2244, 3672, 5743, 60823])(
    'gives every code of CID %i its WHO description and four levels forming a prefix chain',
    async (cid) => {
      const result = await classify(atcFixture(cid), cid);

      for (const atc of result!.atcCodes) {
        expect(atc.description).not.toBe('');
        expect(atc.levels.map((l) => l.code)).toEqual([
          atc.code.slice(0, 1),
          atc.code.slice(0, 3),
          atc.code.slice(0, 4),
          atc.code.slice(0, 5),
        ]);
        for (const level of atc.levels) expect(level.description).not.toBe('');
      }
    },
  );

  it('returns atorvastatin C10AA05 with its name and full hierarchy, not an empty bare code', async () => {
    const result = await classify(atcFixture(60823), 60823);

    expect(result!.atcCodes).toEqual([
      {
        code: 'C10AA05',
        description: 'Atorvastatin',
        levels: [
          { code: 'C', description: 'Cardiovascular system' },
          { code: 'C10', description: 'Lipid modifying agents' },
          { code: 'C10A', description: 'Lipid modifying agents, plain' },
          { code: 'C10AA', description: 'Hmg coa reductase inhibitors' },
        ],
      },
    ]);
  });

  it("keeps aspirin's NORMAN-first N02BA01 in first place with the WHO entry's content", async () => {
    const result = await classify(atcFixture(2244), 2244);

    expect(result!.atcCodes[0]).toEqual({
      code: 'N02BA01',
      description: 'Acetylsalicylic acid',
      levels: [
        { code: 'N', description: 'Nervous system' },
        { code: 'N02', description: 'Analgesics' },
        { code: 'N02B', description: 'Other analgesics and antipyretics' },
        { code: 'N02BA', description: 'Salicylic acid and derivatives' },
      ],
    });
  });

  it('takes levels from the code’s own block when two blocks share an anatomical group', async () => {
    // Ibuprofen carries two M blocks (M02AA13, then M01AE01); each code's levels come from
    // its own Information entry, never from the neighbouring block.
    const result = await classify(atcFixture(3672), 3672);
    const byCode = new Map(result!.atcCodes.map((a) => [a.code, a]));

    expect(byCode.get('M01AE01')!.levels.map((l) => l.code)).toEqual(['M', 'M01', 'M01A', 'M01AE']);
    expect(byCode.get('M02AA13')!.levels.map((l) => l.code)).toEqual(['M', 'M02', 'M02A', 'M02AA']);
  });

  it('returns a code deposited only bare with an empty description and no levels', async () => {
    const record = atcFixture(60823);
    const infos = atcInformation(record);
    // Drop atorvastatin's WHO ATC block; the NORMAN bare "C10AA05" and the ATCvet block remain.
    infos.splice(
      infos.findIndex((i) => i.ReferenceNumber === 143),
      1,
    );

    const result = await classify(record, 60823);

    expect(result!.atcCodes).toEqual([{ code: 'C10AA05', description: '', levels: [] }]);
  });

  it('never returns a code that only a WHO Essential Medicines code list carries', async () => {
    const record = atcFixture(5743);
    const essentialMedicines = atcInformation(record).find((i) => i.ReferenceNumber === 186)!;
    // A list of one code is a bare-looking string; its source still rules it out.
    essentialMedicines.Value = { StringWithMarkup: [{ String: 'L01AA01' }] };

    const result = await classify(record, 5743);

    expect(result!.atcCodes.map((a) => a.code)).toEqual(expectedCodes[5743]);
  });

  it('skips a markup-only ATC string entry and still returns the codes beside it', async () => {
    const record = atcFixture(60823);
    const who = atcInformation(record).find((i) => i.ReferenceNumber === 143)!;
    const value = who.Value as { StringWithMarkup: Array<Record<string, unknown>> };
    value.StringWithMarkup.unshift({ Markup: [] });

    const result = await classify(record, 60823);

    expect(result!.atcCodes).toEqual([
      {
        code: 'C10AA05',
        description: 'Atorvastatin',
        levels: [
          { code: 'C', description: 'Cardiovascular system' },
          { code: 'C10', description: 'Lipid modifying agents' },
          { code: 'C10A', description: 'Lipid modifying agents, plain' },
          { code: 'C10AA', description: 'Hmg coa reductase inhibitors' },
        ],
      },
    ]);
  });

  it('returns null for a compound with no ATC section (CID 241)', async () => {
    fetchMock.mockResolvedValueOnce(pugViewFault('No data found'));

    const result = await new PubChemClient().getClassification(241);

    expect(result).toBeNull();
  });
});

// ── getXrefs ──────────────────────────────────────────────────────────

describe('PubChemClient.getXrefs', () => {
  it('returns numeric PubMedID xrefs highest (newest) first', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        InformationList: {
          Information: [{ CID: 2244, PubMedID: [11111, 22222, 33333] }],
        },
      }),
    );

    const client = new PubChemClient();
    const ids = await client.getXrefs(2244, 'PubMedID');

    expect(ids).toEqual([33333, 22222, 11111]);
  });

  it('returns array of string IDs for PatentID xref type', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        InformationList: {
          Information: [{ CID: 2244, PatentID: ['US-1234567', 'EP-9876543'] }],
        },
      }),
    );

    const client = new PubChemClient();
    const ids = await client.getXrefs(2244, 'PatentID');

    expect(ids).toEqual(['US-1234567', 'EP-9876543']);
  });

  it.each([
    ['PubChem answers 404', () => textResponse('Not Found', 404)],
    [
      'the xrefType is absent from the response',
      () => jsonResponse({ InformationList: { Information: [{ CID: 2244 }] } }),
    ],
    [
      'InformationList has no entries',
      () => jsonResponse({ InformationList: { Information: [] } }),
    ],
  ])('returns an empty array when %s', async (_label, respond) => {
    fetchMock.mockResolvedValueOnce(respond());

    expect(await new PubChemClient().getXrefs(2244, 'PatentID')).toEqual([]);
  });

  /** A SourceName response: one depositor name per substance record, in PubChem's order. */
  const sourceNames = (...names: string[]) =>
    jsonResponse({ InformationList: { Information: [{ CID: 14671316, SourceName: names }] } });

  it('lists each SourceName depositor once, at its first position, as served (#114)', async () => {
    fetchMock.mockResolvedValueOnce(
      sourceNames(
        'ChemTik',
        'MolGenie',
        'LKT Laboratories, Inc. ',
        'MolGenie',
        'EPA DSSTox',
        'LKT Laboratories, Inc. ',
        'ChemTik',
      ),
    );

    expect(await new PubChemClient().getXrefs(14671316, 'SourceName')).toEqual([
      'ChemTik',
      'MolGenie',
      'LKT Laboratories, Inc. ',
      'EPA DSSTox',
    ]);
  });

  it('drops only exact SourceName repeats: names differing in case or edge whitespace stay apart', async () => {
    fetchMock.mockResolvedValueOnce(sourceNames('MolGenie', 'molgenie', 'MolGenie '));

    expect(await new PubChemClient().getXrefs(14671316, 'SourceName')).toEqual([
      'MolGenie',
      'molgenie',
      'MolGenie ',
    ]);
  });

  it('keeps a repeat in any other type as PubChem serves it', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        InformationList: { Information: [{ CID: 2244, RN: ['50-78-2', '50-78-2'] }] },
      }),
    );

    expect(await new PubChemClient().getXrefs(2244, 'RN')).toEqual(['50-78-2', '50-78-2']);
  });
});

/**
 * Aspirin (CID 2244) xref responses captured from PUG REST, in PubChem's wire order (lexical
 * for the numeric types). Long lists are sampled — every 100th PubMedID and every 10th GeneID,
 * plus each list's highest and lowest ID — so the order PubChem sends is preserved.
 */
const aspirinXrefs = JSON.parse(
  readFileSync(new URL('../../fixtures/pug-rest-xrefs-2244.json', import.meta.url), 'utf8'),
) as Record<string, { InformationList: { Information: Array<Record<string, unknown>> } }>;

/** The IDs one fixture response carries, in wire order. */
const wireIds = (type: string) =>
  aspirinXrefs[type]!.InformationList.Information[0]![type] as (string | number)[];

/** Serve the aspirin fixture for whichever xref type the request path names. */
function routeAspirinXrefs(): void {
  fetchMock.mockImplementation(async (input) => {
    const url = new URL(String(input));
    const type = url.pathname.match(/^\/rest\/pug\/compound\/cid\/2244\/xrefs\/(\w+)\/JSON$/)?.[1];
    if (url.hostname !== 'pubchem.ncbi.nlm.nih.gov' || !type || !aspirinXrefs[type]) {
      throw new Error(`unrouted fetch: ${url}`);
    }
    return jsonResponse(aspirinXrefs[type]);
  });
}

describe('PubChemClient.getXrefs — numeric ordering on real aspirin xrefs (#69)', () => {
  it('arrives from PubChem in lexical, not numeric, order', () => {
    // The premise: PubChem sends numeric IDs sorted as strings ("10027656" before "1003266").
    const wire = wireIds('PubMedID').map(String);
    expect(wire).toEqual([...wire].sort());
    expect(wire[0]).not.toBe('38840409');
  });

  it('orders PubMedIDs strictly descending, opening with the highest', async () => {
    routeAspirinXrefs();

    const ids = (await new PubChemClient().getXrefs(2244, 'PubMedID')) as number[];

    expect(ids[0]).toBe(38840409);
    expect(ids.at(-1)).toBe(22385);
    for (let i = 1; i < ids.length; i++) expect(ids[i]).toBeLessThan(ids[i - 1]!);
    expect([...ids].sort()).toEqual([...wireIds('PubMedID')].sort());
  });

  it.each(['GeneID', 'TaxonomyID'])('orders %s strictly ascending', async (type) => {
    routeAspirinXrefs();

    const ids = (await new PubChemClient().getXrefs(2244, type)) as number[];

    for (let i = 1; i < ids.length; i++) expect(ids[i]).toBeGreaterThan(ids[i - 1]!);
    expect([...ids].sort()).toEqual([...wireIds(type)].sort());
  });

  it('opens the TaxonomyID list with 6239', async () => {
    routeAspirinXrefs();

    const ids = await new PubChemClient().getXrefs(2244, 'TaxonomyID');

    expect(ids[0]).toBe(6239);
  });

  it('sorts ProteinGI numerically too when PubChem returns it', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ InformationList: { Information: [{ CID: 2244, ProteinGI: [10, 100, 9] }] } }),
    );

    const ids = await new PubChemClient().getXrefs(2244, 'ProteinGI');

    // PubChem's lexical order is "10" < "100" < "9"; numerically ascending puts 9 first.
    expect(ids).toEqual([9, 10, 100]);
  });

  it.each(['RN', 'RegistryID', 'PatentID'])(
    'keeps PubChem’s order for string %s IDs',
    async (type) => {
      routeAspirinXrefs();

      const ids = await new PubChemClient().getXrefs(2244, type);

      expect(ids).toEqual(wireIds(type));
    },
  );
});

// ── getHeadingXrefs ───────────────────────────────────────────────────

/**
 * PUG View `heading=CAS` and `heading=European+Community+(EC)+Number` responses captured
 * 2026-10-24, keyed `<type>/<cid>`. `Record.Reference` is trimmed to ReferenceNumber and
 * SourceName; `Record.Section` is as served.
 */
const headingCaptures = JSON.parse(
  readFileSync(new URL('../../fixtures/pug-view-cas-ec.json', import.meta.url), 'utf8'),
) as Record<string, unknown>;

/** Serve the capture for the CID and heading the request names; anything else is unrouted. */
function routeHeadingCaptures(): void {
  fetchMock.mockImplementation(async (input) => {
    const url = new URL(String(input));
    const cid = url.pathname.match(/^\/rest\/pug_view\/data\/compound\/(\d+)\/JSON$/)?.[1];
    const heading = url.searchParams.get('heading');
    const type = heading === 'European Community (EC) Number' ? 'EC' : heading;
    const capture = headingCaptures[`${type}/${cid}`];
    if (url.hostname !== 'pubchem.ncbi.nlm.nih.gov' || !capture) {
      throw new Error(`unrouted fetch: ${url}`);
    }
    return jsonResponse(capture);
  });
}

/** A PUG View record whose sections are `sections`. */
const pugViewRecord = (sections: unknown[]) =>
  jsonResponse({ Record: { RecordType: 'CID', RecordNumber: 1, Section: sections } });

/** One deposit: `values` under ReferenceNumber `ref`. */
const deposit = (ref: number | undefined, ...values: string[]) => ({
  ...(ref !== undefined && { ReferenceNumber: ref }),
  Value: { StringWithMarkup: values.map((value) => ({ String: value })) },
});

describe('PubChemClient.getHeadingXrefs — CAS and EC from PUG View (#77)', () => {
  it.each([
    ['ethanol’s CAS number', 702, 'CAS', [{ id: '64-17-5', sourceCount: 24 }]],
    ['ethanol’s EC number', 702, 'EC', [{ id: '200-578-6', sourceCount: 1 }]],
    ['aspirin’s CAS number', 2244, 'CAS', [{ id: '50-78-2', sourceCount: 19 }]],
    [
      'every distinct D-glucose CAS value, most-attested first,',
      5793,
      'CAS',
      [
        { id: '50-99-7', sourceCount: 11 },
        { id: '2280-44-6', sourceCount: 4 },
        { id: '54-17-1', sourceCount: 2 },
        { id: '1227096-09-4', sourceCount: 1 },
      ],
    ],
  ] as const)(
    'returns %s with its depositing source-record counts',
    async (_label, cid, type, expected) => {
      routeHeadingCaptures();

      expect(await new PubChemClient().getHeadingXrefs(cid, type)).toEqual(expected);
    },
  );

  it('keeps first-appearance order between values with the same count', async () => {
    routeHeadingCaptures();
    const client = new PubChemClient();

    // Sodium chloride: 32343-72-9 is deposited before 8028-77-1, one source each.
    expect(await client.getHeadingXrefs(5234, 'CAS')).toEqual([
      { id: '7647-14-5', sourceCount: 14 },
      { id: '14762-51-7', sourceCount: 4 },
      { id: '32343-72-9', sourceCount: 1 },
      { id: '8028-77-1', sourceCount: 1 },
    ]);
    expect(await client.getHeadingXrefs(5234, 'EC')).toEqual([
      { id: '231-598-3', sourceCount: 1 },
      { id: '617-042-6', sourceCount: 1 },
    ]);
  });

  it.each([
    ['CAS', 'CAS'],
    ['EC', 'European Community (EC) Number'],
  ] as const)('requests the %s heading by its exact name', async (type, heading) => {
    fetchMock.mockResolvedValueOnce(pugViewRecord([]));

    await new PubChemClient().getHeadingXrefs(2244, type);

    const url = new URL(String(fetchMock.mock.calls[0]![0]));
    expect(url.hostname).toBe('pubchem.ncbi.nlm.nih.gov');
    expect(url.pathname).toBe('/rest/pug_view/data/compound/2244/JSON');
    expect(url.searchParams.get('heading')).toBe(heading);
  });

  it('reads only the section whose TOCHeading matches exactly', async () => {
    fetchMock.mockResolvedValueOnce(
      pugViewRecord([
        {
          TOCHeading: 'Names and Identifiers',
          Section: [
            {
              TOCHeading: 'Other Identifiers',
              /* Each decoy sits before the real heading, so a looser match — a substring or a
               * case-insensitive comparison — reaches the decoy first and fails the test. */
              Section: [
                { TOCHeading: 'Deprecated CAS', Information: [deposit(1, '11126-35-5')] },
                { TOCHeading: 'cas', Information: [deposit(4, '999-99-9')] },
                {
                  TOCHeading: 'CAS',
                  Information: [deposit(2, '50-78-2')],
                  // A heading nested under CAS is a different heading, not more CAS values.
                  Section: [
                    { TOCHeading: 'Related CAS', Information: [deposit(3, '156865-15-5')] },
                  ],
                },
              ],
            },
          ],
        },
      ]),
    );

    expect(await new PubChemClient().getHeadingXrefs(2244, 'CAS')).toEqual([
      { id: '50-78-2', sourceCount: 1 },
    ]);
  });

  it('skips a StringWithMarkup entry that carries no String', async () => {
    fetchMock.mockResolvedValueOnce(
      pugViewRecord([
        {
          TOCHeading: 'CAS',
          Information: [
            { ReferenceNumber: 1, Value: { StringWithMarkup: [{ Markup: [] }] } },
            { ReferenceNumber: 2, Value: { StringWithMarkup: [{}, { String: '50-78-2' }] } },
          ],
        },
      ]),
    );

    expect(await new PubChemClient().getHeadingXrefs(2244, 'CAS')).toEqual([
      { id: '50-78-2', sourceCount: 1 },
    ]);
  });

  it('counts a source record once per value, and an unattributed entry as a record of its own', async () => {
    fetchMock.mockResolvedValueOnce(
      pugViewRecord([
        {
          TOCHeading: 'CAS',
          Information: [
            deposit(1, '2280-44-6'),
            deposit(2, '50-99-7'),
            deposit(1, '2280-44-6', ' 2280-44-6 '),
            deposit(3, '50-99-7'),
            deposit(undefined, '50-99-7'),
            deposit(4, '', '  '),
          ],
        },
      ]),
    );

    expect(await new PubChemClient().getHeadingXrefs(5793, 'CAS')).toEqual([
      { id: '50-99-7', sourceCount: 3 },
      { id: '2280-44-6', sourceCount: 1 },
    ]);
  });

  it.each([
    ['a real CID without the heading', 'No data found'],
    ['a nonexistent CID', 'No record found'],
  ])('returns an empty list for %s (404 %s)', async (_label, message) => {
    fetchMock.mockResolvedValueOnce(pugViewFault(message));

    expect(await new PubChemClient().getHeadingXrefs(170000000, 'CAS')).toEqual([]);
  });

  it('returns an empty list when the record carries no matching section', async () => {
    fetchMock.mockResolvedValueOnce(
      pugViewRecord([{ TOCHeading: 'Names and Identifiers', Section: [] }]),
    );

    expect(await new PubChemClient().getHeadingXrefs(2244, 'EC')).toEqual([]);
  });

  it('surfaces a failure other than 404 with its status and fault, without a retry', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          Fault: {
            Code: 'PUGVIEW.BadRequest',
            Message: 'Heading is either not found or ambiguous',
          },
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    const error = await new PubChemClient().getHeadingXrefs(2244, 'CAS').catch((e: unknown) => e);

    expect(error).toBeInstanceOf(McpError);
    expect(error).toMatchObject({
      code: JsonRpcErrorCode.InvalidParams,
      data: {
        status: 400,
        fault: 'PUGVIEW.BadRequest: Heading is either not found or ambiguous',
      },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// ── getSynonyms ───────────────────────────────────────────────────────

/** Bodies follow PUG REST's synonyms answers (2026-12-09): one entry per CID sent, in request
 * order, keyed by `CID`; a CID with no synonym or no record comes back as its CID alone, and a
 * batch where no CID has a synonym draws 404 "No synonyms found for the given CID(s)". */
describe('PubChemClient.getSynonyms (#119)', () => {
  const PUG = 'https://pubchem.ncbi.nlm.nih.gov/rest/pug';
  const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);
  const NO_SYNONYMS = {
    Fault: { Code: 'PUGREST.NotFound', Message: 'No synonyms found for the given CID(s)' },
  };

  /** A synonyms answer listing one synonym for each CID in `cids`. */
  const listing = (cids: number[]) =>
    jsonResponse({
      InformationList: { Information: cids.map((CID) => ({ CID, Synonym: [`name ${CID}`] })) },
    });

  /** The one request made: its URL, method, and `cid` form field. */
  function onlyRequest(): { url: string; method: string; cidField: string | null } {
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [input, init] = fetchMock.mock.calls[0]!;
    return {
      url: String(input),
      method: init?.method ?? 'GET',
      cidField: init?.body === undefined ? null : new URLSearchParams(String(init.body)).get('cid'),
    };
  }

  it('reads each CID’s synonyms by the CID its entry names, from one GET', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        InformationList: {
          Information: [
            { CID: 2244, Synonym: ['aspirin', 'ACETYLSALICYLIC ACID', '50-78-2'] },
            { CID: 999999999 },
            { CID: 2519, Synonym: ['caffeine', '58-08-2'] },
          ],
        },
      }),
    );

    const synonyms = await new PubChemClient().getSynonyms([2244, 999999999, 2519]);

    expect(synonyms).toEqual(
      new Map([
        [2244, ['aspirin', 'ACETYLSALICYLIC ACID', '50-78-2']],
        [2519, ['caffeine', '58-08-2']],
      ]),
    );
    expect(onlyRequest()).toEqual({
      url: `${PUG}/compound/cid/2244,999999999,2519/synonyms/JSON`,
      method: 'GET',
      cidField: null,
    });
  });

  it.each([
    [50, 'GET', `${PUG}/compound/cid/${range(50).join(',')}/synonyms/JSON`, null],
    [51, 'POST', `${PUG}/compound/cid/synonyms/JSON`, range(51).join(',')],
    [100, 'POST', `${PUG}/compound/cid/synonyms/JSON`, range(100).join(',')],
  ])('sends %i CIDs as one %s', async (count, method, url, cidField) => {
    fetchMock.mockResolvedValueOnce(listing(range(count)));

    const synonyms = await new PubChemClient().getSynonyms(range(count));

    expect(onlyRequest()).toEqual({ url, method, cidField });
    expect(synonyms.size).toBe(count);
    expect(synonyms.get(count)).toEqual([`name ${count}`]);
  });

  it('sends each CID once, and nothing for no CIDs', async () => {
    fetchMock.mockResolvedValueOnce(listing([2244, 702]));
    const client = new PubChemClient();

    expect(await client.getSynonyms([])).toEqual(new Map());
    expect(fetchMock).not.toHaveBeenCalled();

    await client.getSynonyms([2244, 2244, 702]);
    expect(onlyRequest().url).toBe(`${PUG}/compound/cid/2244,702/synonyms/JSON`);
  });

  it.each([
    ['listed as its CID alone', { CID: 176721110 }],
    ['listed with an empty Synonym array', { CID: 176721110, Synonym: [] }],
  ])('gives a CID %s no entry', async (_label, entry) => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        InformationList: { Information: [{ CID: 2244, Synonym: ['aspirin'] }, entry] },
      }),
    );

    expect(await new PubChemClient().getSynonyms([2244, 176721110])).toEqual(
      new Map([[2244, ['aspirin']]]),
    );
  });

  it('ignores an entry for a CID it did not send, whatever the order', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        InformationList: {
          Information: [
            { CID: 2519, Synonym: ['caffeine'] },
            { CID: 9, Synonym: ['not asked for'] },
            { CID: 2244, Synonym: ['aspirin'] },
          ],
        },
      }),
    );

    expect(await new PubChemClient().getSynonyms([2244, 2519])).toEqual(
      new Map([
        [2244, ['aspirin']],
        [2519, ['caffeine']],
      ]),
    );
  });

  it('reads PubChem’s 404 "No synonyms found" as no synonyms for any CID sent', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(NO_SYNONYMS, 404));

    expect(await new PubChemClient().getSynonyms([176721110, 999999999])).toEqual(new Map());
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      'a 404 with another fault',
      () => jsonResponse({ Fault: { Code: 'PUGREST.NotFound', Message: 'No CID found' } }, 404),
    ],
    ['a 404 with no fault', () => textResponse('Not Found', 404)],
  ])('fails %s as NotFound, never as no synonyms', async (_label, respond) => {
    fetchMock.mockResolvedValueOnce(respond());

    await expect(new PubChemClient().getSynonyms([2244])).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  describe('as the call’s own request', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Settles a call while fake timers drive its retry backoff. */
    async function settled<T>(call: Promise<T>): Promise<T | McpError> {
      const outcome = call.catch((error: McpError) => error);
      await vi.runAllTimersAsync();
      return outcome;
    }

    it.each([
      ['one CID, sent as a GET', [2244]],
      ['51 CIDs, sent as a POST', range(51)],
    ])('retries a 503 once for %s, then reads the answer', async (_label, cids) => {
      fetchMock
        .mockResolvedValueOnce(textResponse('Service Unavailable', 503))
        .mockResolvedValueOnce(listing(cids));

      const synonyms = await settled(new PubChemClient().getSynonyms(cids));

      expect(synonyms).toBeInstanceOf(Map);
      expect((synonyms as Map<number, string[]>).size).toBe(cids.length);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['a body that is not JSON', '<html>busy</html>'],
      ['no InformationList', {}],
      ['a fault envelope sent with HTTP 200', NO_SYNONYMS],
      ['a CID that is not a number', { InformationList: { Information: [{ CID: '2244' }] } }],
      [
        'a Synonym field that is not an array',
        { InformationList: { Information: [{ CID: 2244, Synonym: 'aspirin' }] } },
      ],
      [
        'a synonym that is not a string',
        { InformationList: { Information: [{ CID: 2244, Synonym: ['aspirin', 7] }] } },
      ],
    ])('fails a 200 holding %s as unreadable, after its retry', async (_label, body) => {
      fetchMock.mockImplementation(async () =>
        typeof body === 'string' ? textResponse(body) : jsonResponse(body),
      );

      const error = await settled(new PubChemClient().getSynonyms([2244]));

      expect(error).toMatchObject({
        code: JsonRpcErrorCode.ServiceUnavailable,
        message: 'PubChem sent a response that could not be read. Retry shortly.',
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });
});

// ── searchAssaysByTarget ──────────────────────────────────────────────

describe('PubChemClient.searchAssaysByTarget', () => {
  it('maps proteinaccession to "accession" in API path', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        IdentifierList: { AID: [1000, 2000] },
      }),
    );

    const client = new PubChemClient();
    const aids = await client.searchAssaysByTarget('proteinaccession', 'P00533');

    // The URL should use 'accession' not 'proteinaccession'
    const calledUrl = fetchMock.mock.calls[0]![0] as string;
    expect(calledUrl).toContain('/accession/');
    expect(calledUrl).not.toContain('proteinaccession');
    expect(aids).toEqual([1000, 2000]);
  });

  it('passes genesymbol unchanged to API path', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ IdentifierList: { AID: [500, 600] } }));

    const client = new PubChemClient();
    await client.searchAssaysByTarget('genesymbol', 'EGFR');

    const calledUrl = fetchMock.mock.calls[0]![0] as string;
    expect(calledUrl).toContain('/genesymbol/');
  });

  it('returns empty array on 404 (target not found)', async () => {
    fetchMock.mockResolvedValueOnce(textResponse('Not Found', 404));

    const client = new PubChemClient();
    const aids = await client.searchAssaysByTarget('genesymbol', 'NONEXISTENT');

    expect(aids).toEqual([]);
  });

  it('URL-encodes the query parameter', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ IdentifierList: { AID: [] } }));

    const client = new PubChemClient();
    await client.searchAssaysByTarget('proteinname', 'Epidermal growth factor receptor');

    const calledUrl = fetchMock.mock.calls[0]![0] as string;
    // Space must be encoded
    expect(calledUrl).not.toContain(' ');
    expect(calledUrl).toContain('Epidermal');
  });
});

// ── getAssayCidPage ───────────────────────────────────────────────────

describe('PubChemClient.getAssayCidPage (#68)', () => {
  /** The listkey envelope as PubChem returned it live for AID 1000's actives. */
  const listKey = (size: number) =>
    jsonResponse({
      IdentifierList: {
        ListKey: '2084619401385678753',
        Size: size,
        EntrezDB: 'pccompound',
        EntrezWebEnv: 'MCID_6ad01b42e62f0ac05509fef1',
        EntrezQueryKey: 1,
      },
    });
  const fault = (status: number, message: string) =>
    jsonResponse({ Fault: { Code: 'PUGREST.NotFound', Message: message } }, status);

  it('asks for the listkey, then exactly the requested page of it', async () => {
    fetchMock
      .mockResolvedValueOnce(listKey(36))
      .mockResolvedValueOnce(jsonResponse({ IdentifierList: { CID: [101, 102, 103] } }));

    const page = await new PubChemClient().getAssayCidPage(1000, true, 30, 3);

    expect(page).toEqual({ total: 36, cids: [101, 102, 103], capped: false });
    const [listUrl, pageUrl] = fetchMock.mock.calls.map(([u]) => new URL(String(u)));
    expect(listUrl!.pathname).toBe('/rest/pug/assay/aid/1000/cids/JSON');
    expect(Object.fromEntries(listUrl!.searchParams)).toEqual({
      cids_type: 'active',
      list_return: 'listkey',
    });
    expect(pageUrl!.pathname).toBe('/rest/pug/compound/listkey/2084619401385678753/cids/JSON');
    expect(Object.fromEntries(pageUrl!.searchParams)).toEqual({
      listkey_start: '30',
      listkey_count: '3',
    });
  });

  it('sends both requests as these exact URLs and returns the page as PubChem sent it', async () => {
    fetchMock
      .mockResolvedValueOnce(listKey(305439))
      .mockResolvedValueOnce(jsonResponse({ IdentifierList: { CID: [9002, 9001] } }));

    const page = await new PubChemClient().getAssayCidPage(2551, false, 305437, 5);

    expect(page?.total).toBe(305439);
    expect(page?.cids).toEqual([9002, 9001]);
    expect(fetchMock.mock.calls.map(([u]) => String(u))).toEqual([
      'https://pubchem.ncbi.nlm.nih.gov/rest/pug/assay/aid/2551/cids/JSON?cids_type=all&list_return=listkey',
      'https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/listkey/2084619401385678753/cids/JSON?listkey_start=305437&listkey_count=5',
    ]);
  });

  it('asks for every tested CID when activeOnly is false', async () => {
    fetchMock
      .mockResolvedValueOnce(listKey(57))
      .mockResolvedValueOnce(jsonResponse({ IdentifierList: { CID: [1] } }));

    await new PubChemClient().getAssayCidPage(1000, false, 0, 1);

    expect(new URL(String(fetchMock.mock.calls[0]![0])).searchParams.get('cids_type')).toBe('all');
  });

  it('sends no page request at or past the end of the list', async () => {
    fetchMock.mockResolvedValueOnce(listKey(36));

    const page = await new PubChemClient().getAssayCidPage(1000, true, 36, 20);

    expect(page).toEqual({ total: 36, cids: [], capped: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('returns null for "No live AIDs" and an empty page for "No CIDs found"', async () => {
    fetchMock
      .mockResolvedValueOnce(fault(404, 'No live AIDs in the supplied AID list'))
      .mockResolvedValueOnce(fault(404, 'No CIDs found for the given AID(s)'));
    const client = new PubChemClient();

    await expect(client.getAssayCidPage(99999999, true, 0, 20)).resolves.toBeNull();
    await expect(client.getAssayCidPage(3365, true, 0, 20)).resolves.toEqual({
      total: 0,
      cids: [],
      capped: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('keeps a non-404 listkey failure as the call’s failure', async () => {
    fetchMock.mockResolvedValue(textResponse('Bad Request', 400));

    await expect(new PubChemClient().getAssayCidPage(1000, true, 0, 20)).rejects.toBeInstanceOf(
      McpError,
    );
  });
});

// ── getAssaySummariesByAid, getEntitySummary ──────────────────────────

/** 200 answers that hold no readable record list, for a route whose list is `kind`. */
const unreadableSummaries = (
  kind: 'Assay' | 'Gene' | 'Protein' | 'Taxonomy',
): Array<[label: string, body: string]> => [
  ['a body that is not JSON', '<html>busy</html>'],
  ['JSON null', 'null'],
  ['no envelope', '{}'],
  ['a fault envelope', '{"Fault":{"Code":"PUGREST.ServerBusy","Message":"Too many requests"}}'],
  ['an envelope with no list', `{"${kind}Summaries":{}}`],
  ['a list that is not an array', `{"${kind}Summaries":{"${kind}Summary":{"Name":"n"}}}`],
  ['an entry that is not an object', `{"${kind}Summaries":{"${kind}Summary":[null]}}`],
];

/** Runs a call on fake time, so its one retry's backoff costs nothing, and returns its failure. */
async function failureOnFakeTime(call: () => Promise<unknown>): Promise<unknown> {
  vi.useFakeTimers();
  try {
    const outcome = call().then(
      (value) => ({ resolvedWith: value }),
      (error: unknown) => error,
    );
    await vi.runAllTimersAsync();
    return await outcome;
  } finally {
    vi.useRealTimers();
  }
}

const UNREADABLE = {
  code: JsonRpcErrorCode.ServiceUnavailable,
  message: 'PubChem sent a response that could not be read. Retry shortly.',
};

describe('PubChemClient.getAssaySummariesByAid (#120)', () => {
  const summaries = (...records: unknown[]) =>
    jsonResponse({ AssaySummaries: { AssaySummary: records } });
  const summaryFault = (status: number, message: string) =>
    jsonResponse({ Fault: { Code: 'PUGREST.Fault', Message: message } }, status);
  const requestedUrls = () => fetchMock.mock.calls.map(([input]) => String(input));

  it('reads every AID from one request, keyed by the AID each record names', async () => {
    // Live shape for 369,1727,999999991,1726: the missing AIDs are left out without a marker.
    fetchMock.mockResolvedValueOnce(
      summaries({ AID: 1727, Name: 'Assay 1727' }, { AID: 1726, Name: 'Assay 1726' }),
    );

    const found = await new PubChemClient().getAssaySummariesByAid([1726, 369, 1727, 999999991]);

    expect(found).toEqual(
      new Map([
        [1726, { AID: 1726, Name: 'Assay 1726' }],
        [1727, { AID: 1727, Name: 'Assay 1727' }],
      ]),
    );
    expect(requestedUrls()).toEqual([
      'https://pubchem.ncbi.nlm.nih.gov/rest/pug/assay/aid/1726,369,1727,999999991/summary/JSON',
    ]);
  });

  it('sends a repeated AID once, and no request for no AIDs', async () => {
    const client = new PubChemClient();

    await expect(client.getAssaySummariesByAid([])).resolves.toEqual(new Map());
    expect(fetchMock).not.toHaveBeenCalled();

    fetchMock.mockResolvedValueOnce(summaries({ AID: 1000 }, { AID: 1727 }));
    await client.getAssaySummariesByAid([1000, 1727, 1000]);
    expect(requestedUrls()).toEqual([
      'https://pubchem.ncbi.nlm.nih.gov/rest/pug/assay/aid/1000,1727/summary/JSON',
    ]);
  });

  it('keeps no record for an AID it did not send', async () => {
    fetchMock.mockResolvedValueOnce(summaries({ AID: 1000 }, { AID: 7 }));

    const found = await new PubChemClient().getAssaySummariesByAid([1000]);

    expect([...found.keys()]).toEqual([1000]);
  });

  it('reads a 404 "No live AIDs" as no record for any AID, after one request', async () => {
    fetchMock.mockResolvedValueOnce(summaryFault(404, 'No live AIDs in the supplied AID list'));

    await expect(new PubChemClient().getAssaySummariesByAid([369, 352])).resolves.toEqual(
      new Map(),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a 404 with another fault', () => summaryFault(404, 'No CID found'), 404],
    ['a 404 with no fault', () => textResponse('Not Found', 404), 404],
    ['a 400', () => summaryFault(400, 'Missing AID list'), 400],
  ])('fails %s after one request, never as no record', async (_label, respond, status) => {
    fetchMock.mockResolvedValueOnce(respond());

    await expect(new PubChemClient().getAssaySummariesByAid([1000])).rejects.toMatchObject({
      data: { status },
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ...unreadableSummaries('Assay'),
    ['a record with no AID', '{"AssaySummaries":{"AssaySummary":[{"AID":1000},{"Name":"n"}]}}'],
    ['a record whose AID is a string', '{"AssaySummaries":{"AssaySummary":[{"AID":"1000"}]}}'],
  ])('fails a 200 holding %s as unreadable, after its retry', async (_label, body) => {
    fetchMock.mockImplementation(async () => textResponse(body));

    const error = await failureOnFakeTime(() => new PubChemClient().getAssaySummariesByAid([1000]));

    expect(error).toMatchObject(UNREADABLE);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('PubChemClient.getEntitySummary', () => {
  it.each([
    ...unreadableSummaries('Gene').map((c) => ['gene', 1956, ...c] as const),
    ...unreadableSummaries('Protein').map((c) => ['protein', 'P00533', ...c] as const),
    ...unreadableSummaries('Taxonomy').map((c) => ['taxonomy', 9606, ...c] as const),
  ])(
    '%s %s: fails a 200 holding %s as unreadable, never as no record',
    async (type, id, _l, body) => {
      fetchMock.mockImplementation(async () => textResponse(body));

      const error = await failureOnFakeTime(() => new PubChemClient().getEntitySummary(type, id));

      expect(error).toMatchObject(UNREADABLE);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  /** Per entity type: an ID PubChem has a record of, the route it is read from, and the live
   * answer, trimmed to its identifying fields; then the fault for an ID with no record. */
  const ROUTES = [
    [
      'gene',
      1956,
      '/rest/pug/gene/geneid/1956/summary/JSON',
      { GeneSummaries: { GeneSummary: [{ GeneID: 1956, Symbol: 'EGFR' }] } },
      { GeneID: 1956, Symbol: 'EGFR' },
      'No `summary` data found with the given GeneID(s)',
    ],
    [
      'protein',
      'P00533',
      '/rest/pug/protein/accession/P00533/summary/JSON',
      {
        ProteinSummaries: {
          ProteinSummary: [
            { ProteinAccession: 'P00533', Name: 'Epidermal growth factor receptor' },
          ],
        },
      },
      { ProteinAccession: 'P00533', Name: 'Epidermal growth factor receptor' },
      'No `summary` data found with the given ProteinAccession(s)',
    ],
    [
      'taxonomy',
      9606,
      '/rest/pug/taxonomy/taxid/9606/summary/JSON',
      {
        TaxonomySummaries: {
          TaxonomySummary: [{ TaxonomyID: 9606, ScientificName: 'Homo sapiens' }],
        },
      },
      { TaxonomyID: 9606, ScientificName: 'Homo sapiens' },
      'No `summary` data found with the given TaxonomyID(s)',
    ],
  ] as const;

  it.each(ROUTES)(
    'reads one %s record from its own request',
    async (type, id, path, body, record) => {
      fetchMock.mockResolvedValueOnce(jsonResponse(body));

      await expect(new PubChemClient().getEntitySummary(type, id)).resolves.toEqual(record);
      expect(fetchMock.mock.calls.map(([input]) => String(input))).toEqual([
        `https://pubchem.ncbi.nlm.nih.gov${path}`,
      ]);
    },
  );

  it.each(ROUTES)('answers null for a %s ID PubChem answers 404 or 400', async (...route) => {
    const [type, id, , , , message] = route;
    for (const status of [404, 400]) {
      fetchMock.mockResolvedValueOnce(
        jsonResponse({ Fault: { Code: 'PUGREST.Fault', Message: message } }, status),
      );
      await expect(new PubChemClient().getEntitySummary(type, id)).resolves.toBeNull();
    }
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

// ── Stored CID list paging (shared by getAssayCidPage and getMassRangeCidPage) ──

describe('PubChemClient stored CID list paging (#98)', () => {
  /** A stored list's envelope as the mass search returned it live (180.0630–180.0640). */
  const stored = (size: number, key = '3628417446166353187') =>
    jsonResponse({
      IdentifierList: {
        ListKey: key,
        Size: size,
        EntrezDB: 'pccompound',
        EntrezWebEnv: 'MCID_6b05382e78eed39eb40e20ec',
        EntrezQueryKey: 1,
      },
    });
  const mass = (offset: number, count: number) =>
    new PubChemClient().getMassRangeCidPage('monoisotopic_mass', 300, 303, offset, count);

  it.each([
    [999_999, false],
    [1_000_000, true],
  ])('reads Size %i as capped: %s', async (size, capped) => {
    fetchMock
      .mockResolvedValueOnce(stored(size))
      .mockResolvedValueOnce(jsonResponse({ IdentifierList: { CID: [11, 12] } }));

    await expect(mass(0, 2)).resolves.toEqual({ total: size, cids: [11, 12], capped });
  });

  it('pages a capped list to its last entry, asking for the page PubChem trims', async () => {
    fetchMock
      .mockResolvedValueOnce(stored(1_000_000))
      .mockResolvedValueOnce(jsonResponse({ IdentifierList: { CID: [1781, 898] } }));

    const page = await mass(999_998, 20);

    expect(page).toEqual({ total: 1_000_000, cids: [1781, 898], capped: true });
    expect(new URL(String(fetchMock.mock.calls[1]![0])).search).toBe(
      '?listkey_start=999998&listkey_count=20',
    );
  });

  it.each([1_000_000, 1_000_001])(
    'sends no page request at offset %i of a capped list',
    async (offset) => {
      fetchMock.mockResolvedValueOnce(stored(1_000_000));

      await expect(mass(offset, 20)).resolves.toEqual({
        total: 1_000_000,
        cids: [],
        capped: true,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('marks an assay list PubChem stopped counting as capped too', async () => {
    fetchMock
      .mockResolvedValueOnce(stored(1_000_000, 'aid-list'))
      .mockResolvedValueOnce(jsonResponse({ IdentifierList: { CID: [5] } }));

    await expect(new PubChemClient().getAssayCidPage(2551, false, 0, 1)).resolves.toEqual({
      total: 1_000_000,
      cids: [5],
      capped: true,
    });
  });
});

// ── getMassRangeCidPage ───────────────────────────────────────────────

describe('PubChemClient.getMassRangeCidPage (#98)', () => {
  const stored = (size: number) =>
    jsonResponse({ IdentifierList: { ListKey: '2166425098524888317', Size: size } });
  const noHits = () =>
    jsonResponse({ Fault: { Code: 'PUGREST.NotFound', Message: 'Search returned no hits' } }, 404);

  it.each(['monoisotopic_mass', 'exact_mass', 'molecular_weight'] as const)(
    'searches the %s range, then reads the requested page of the stored list',
    async (massType) => {
      fetchMock
        .mockResolvedValueOnce(stored(1182))
        .mockResolvedValueOnce(jsonResponse({ IdentifierList: { CID: [5793, 2723872] } }));

      const page = await new PubChemClient().getMassRangeCidPage(massType, 180.063, 180.064, 0, 2);

      expect(page).toEqual({ total: 1182, cids: [5793, 2723872], capped: false });
      expect(fetchMock.mock.calls.map(([u]) => String(u))).toEqual([
        `https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/${massType}/range/180.063/180.064/cids/JSON?list_return=listkey`,
        'https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/listkey/2166425098524888317/cids/JSON?listkey_start=0&listkey_count=2',
      ]);
    },
  );

  it('sends every digit of a bound, and an equal pair as a one-point window', async () => {
    fetchMock
      .mockResolvedValueOnce(stored(1111))
      .mockResolvedValueOnce(jsonResponse({ IdentifierList: { CID: [5793] } }));

    await new PubChemClient().getMassRangeCidPage(
      'monoisotopic_mass',
      180.0633881,
      180.0633881,
      0,
      1,
    );

    expect(new URL(String(fetchMock.mock.calls[0]![0])).pathname).toBe(
      '/rest/pug/compound/monoisotopic_mass/range/180.0633881/180.0633881/cids/JSON',
    );
  });

  it('reads "Search returned no hits" as an empty page after the one search request', async () => {
    fetchMock.mockResolvedValueOnce(noHits());

    await expect(
      new PubChemClient().getMassRangeCidPage('exact_mass', 1.5, 1.6, 0, 20),
    ).resolves.toEqual({ total: 0, cids: [], capped: false });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps any other failure of the search as it is, untagged', async () => {
    fetchMock.mockResolvedValue(textResponse('Bad Request', 400));

    const error = await new PubChemClient()
      .getMassRangeCidPage('molecular_weight', 180, 181, 0, 20)
      .catch((e: unknown) => e);

    expect(error).toMatchObject({ code: JsonRpcErrorCode.InvalidParams, data: { status: 400 } });
    expect((error as McpError).data).not.toHaveProperty('reason');
  });
});

// ── getProperties — property name normalization ───────────────────────

describe('PubChemClient.getProperties — property name normalization', () => {
  it('normalizes SMILES → IsomericSMILES in response', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        PropertyTable: {
          Properties: [{ CID: 2244, SMILES: 'CC(=O)Oc1ccccc1C(=O)O' }],
        },
      }),
    );

    const client = new PubChemClient();
    const rows = await client.getProperties([2244], ['IsomericSMILES']);

    expect(rows[0]).toHaveProperty('IsomericSMILES', 'CC(=O)Oc1ccccc1C(=O)O');
    expect(rows[0]).not.toHaveProperty('SMILES');
  });

  it('normalizes ConnectivitySMILES → CanonicalSMILES in response', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        PropertyTable: {
          Properties: [{ CID: 2244, ConnectivitySMILES: 'CC(=O)Oc1ccccc1C(=O)O' }],
        },
      }),
    );

    const client = new PubChemClient();
    const rows = await client.getProperties([2244], ['CanonicalSMILES']);

    expect(rows[0]).toHaveProperty('CanonicalSMILES', 'CC(=O)Oc1ccccc1C(=O)O');
    expect(rows[0]).not.toHaveProperty('ConnectivitySMILES');
  });

  it('returns empty array when properties list is empty', async () => {
    const client = new PubChemClient();
    const rows = await client.getProperties([2244], []);

    expect(rows).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns empty array when cids list is empty', async () => {
    const client = new PubChemClient();
    const rows = await client.getProperties([], ['MolecularFormula']);

    expect(rows).toEqual([]);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// ── Fingerprint2D lookups (#97) ───────────────────────────────────────

describe('PubChemClient Fingerprint2D lookups (#97)', () => {
  const ASPIRIN_SMILES = 'CC(=O)OC1=CC=CC=C1C(=O)O';
  /** Aspirin's Fingerprint2D as PUG REST serves it, from the SMILES and the CID route alike. */
  const ASPIRIN_FINGERPRINT =
    'AAADccBwOAAAAAAAAAAAAAAAAAAAAAAAAAAwAAAAAAAAAAABAAAAGgAACAAADASAmAAyDoAABgCIAiDSCAACCAAkIAAIiAEGCMgMJzaENRqCe2Cl4BEIuYeIyCCOAAAAAAAIAAAAAAAAABAAAAAAAAAAAA==';
  const busy = () =>
    jsonResponse(
      { Fault: { Code: 'PUGREST.ServerBusy', Message: 'Too many requests or server too busy' } },
      503,
    );

  it('POSTs a SMILES for its fingerprint and returns the CID PubChem matched with it', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        PropertyTable: { Properties: [{ CID: 2244, Fingerprint2D: ASPIRIN_FINGERPRINT }] },
      }),
    );

    const result = await new PubChemClient().getSmilesFingerprint(ASPIRIN_SMILES);

    expect(result).toEqual({ cid: 2244, fingerprint: ASPIRIN_FINGERPRINT });
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(
      'https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/smiles/property/Fingerprint2D/JSON',
    );
    expect(init?.method).toBe('POST');
    expect(new Headers(init?.headers).get('Content-Type')).toBe(
      'application/x-www-form-urlencoded',
    );
    expect(new URLSearchParams(String(init?.body)).get('smiles')).toBe(ASPIRIN_SMILES);
  });

  it('returns CID 0 and no fingerprint for a structure PubChem has no record of', async () => {
    // PubChem's answer, as captured, for a SMILES absent from the database.
    fetchMock.mockResolvedValueOnce(jsonResponse({ PropertyTable: { Properties: [{ CID: 0 }] } }));

    expect(await new PubChemClient().getSmilesFingerprint('C1=CC=C(C=C1)C2=CC=C(C=C2)')).toEqual({
      cid: 0,
    });
  });

  it('runs the SMILES lookup as a side lookup: a 503 fails it after one request', async () => {
    fetchMock.mockResolvedValue(busy());

    await expect(new PubChemClient().getSmilesFingerprint(ASPIRIN_SMILES)).rejects.toMatchObject({
      code: JsonRpcErrorCode.ServiceUnavailable,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('runs getProperties as a side lookup when asked: a 503 fails it after one request', async () => {
    fetchMock.mockResolvedValue(busy());

    await expect(
      new PubChemClient().getProperties([2244, 135], ['Fingerprint2D'], undefined, {
        sideLookup: true,
      }),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]![0])).toBe(
      'https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/cid/2244,135/property/Fingerprint2D/JSON',
    );
  });

  it('runs a side-lookup getProperties past 50 CIDs as a POST, still with no retry', async () => {
    fetchMock.mockResolvedValue(busy());
    const cids = Array.from({ length: 51 }, (_, i) => i + 1);

    await expect(
      new PubChemClient().getProperties(cids, ['Fingerprint2D'], undefined, { sideLookup: true }),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe(
      'https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/cid/property/Fingerprint2D/JSON',
    );
    expect(new URLSearchParams(String(init?.body)).get('cid')).toBe(cids.join(','));
  });

  describe('without sideLookup', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it('keeps getProperties the call’s request: a 503 is retried once', async () => {
      fetchMock.mockResolvedValue(busy());

      const call = new PubChemClient()
        .getProperties([2244], ['MolecularFormula', 'Fingerprint2D'])
        .catch((error: unknown) => error);
      await vi.runAllTimersAsync();

      expect(await call).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
  });
});

// ── HTTP error handling ───────────────────────────────────────────────

describe('PubChemClient — HTTP error handling', () => {
  it('throws on 400 Bad Request', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ Fault: { Code: 'PUGREST.BadRequest', Message: 'Invalid compound ID' } }, 400),
    );

    const client = new PubChemClient();
    await expect(client.getSynonyms([0])).rejects.toThrow();
  });

  it('retries once on 503 then succeeds', async () => {
    fetchMock.mockResolvedValueOnce(textResponse('Service Unavailable', 503)).mockResolvedValueOnce(
      jsonResponse({
        InformationList: {
          Information: [{ CID: 2244, Synonym: ['Aspirin'] }],
        },
      }),
    );

    const client = new PubChemClient();
    const synonyms = await client.getSynonyms([2244]);

    expect(synonyms.get(2244)).toContain('Aspirin');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  }, 10_000);

  it('throws after exhausting retries on persistent 503', async () => {
    fetchMock
      .mockResolvedValueOnce(textResponse('Service Unavailable', 503))
      .mockResolvedValueOnce(textResponse('Service Unavailable', 503));

    const client = new PubChemClient();
    await expect(client.getSynonyms([2244])).rejects.toThrow();
  }, 10_000);

  it('parses plain-text fault response format', async () => {
    fetchMock.mockResolvedValueOnce(
      new Response('Status: 400\nCode: PUGREST.BadRequest\nMessage: Invalid request\n', {
        status: 400,
        headers: { 'Content-Type': 'text/plain' },
      }),
    );

    const client = new PubChemClient();
    await expect(client.getSynonyms([2244])).rejects.toThrow();
  });
});

// ── getAssaySummary — additional parseAssayTable cases ────────────────

describe('PubChemClient.getAssaySummary — additional parsing cases', () => {
  it('handles missing Activity Value column gracefully', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Table: {
          Columns: {
            Column: ['AID', 'Assay Name', 'Activity Outcome'],
          },
          Row: [{ Cell: [1000, 'Test Assay', 'Active'] }],
        },
      }),
    );

    const client = new PubChemClient();
    const { rows } = await client.getAssaySummary(2244);

    expect(rows).toHaveLength(1);
    expect(rows[0]!.activityValues).toEqual([]);
  });

  it('handles missing Activity Name column gracefully', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Table: {
          Columns: {
            Column: ['AID', 'Assay Name', 'Activity Outcome', 'Activity Value [nM]'],
          },
          Row: [{ Cell: [2000, 'Binding assay', 'Active', 5.0] }],
        },
      }),
    );

    const client = new PubChemClient();
    const { rows } = await client.getAssaySummary(2244);

    expect(rows[0]!.activityValues).toHaveLength(1);
    expect(rows[0]!.activityValues[0]!.value).toBe(5.0);
    expect(rows[0]!.activityValues[0]!.unit).toBe('nM');
    expect(rows[0]!.activityValues[0]!.name).toBeUndefined();
  });

  it('returns empty array on 404', async () => {
    fetchMock.mockResolvedValueOnce(textResponse('Not Found', 404));

    const client = new PubChemClient();
    const { rows } = await client.getAssaySummary(999999999);

    expect(rows).toEqual([]);
  });

  it('skips rows where AID is zero or NaN', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Table: {
          Columns: { Column: ['AID', 'Assay Name', 'Activity Outcome'] },
          Row: [
            { Cell: [0, 'Zero AID', 'Active'] },
            { Cell: [null, 'Null AID', 'Inactive'] },
            { Cell: [1000, 'Valid AID', 'Active'] },
          ],
        },
      }),
    );

    const client = new PubChemClient();
    const { rows } = await client.getAssaySummary(1);

    expect(rows).toHaveLength(1);
    expect(rows[0]!.aid).toBe(1000);
  });

  it('extracts target accession and gene ID when present', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        Table: {
          Columns: {
            Column: ['AID', 'Assay Name', 'Activity Outcome', 'Target Accession', 'Target GeneID'],
          },
          Row: [{ Cell: [500, 'COX-2 screen', 'Active', 'P35354', 5743] }],
        },
      }),
    );

    const client = new PubChemClient();
    const { rows } = await client.getAssaySummary(1);

    expect(rows[0]!.targetAccession).toBe('P35354');
    expect(rows[0]!.targetGeneId).toBe(5743);
  });
});

// ── getImage — typed not-found contract (#17) ─────────────────────────

describe('PubChemClient.getImage', () => {
  it('returns the PNG bytes on success', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    fetchMock.mockResolvedValueOnce(
      new Response(png, { status: 200, headers: { 'Content-Type': 'image/png' } }),
    );

    const client = new PubChemClient();
    const buffer = await client.getImage(2244);

    expect(new Uint8Array(buffer)).toEqual(png);
  });

  it('throws cid_not_found on 404, leaving the recovery hint to the caller contract', async () => {
    fetchMock.mockResolvedValueOnce(textResponse('Not Found', 404));

    const client = new PubChemClient();
    const err = (await client.getImage(999999999).catch((e) => e)) as McpError;

    expect(err.code).toBe(JsonRpcErrorCode.NotFound);
    expect(err.data).toEqual({ cid: 999999999, reason: 'cid_not_found' });
  });

  it('passes non-404 errors through without the cid_not_found wrapper', async () => {
    // fetchBinary retries 5xx once (#16), so a persistent failure needs two responses.
    fetchMock
      .mockResolvedValueOnce(textResponse('Service Unavailable', 503))
      .mockResolvedValueOnce(textResponse('Service Unavailable', 503));

    const client = new PubChemClient();
    const err = (await client.getImage(2244).catch((e) => e)) as McpError;

    expect(err).toBeInstanceOf(McpError);
    expect(err.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect((err.data as { reason?: string }).reason).toBeUndefined();
  }, 10_000);

  it('retries once on 5xx then returns the PNG bytes (#16)', async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    fetchMock
      .mockResolvedValueOnce(textResponse('Service Unavailable', 503))
      .mockResolvedValueOnce(
        new Response(png, { status: 200, headers: { 'Content-Type': 'image/png' } }),
      );

    const client = new PubChemClient();
    const buffer = await client.getImage(2244);

    expect(new Uint8Array(buffer)).toEqual(png);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  }, 10_000);

  it('maps a timeout to a classified Timeout instead of the raw abort (#16, #57)', async () => {
    vi.useFakeTimers();
    try {
      // PubChem never answers: the fetch settles only when the request's signal aborts.
      fetchMock.mockImplementation(
        (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init?.signal;
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          }),
      );

      const captured = new PubChemClient().getImage(2244).catch((e: unknown) => e);
      await vi.runAllTimersAsync();
      const err = (await captured) as McpError;

      expect(err).toBeInstanceOf(McpError);
      expect(err.code).toBe(JsonRpcErrorCode.Timeout);
      expect(err.message).not.toMatch(/abort/i);
      expect(err.message).not.toContain('/rest/pug');
    } finally {
      vi.useRealTimers();
    }
  });
});

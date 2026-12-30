/**
 * @fileoverview Tests for get-compound-details tool.
 * @module mcp-server/tools/definitions/get-compound-details.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCompoundDetails } from '@/mcp-server/tools/definitions/get-compound-details.tool.js';
import { readBlockquotes, readCommonMark, readTrailerValue } from '../../../helpers/commonmark.js';
import { hangUntilAborted, settle, track } from '../../../helpers/fake-timer-fetch.js';
import {
  answerParent,
  NO_PARENT,
  parentLookupCid,
  parentRecord,
  parentRequests,
} from '../../../helpers/pubchem-parent.js';
import { answerStatus } from '../../../helpers/pubchem-status.js';
import { formatBlock } from '../../../helpers/read-back.js';
import { runToolContract } from '../../../helpers/run-tool-contract.js';

const mockClient = {
  getProperties: vi.fn(),
  getDescription: vi.fn(),
  getSynonyms: vi.fn(),
  getClassification: vi.fn(),
  getLiveStatus: vi.fn(),
  getPreferredCids: vi.fn(),
  getParentCid: vi.fn(),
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
  // PubChem's answer for a compound it records no parent for (#128).
  mockClient.getParentCid.mockResolvedValue(null);
});

describe('getCompoundDetails handler', () => {
  it('fetches properties for a single CID', async () => {
    mockClient.getProperties.mockResolvedValueOnce([
      { CID: 2244, MolecularFormula: 'C9H8O4', MolecularWeight: 180.16 },
    ]);
    const ctx = createMockContext();
    const input = getCompoundDetails.input.parse({ cids: [2244] });
    const result = await getCompoundDetails.handler(input, ctx);

    expect(result.compounds).toHaveLength(1);
    expect(result.compounds[0]!.cid).toBe(2244);
    expect(result.compounds[0]!.found).toBe(true);
    expect(result.compounds[0]!.properties).toEqual({
      MolecularFormula: 'C9H8O4',
      MolecularWeight: 180.16,
    });
    expect(result.compounds[0]!.descriptions).toBeUndefined();
    expect(result.compounds[0]!.synonyms).toBeUndefined();
  });

  it('fetches multiple CIDs', async () => {
    mockClient.getProperties.mockResolvedValueOnce([
      { CID: 2244, MolecularFormula: 'C9H8O4' },
      { CID: 3672, MolecularFormula: 'C13H18O2' },
    ]);
    const ctx = createMockContext();
    const input = getCompoundDetails.input.parse({ cids: [2244, 3672] });
    const result = await getCompoundDetails.handler(input, ctx);

    expect(result.compounds).toHaveLength(2);
    expect(result.compounds[0]!.cid).toBe(2244);
    expect(result.compounds[1]!.cid).toBe(3672);
    expect(result.compounds.every((c) => c.found)).toBe(true);
  });

  it('includes descriptions when requested', async () => {
    mockClient.getProperties.mockResolvedValueOnce([{ CID: 2244, MolecularFormula: 'C9H8O4' }]);
    mockClient.getDescription.mockResolvedValueOnce([
      { source: 'DrugBank', text: 'Aspirin is an NSAID.' },
    ]);
    const ctx = createMockContext();
    const input = getCompoundDetails.input.parse({
      cids: [2244],
      includeDescription: true,
    });
    const result = await getCompoundDetails.handler(input, ctx);

    expect(result.compounds[0]!.descriptions).toEqual([
      { source: 'DrugBank', text: 'Aspirin is an NSAID.' },
    ]);
    expect(result.compounds[0]!.descriptionsTotal).toBe(1);
    expect(mockClient.getDescription).toHaveBeenCalledWith(2244, expect.any(AbortSignal));
  });

  it('handles empty descriptions gracefully', async () => {
    mockClient.getProperties.mockResolvedValueOnce([{ CID: 999, MolecularFormula: 'C1H1' }]);
    mockClient.getDescription.mockResolvedValueOnce([]);
    const ctx = createMockContext();
    const input = getCompoundDetails.input.parse({
      cids: [999],
      includeDescription: true,
    });
    const result = await getCompoundDetails.handler(input, ctx);

    expect(result.compounds[0]!.descriptions).toBeUndefined();
    expect(result.compounds[0]!.descriptionsTotal).toBeUndefined();
  });

  it('caps descriptions at maxDescriptions and reports total (#7 regression)', async () => {
    mockClient.getProperties.mockResolvedValueOnce([{ CID: 2244, MolecularFormula: 'C9H8O4' }]);
    const allDescs = Array.from({ length: 11 }, (_, i) => ({
      source: `Source ${i}`,
      text: `Description ${i} with sufficient unique prefix to avoid dedup collision.`,
    }));
    mockClient.getDescription.mockResolvedValueOnce(allDescs);
    const ctx = createMockContext();
    const input = getCompoundDetails.input.parse({
      cids: [2244],
      includeDescription: true,
      maxDescriptions: 3,
    });
    const result = await getCompoundDetails.handler(input, ctx);

    expect(result.compounds[0]!.descriptions).toHaveLength(3);
    expect(result.compounds[0]!.descriptionsTotal).toBe(11);
    // First three are preserved in order
    expect(result.compounds[0]!.descriptions![0]!.source).toBe('Source 0');
    expect(result.compounds[0]!.descriptions![2]!.source).toBe('Source 2');
  });

  it('respects maxDescriptions=20 upper bound', async () => {
    mockClient.getProperties.mockResolvedValueOnce([{ CID: 2244, MolecularFormula: 'C9H8O4' }]);
    const allDescs = Array.from({ length: 25 }, (_, i) => ({
      text: `Description ${i} unique prefix.`,
    }));
    mockClient.getDescription.mockResolvedValueOnce(allDescs);
    const ctx = createMockContext();
    const input = getCompoundDetails.input.parse({
      cids: [2244],
      includeDescription: true,
      maxDescriptions: 20,
    });
    const result = await getCompoundDetails.handler(input, ctx);

    expect(result.compounds[0]!.descriptions).toHaveLength(20);
    expect(result.compounds[0]!.descriptionsTotal).toBe(25);
  });

  it('signals not-found for nonexistent CIDs (#5 regression)', async () => {
    // PubChem returns {CID: x} with no other fields when the CID does not exist.
    mockClient.getProperties.mockResolvedValueOnce([{ CID: 999999999 }]);
    const ctx = createMockContext();
    const input = getCompoundDetails.input.parse({ cids: [999999999] });
    const result = await getCompoundDetails.handler(input, ctx);

    expect(result.compounds).toHaveLength(1);
    expect(result.compounds[0]!.found).toBe(false);
    expect(result.compounds[0]!.properties).toEqual({});
  });

  it('mixes found and not-found CIDs in batch (#5 regression)', async () => {
    mockClient.getProperties.mockResolvedValueOnce([
      { CID: 2244, MolecularFormula: 'C9H8O4' },
      { CID: 999999999 }, // not found
      { CID: 3672, MolecularFormula: 'C13H18O2' },
    ]);
    const ctx = createMockContext();
    const input = getCompoundDetails.input.parse({ cids: [2244, 999999999, 3672] });
    const result = await getCompoundDetails.handler(input, ctx);

    expect(result.compounds.map((c) => c.found)).toEqual([true, false, true]);
    expect(result.compounds[1]!.properties).toEqual({});
  });

  it('skips PUG View calls for not-found CIDs (#5 regression)', async () => {
    // Only the found CID should trigger a description / synonym / classification call.
    mockClient.getProperties.mockResolvedValueOnce([
      { CID: 2244, MolecularFormula: 'C9H8O4' },
      { CID: 999999999 },
    ]);
    mockClient.getDescription.mockResolvedValueOnce([{ text: 'Aspirin.' }]);
    mockClient.getSynonyms.mockResolvedValueOnce(new Map([[2244, ['Aspirin']]]));
    mockClient.getClassification.mockResolvedValueOnce(null);

    const ctx = createMockContext();
    const input = getCompoundDetails.input.parse({
      cids: [2244, 999999999],
      includeDescription: true,
      includeSynonyms: true,
      includeClassification: true,
    });
    await getCompoundDetails.handler(input, ctx);

    expect(mockClient.getDescription).toHaveBeenCalledTimes(1);
    expect(mockClient.getDescription).toHaveBeenCalledWith(2244, expect.any(AbortSignal));
    expect(mockClient.getSynonyms).toHaveBeenCalledTimes(1);
    expect(mockClient.getSynonyms).toHaveBeenCalledWith([2244], expect.any(AbortSignal));
    // Identity, not equality: two AbortSignals compare deep-equal.
    expect(mockClient.getSynonyms.mock.calls[0]?.[1]).toBe(ctx.signal);
    expect(mockClient.getClassification).toHaveBeenCalledTimes(1);
    expect(mockClient.getClassification).toHaveBeenCalledWith(2244, expect.any(AbortSignal));
  });

  it('includes synonyms when requested', async () => {
    mockClient.getProperties.mockResolvedValueOnce([{ CID: 2244, MolecularFormula: 'C9H8O4' }]);
    mockClient.getSynonyms.mockResolvedValueOnce(
      new Map([[2244, ['Aspirin', 'ASA', 'Acetylsalicylic acid']]]),
    );
    const ctx = createMockContext();
    const input = getCompoundDetails.input.parse({
      cids: [2244],
      includeSynonyms: true,
    });
    const result = await getCompoundDetails.handler(input, ctx);

    expect(result.compounds[0]!.synonyms).toEqual(['Aspirin', 'ASA', 'Acetylsalicylic acid']);
    expect(result.compounds[0]!.synonymsTotal).toBe(3);
  });

  it('caps synonyms at maxSynonyms and reports total (#24)', async () => {
    mockClient.getProperties.mockResolvedValueOnce([{ CID: 2244, MolecularFormula: 'C9H8O4' }]);
    const allSyns = Array.from({ length: 697 }, (_, i) => `Synonym ${i}`);
    mockClient.getSynonyms.mockResolvedValueOnce(new Map([[2244, allSyns]]));
    const ctx = createMockContext();
    const input = getCompoundDetails.input.parse({
      cids: [2244],
      includeSynonyms: true,
      maxSynonyms: 5,
    });
    const result = await getCompoundDetails.handler(input, ctx);

    expect(result.compounds[0]!.synonyms).toHaveLength(5);
    // Head-of-list cap preserves PubChem's relevance ordering.
    expect(result.compounds[0]!.synonyms![0]).toBe('Synonym 0');
    expect(result.compounds[0]!.synonymsTotal).toBe(697);
  });

  it.each([
    [
      'fails the call when PubChem fails the synonyms request',
      new McpError(
        JsonRpcErrorCode.ServiceUnavailable,
        'PubChem returned HTTP 503 after 2 attempts.',
      ),
    ],
    [
      'ends the call when the caller cancels during the synonyms request',
      new McpError(JsonRpcErrorCode.RequestCancelled, 'PubChem request cancelled by the caller.'),
    ],
  ])('%s (#119)', async (_label, failure) => {
    mockClient.getProperties.mockResolvedValueOnce([{ CID: 2244, MolecularFormula: 'C9H8O4' }]);
    mockClient.getSynonyms.mockRejectedValue(failure);

    const result = await runToolContract(getCompoundDetails, {
      cids: [2244],
      includeSynonyms: true,
    });

    expect(result.isError).toBe(true);
    expect((result.structuredContent as { error: { code: number } }).error.code).toBe(failure.code);
  });

  it('reads every found CID’s synonyms from one request, matched by CID (#119)', async () => {
    mockClient.getProperties.mockResolvedValueOnce([
      { CID: 3672, MolecularFormula: 'C13H18O2' },
      { CID: 999999999 },
      { CID: 2244, MolecularFormula: 'C9H8O4' },
    ]);
    // Keyed by CID, in an order other than the batch's.
    mockClient.getSynonyms.mockResolvedValueOnce(
      new Map([
        [2244, ['aspirin', 'ASA']],
        [3672, ['ibuprofen']],
      ]),
    );

    const result = await runToolContract(getCompoundDetails, {
      cids: [3672, 999999999, 2244],
      includeSynonyms: true,
    });

    expect(mockClient.getSynonyms).toHaveBeenCalledTimes(1);
    expect(mockClient.getSynonyms).toHaveBeenCalledWith([3672, 2244], expect.any(AbortSignal));
    const { compounds } = result.structuredContent as {
      compounds: Array<{ cid: number; synonyms?: string[]; synonymsTotal?: number }>;
    };
    expect(compounds.map((c) => [c.cid, c.synonyms, c.synonymsTotal])).toEqual([
      [3672, ['ibuprofen'], 1],
      [999999999, undefined, undefined],
      [2244, ['aspirin', 'ASA'], 2],
    ]);
    // content[] puts each list under its own compound's heading.
    const sections = readCommonMark(formatBlock(result)).split('⟨heading_open⟩');
    const sectionOf = (cid: number) => sections.find((s) => s.includes(`CID ${cid} (`)) ?? '';
    expect(sectionOf(3672)).toContain('⟨code_inline:ibuprofen⟩');
    expect(sectionOf(3672)).not.toContain('aspirin');
    expect(sectionOf(2244)).toContain('⟨code_inline:aspirin⟩ | ⟨code_inline:ASA⟩');
  });

  it('strips CID from properties', async () => {
    mockClient.getProperties.mockResolvedValueOnce([{ CID: 2244, MolecularFormula: 'C9H8O4' }]);
    const ctx = createMockContext();
    const input = getCompoundDetails.input.parse({ cids: [2244] });
    const result = await getCompoundDetails.handler(input, ctx);

    expect(result.compounds[0]!.properties).not.toHaveProperty('CID');
  });

  it('uses custom properties when specified', async () => {
    mockClient.getProperties.mockResolvedValueOnce([
      { CID: 2244, MolecularFormula: 'C9H8O4', XLogP: 1.2 },
    ]);
    const ctx = createMockContext();
    const input = getCompoundDetails.input.parse({
      cids: [2244],
      properties: ['XLogP'],
    });
    await getCompoundDetails.handler(input, ctx);

    // MolecularFormula rides along as the found/not-found discriminator, the other two to pick the
    // parent lookups.
    expect(mockClient.getProperties).toHaveBeenCalledWith(
      [2244],
      ['XLogP', 'MolecularFormula', 'CovalentUnitCount', 'Charge'],
      expect.any(AbortSignal),
    );
  });

  it('computes drug-likeness from properties', async () => {
    mockClient.getProperties.mockResolvedValueOnce([
      {
        CID: 2244,
        MolecularFormula: 'C9H8O4',
        MolecularWeight: 180.16,
        XLogP: 1.2,
        HBondDonorCount: 1,
        HBondAcceptorCount: 4,
        TPSA: 63.6,
        RotatableBondCount: 3,
      },
    ]);
    const ctx = createMockContext();
    const input = getCompoundDetails.input.parse({
      cids: [2244],
      includeDrugLikeness: true,
    });
    const result = await getCompoundDetails.handler(input, ctx);
    const dl = result.compounds[0]!.drugLikeness;

    expect(dl).toBeDefined();
    expect(dl!.pass).toBe(true);
    expect(dl!.lipinski.violations).toBe(0);
    expect(dl!.lipinski.mw).toEqual({ limit: 500, pass: true, value: 180.16 });
    expect(dl!.veber.violations).toBe(0);
  });

  it('detects drug-likeness violations', async () => {
    mockClient.getProperties.mockResolvedValueOnce([
      {
        CID: 99999,
        MolecularFormula: 'C45H72N10O12',
        MolecularWeight: 900,
        XLogP: 8,
        HBondDonorCount: 7,
        HBondAcceptorCount: 15,
        TPSA: 200,
        RotatableBondCount: 15,
      },
    ]);
    const ctx = createMockContext();
    const input = getCompoundDetails.input.parse({
      cids: [99999],
      includeDrugLikeness: true,
    });
    const result = await getCompoundDetails.handler(input, ctx);
    const dl = result.compounds[0]!.drugLikeness;

    expect(dl!.pass).toBe(false);
    expect(dl!.lipinski.violations).toBe(4);
    expect(dl!.veber.violations).toBe(2);
    expect(dl!.lipinski.mw.pass).toBe(false);
    expect(dl!.lipinski.xLogP.pass).toBe(false);
  });

  it('returns null pass when properties are unavailable', async () => {
    // Compound exists (has a formula) but the drug-likeness inputs are missing.
    mockClient.getProperties.mockResolvedValueOnce([
      { CID: 2244, MolecularFormula: 'C9H8O4', IUPACName: '2-acetyloxybenzoic acid' },
    ]);
    const ctx = createMockContext();
    const input = getCompoundDetails.input.parse({
      cids: [2244],
      includeDrugLikeness: true,
    });
    const result = await getCompoundDetails.handler(input, ctx);
    const dl = result.compounds[0]!.drugLikeness;

    expect(dl!.pass).toBeNull();
    expect(dl!.lipinski.violations).toBe(0);
    expect(dl!.lipinski.mw.pass).toBeNull();
    expect(dl!.lipinski.mw.value).toBeNull();
  });

  it('coerces string-valued numeric properties (PubChem returns MW as string)', async () => {
    mockClient.getProperties.mockResolvedValueOnce([
      {
        CID: 2244,
        MolecularFormula: 'C9H8O4',
        MolecularWeight: '180.16',
        XLogP: 1.2,
        HBondDonorCount: 1,
        HBondAcceptorCount: 4,
        TPSA: 63.6,
        RotatableBondCount: 3,
      },
    ]);
    const ctx = createMockContext();
    const input = getCompoundDetails.input.parse({
      cids: [2244],
      includeDrugLikeness: true,
    });
    const result = await getCompoundDetails.handler(input, ctx);
    const dl = result.compounds[0]!.drugLikeness;

    expect(dl!.pass).toBe(true);
    expect(dl!.lipinski.mw).toEqual({ limit: 500, pass: true, value: 180.16 });
  });

  it('returns null pass when any rule is indeterminate', async () => {
    // MW, XLogP, HBD, HBA, TPSA present; RotatableBondCount missing → null
    mockClient.getProperties.mockResolvedValueOnce([
      {
        CID: 2244,
        MolecularFormula: 'C9H8O4',
        MolecularWeight: 180.16,
        XLogP: 1.2,
        HBondDonorCount: 1,
        HBondAcceptorCount: 4,
        TPSA: 63.6,
      },
    ]);
    const ctx = createMockContext();
    const input = getCompoundDetails.input.parse({
      cids: [2244],
      includeDrugLikeness: true,
    });
    const result = await getCompoundDetails.handler(input, ctx);

    expect(result.compounds[0]!.drugLikeness!.pass).toBeNull();
  });

  it('includes classification when requested', async () => {
    mockClient.getProperties.mockResolvedValueOnce([{ CID: 2244, MolecularFormula: 'C9H8O4' }]);
    mockClient.getClassification.mockResolvedValueOnce({
      atcCodes: [{ code: 'N02BA01', description: 'Acetylsalicylic acid', levels: [] }],
      fdaClasses: ['Nonsteroidal Anti-inflammatory Drug'],
      fdaMechanisms: ['Cyclooxygenase Inhibitors'],
      meshClasses: [
        {
          name: 'Anti-Inflammatory Agents, Non-Steroidal',
          description: 'Anti-inflammatory agents that are non-steroidal in nature.',
        },
      ],
    });
    const ctx = createMockContext();
    const input = getCompoundDetails.input.parse({
      cids: [2244],
      includeClassification: true,
    });
    const result = await getCompoundDetails.handler(input, ctx);

    expect(result.compounds[0]!.classification).toBeDefined();
    expect(result.compounds[0]!.classification!.fdaClasses).toContain(
      'Nonsteroidal Anti-inflammatory Drug',
    );
    expect(mockClient.getClassification).toHaveBeenCalledWith(2244, expect.any(AbortSignal));
  });

  it('handles null classification gracefully', async () => {
    mockClient.getProperties.mockResolvedValueOnce([{ CID: 241, MolecularFormula: 'H2O' }]);
    mockClient.getClassification.mockResolvedValueOnce(null);
    const ctx = createMockContext();
    const input = getCompoundDetails.input.parse({
      cids: [241],
      includeClassification: true,
    });
    const result = await getCompoundDetails.handler(input, ctx);

    expect(result.compounds[0]!.classification).toBeUndefined();
  });
});

describe('getCompoundDetails — ATC hierarchy on both surfaces (#64)', () => {
  const aspirinAtc = [
    {
      code: 'N02BA01',
      description: 'Acetylsalicylic acid',
      levels: [
        { code: 'N', description: 'Nervous system' },
        { code: 'N02', description: 'Analgesics' },
        { code: 'N02B', description: 'Other analgesics and antipyretics' },
        { code: 'N02BA', description: 'Salicylic acid and derivatives' },
      ],
    },
    { code: 'C10AA05', description: '', levels: [] },
  ];

  it('carries each code’s levels in structuredContent and renders its path in content[]', async () => {
    mockClient.getProperties.mockResolvedValueOnce([{ CID: 2244, MolecularFormula: 'C9H8O4' }]);
    mockClient.getClassification.mockResolvedValueOnce({
      atcCodes: aspirinAtc,
      fdaClasses: [],
      fdaMechanisms: [],
      meshClasses: [],
    });

    const result = await runToolContract(getCompoundDetails, {
      cids: [2244],
      includeClassification: true,
    });

    expect(result.isError).toBeFalsy();
    const structured = result.structuredContent as {
      compounds: Array<{ classification?: { atcCodes: unknown } }>;
    };
    expect(structured.compounds[0]!.classification!.atcCodes).toEqual(aspirinAtc);
    const text = result.content
      .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    // One nested list item per code; a bare-only code renders alone — no empty description
    // or "> " path behind it.
    expect(readCommonMark(text)).toContain(
      [
        'ATC:',
        '⟨bullet_list_open⟩',
        '⟨list_item_open⟩',
        'N02BA01: N Nervous system > N02 Analgesics > N02B Other analgesics and antipyretics > N02BA Salicylic acid and derivatives > N02BA01 Acetylsalicylic acid',
        '⟨list_item_close⟩',
        '⟨list_item_open⟩',
        'C10AA05',
        '⟨list_item_close⟩',
        '⟨bullet_list_close⟩',
      ].join('\n\n'),
    );
  });

  it('rejects an ATC entry without levels at the output schema', () => {
    const parse = () =>
      getCompoundDetails.output.parse({
        compounds: [
          {
            cid: 2244,
            found: true,
            properties: {},
            classification: {
              atcCodes: [{ code: 'N02BA01', description: 'Acetylsalicylic acid' }],
              fdaClasses: [],
              fdaMechanisms: [],
              meshClasses: [],
            },
          },
        ],
      });

    expect(parse).toThrow(/levels/);
  });
});

describe('getCompoundDetails format', () => {
  it('formats compound with properties', () => {
    const blocks = getCompoundDetails.format!({
      compounds: [
        {
          cid: 2244,
          found: true,
          properties: {
            IUPACName: '2-acetoxybenzoic acid',
            MolecularFormula: 'C9H8O4',
            MolecularWeight: 180.16,
            CanonicalSMILES: 'CC(=O)OC1=CC=CC=C1C(=O)O',
          },
        },
      ],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('CID 2244');
    expect(text).toContain('2-acetoxybenzoic acid');
    expect(text).toContain('C9H8O4');
    expect(text).toContain('180.16');
  });

  it('formats compound with descriptions and synonyms', () => {
    const blocks = getCompoundDetails.format!({
      compounds: [
        {
          cid: 2244,
          found: true,
          properties: {},
          descriptions: [{ source: 'DrugBank', text: 'A non-steroidal anti-inflammatory drug.' }],
          descriptionsTotal: 1,
          synonyms: ['Aspirin', 'ASA'],
        },
      ],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('non-steroidal');
    expect(text).toContain('Description (DrugBank)');
    expect(text).toContain('`Aspirin` | `ASA`');
  });

  it('renders how many descriptions of the total a page holds (#7, #123)', () => {
    const blocks = getCompoundDetails.format!({
      compounds: [
        {
          cid: 2244,
          found: true,
          properties: {},
          descriptions: [
            { source: 'A', text: 'first' },
            { source: 'B', text: 'second' },
            { source: 'C', text: 'third' },
          ],
          descriptionsTotal: 11,
        },
      ],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('**Descriptions** (showing 3 of 11 total)');
    expect(text).not.toMatch(/more/i);
    expect(text).toContain('Description (A)');
    expect(text).toContain('Description (C)');
  });

  it('renders the total alone when every description is on the page (#7, #123)', () => {
    const blocks = getCompoundDetails.format!({
      compounds: [
        {
          cid: 2244,
          found: true,
          properties: {},
          descriptions: [{ text: 'only one' }],
          descriptionsTotal: 1,
        },
      ],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('**Descriptions** (1 total)');
    expect(text).not.toMatch(/showing|more/i);
    // Description text is framed as a blockquote data block under the label (#27).
    expect(text).toContain('**Description:**');
    expect(text).toContain('> only one');
  });

  it('renders not-found header for missing CIDs (#5 regression)', () => {
    const blocks = getCompoundDetails.format!({
      compounds: [{ cid: 999999999, found: false, properties: {} }],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('CID 999999999 — not found in PubChem');
    expect(text).not.toContain('**Formula:**');
  });

  it('formats drug-likeness assessment', () => {
    const blocks = getCompoundDetails.format!({
      compounds: [
        {
          cid: 2244,
          found: true,
          properties: {},
          drugLikeness: {
            lipinski: {
              hba: { limit: 10, pass: true, value: 4 },
              hbd: { limit: 5, pass: true, value: 1 },
              mw: { limit: 500, pass: true, value: 180.16 },
              violations: 0,
              xLogP: { limit: 5, pass: true, value: 1.2 },
            },
            pass: true,
            veber: {
              rotatableBonds: { limit: 10, pass: true, value: 3 },
              tpsa: { limit: 140, pass: true, value: 63.6 },
              violations: 0,
            },
          },
        },
      ],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('Drug-likeness');
    expect(text).toContain('PASS');
    expect(text).toContain('0/4 violations');
    expect(text).toContain('0/2 violations');
  });

  it('formats classification', () => {
    const blocks = getCompoundDetails.format!({
      compounds: [
        {
          cid: 2244,
          found: true,
          properties: {},
          classification: {
            atcCodes: [
              {
                code: 'N02BA01',
                description: 'Acetylsalicylic acid',
                levels: [{ code: 'N', description: 'Nervous system' }],
              },
            ],
            fdaClasses: ['Nonsteroidal Anti-inflammatory Drug'],
            fdaMechanisms: ['Cyclooxygenase Inhibitors'],
            meshClasses: [
              {
                name: 'Anti-Inflammatory Agents, Non-Steroidal',
                description: 'Anti-inflammatory agents that are non-steroidal in nature.',
              },
            ],
          },
        },
      ],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;
    expect(text).toContain('Classification');
    expect(text).toContain('Nonsteroidal Anti-inflammatory Drug');
    expect(text).toContain('N02BA01');
    expect(text).toContain('Cyclooxygenase Inhibitors');
    expect(readCommonMark(text)).toContain(
      '⟨strong⟩Anti-Inflammatory Agents, Non-Steroidal:⟨/strong⟩ Anti-inflammatory agents that are non-steroidal in nature.',
    );
  });

  it('labels CanonicalSMILES as Canonical SMILES, keeping the isomeric line beside it', () => {
    const textOf = (properties: Record<string, unknown>) =>
      (
        getCompoundDetails.format!({ compounds: [{ cid: 1, found: true, properties }] })[0] as {
          text: string;
        }
      ).text;

    const both = textOf({ CanonicalSMILES: 'CC(N)O', IsomericSMILES: 'C[C@@H](N)O' });
    expect(readTrailerValue(both, 'Canonical SMILES')).toBe('CC(N)O');
    expect(readTrailerValue(both, 'Isomeric SMILES')).toBe('C[C@@H](N)O');
    // PubChem now calls the stereo form "SMILES", so no line carries that bare label.
    expect(readTrailerValue(both, 'SMILES')).toBeUndefined();

    // Equal to the canonical one, the isomeric line still renders: content[] carries every
    // property structuredContent does.
    const same = textOf({ CanonicalSMILES: 'CCC', IsomericSMILES: 'CCC' });
    expect(readTrailerValue(same, 'Canonical SMILES')).toBe('CCC');
    expect(readTrailerValue(same, 'Isomeric SMILES')).toBe('CCC');

    const isomericOnly = textOf({ IsomericSMILES: 'C[C@@H](N)O' });
    expect(readTrailerValue(isomericOnly, 'Isomeric SMILES')).toBe('C[C@@H](N)O');
    expect(readTrailerValue(isomericOnly, 'Canonical SMILES')).toBeUndefined();
  });
});

type Result = Awaited<ReturnType<typeof runToolContract>>;

type Rejection = {
  error: { code: number; message: string; data: { recovery: { hint: string } } };
};

/** The rejection a schema failure returns, asserted as -32602 before the handler ran. */
function rejectionOf(result: Result): Rejection['error'] {
  expect(result.isError).toBe(true);
  const { error } = result.structuredContent as Rejection;
  expect(error.code).toBe(-32602);
  expect(mockClient.getProperties).not.toHaveBeenCalled();
  return error;
}

const MESSAGE_PREFIX =
  'Input validation error: Invalid arguments for tool pubchem_get_compound_details: ';

type Structured = {
  compounds: Array<{ cid: number; found: boolean; properties: Record<string, unknown> }>;
  unprocessed?: number[];
  cappedInputs?: unknown[];
};

// ── cid and a lone CID read as cids (#91) ─────────────────────────────

describe('getCompoundDetails reads cid and a lone CID as cids (#91)', () => {
  beforeEach(() => {
    mockClient.getProperties.mockImplementation(async (cids: number[]) =>
      cids.map((CID) => ({ CID, MolecularFormula: 'C8H10N4O2' })),
    );
  });

  it.each<[string, unknown]>([
    ['cid as a number', { cid: 2519 }],
    ['cid as a numeric string', { cid: '2519' }],
    ['a lone CID', { cids: 2519 }],
    ['a lone numeric-string CID', { cids: '2519' }],
  ])('answers %s as it answers cids: [2519]', async (_label, input) => {
    const expected = await runToolContract(getCompoundDetails, { cids: [2519] });
    const result = await runToolContract(getCompoundDetails, input as never);

    expect(result.isError).toBeFalsy();
    expect(result).toEqual(expected);
    expect(mockClient.getProperties.mock.calls.map(([cids]) => cids)).toEqual([[2519], [2519]]);
  });

  it('rejects a cid that spells no CID, naming the key it validated', async () => {
    const error = rejectionOf(
      await runToolContract(getCompoundDetails, { cid: 'caffeine' } as never),
    );

    expect(error.message).toBe(
      `${MESSAGE_PREFIX}cids: Invalid input: expected array, received string`,
    );
    expect(error.data.recovery.hint).toMatch(/ Validated cid as cids\.$/);
  });

  it('rejects cid sent beside cids', async () => {
    const error = rejectionOf(
      await runToolContract(getCompoundDetails, { cid: 2519, cids: [702] } as never),
    );

    expect(error.data.recovery.hint).toContain(
      'cid is an alias of cids; send one of them, not both.',
    );
  });

  it.each<[unknown[], number[]]>([
    [['2519'], [2519]],
    [
      [2519, '702'],
      [2519, 702],
    ],
  ])('validates cids %j as %j on the first parse, with no argument repair', (sent, parsed) => {
    const result = getCompoundDetails.input.safeParse({ cids: sent });
    expect(result.success).toBe(true);
    expect(result.data?.cids).toEqual(parsed);
  });

  const range = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  const notANumber = [
    'cids.0: Invalid input: expected number, received string',
    'Send cids.0 as a number, not a string.',
  ] as const;

  it.each<[string, unknown[], string, string]>([
    [
      'an empty list',
      [],
      'cids: Too small: expected array to have >=1 items',
      'cids: Too small: expected array to have >=1 items',
    ],
    [
      '1,001 CIDs',
      range(1001),
      'cids: Too big: expected array to have <=1000 items',
      'cids: Too big: expected array to have <=1000 items',
    ],
    [
      'a zero',
      [0],
      'cids.0: Too small: expected number to be >=1',
      'cids.0: Too small: expected number to be >=1',
    ],
    [
      'a fraction',
      [2519.5],
      'cids.0: Invalid input: expected int, received number',
      'Send cids.0 as an integer, not a fractional number.',
    ],
    ['a decimal string', ['1.0'], ...notANumber],
    ['a zero-padded string', ['01'], ...notANumber],
    ['a negative-zero string', ['-0'], ...notANumber],
    ['an empty string', [''], ...notANumber],
  ])('rejects %s with the message and hint it got before', async (_label, cids, issue, hint) => {
    const error = rejectionOf(await runToolContract(getCompoundDetails, { cids } as never));

    expect(error.message).toBe(`${MESSAGE_PREFIX}${issue}`);
    expect(error.data.recovery.hint).toBe(hint);
  });

  it('still serves a list past the per-call cap up to the cap, the rest unprocessed', async () => {
    const result = await runToolContract(getCompoundDetails, { cids: range(101) });
    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as Structured;

    expect(sc.compounds.map((c) => c.cid)).toEqual(range(100));
    expect(sc.unprocessed).toEqual([101]);
    expect(sc.cappedInputs).toEqual([
      { input: 'cids', requested: 101, served: 100, unprocessed: 1 },
    ]);
  });
});

// ── PubChem's current property names (#92) ────────────────────────────

/** CID 5793 (glucose) as the client returns it: keyed by this server's names, which
 * `normalizePropertyNames` maps PubChem's `SMILES` / `ConnectivitySMILES` response keys to. */
const GLUCOSE: Record<string, unknown> = {
  MolecularFormula: 'C6H12O6',
  IsomericSMILES: 'C([C@@H]1[C@H]([C@@H]([C@H](C(O1)O)O)O)O)O',
  CanonicalSMILES: 'C(C1C(C(C(C(O1)O)O)O)O)O',
  MolecularWeight: '180.16',
  XLogP: -2.6,
  HBondDonorCount: 5,
  HBondAcceptorCount: 6,
  TPSA: 110,
  RotatableBondCount: 1,
};

/** The properties each getProperties call asked PubChem for. */
const requestedProperties = () => mockClient.getProperties.mock.calls.map(([, props]) => props);

/** `props` as the request PubChem receives: MolecularFormula, the found/not-found discriminator,
 * and the two values that pick the parent lookups, each appended unless already named. */
const withRideAlongs = (props: string[]) => [
  ...new Set([...props, 'MolecularFormula', 'CovalentUnitCount', 'Charge']),
];

describe('getCompoundDetails reads PubChem current property names (#92)', () => {
  beforeEach(() => {
    mockClient.getProperties.mockImplementation(async (cids: number[], props: string[]) =>
      cids.map((CID) => ({ CID, ...Object.fromEntries(props.map((p) => [p, GLUCOSE[p]])) })),
    );
  });

  it.each<[string, unknown, string[]]>([
    ['SMILES', ['SMILES'], ['IsomericSMILES']],
    ['ConnectivitySMILES', ['ConnectivitySMILES'], ['CanonicalSMILES']],
    ['both forms of the stereo SMILES', ['SMILES', 'IsomericSMILES'], ['IsomericSMILES']],
    ['the lone string SMILES', 'SMILES', ['IsomericSMILES']],
    [
      'a repeated older name',
      ['IsomericSMILES', 'MolecularWeight', 'IsomericSMILES'],
      ['IsomericSMILES', 'MolecularWeight'],
    ],
  ])(
    'answers %s under this server’s name, naming each property once',
    async (_label, properties, read) => {
      const result = await runToolContract(getCompoundDetails, {
        cids: [5793],
        properties,
      } as never);

      expect(result.isError).toBeFalsy();
      expect(requestedProperties()).toEqual([withRideAlongs(read)]);
      const sc = result.structuredContent as Structured;
      expect(sc.compounds[0]!.properties).toEqual(
        Object.fromEntries(read.map((p) => [p, GLUCOSE[p]])),
      );
    },
  );

  it('answers the current names exactly as it answers the older ones', async () => {
    const older = await runToolContract(getCompoundDetails, {
      cids: [5793],
      properties: ['IsomericSMILES', 'CanonicalSMILES'],
    });
    const current = await runToolContract(getCompoundDetails, {
      cids: [5793],
      properties: ['SMILES', 'ConnectivitySMILES'],
    } as never);

    expect(older.isError).toBeFalsy();
    expect(current).toEqual(older);
    expect(requestedProperties()).toEqual([
      withRideAlongs(['IsomericSMILES', 'CanonicalSMILES']),
      withRideAlongs(['IsomericSMILES', 'CanonicalSMILES']),
    ]);
  });

  it('still wraps the lone string MolecularWeight', async () => {
    const result = await runToolContract(getCompoundDetails, {
      cids: [5793],
      properties: 'MolecularWeight',
    } as never);

    expect(result.isError).toBeFalsy();
    expect(requestedProperties()).toEqual([withRideAlongs(['MolecularWeight'])]);
  });

  it.each(['smiles', 'AbsoluteSMILES'])('still rejects %s', async (name) => {
    const error = rejectionOf(
      await runToolContract(getCompoundDetails, { cids: [5793], properties: [name] } as never),
    );
    expect(error.message).toContain('properties.0: Invalid option');
  });

  it.each<[string, string[], string[]]>([
    [
      'older names',
      ['MolecularWeight', 'TPSA'],
      [
        'MolecularWeight',
        'TPSA',
        'XLogP',
        'HBondDonorCount',
        'HBondAcceptorCount',
        'RotatableBondCount',
      ],
    ],
    [
      'a current name beside its older one',
      ['SMILES', 'IsomericSMILES', 'MolecularWeight'],
      [
        'IsomericSMILES',
        'MolecularWeight',
        'XLogP',
        'HBondDonorCount',
        'HBondAcceptorCount',
        'TPSA',
        'RotatableBondCount',
      ],
    ],
  ])(
    'appends the drug-likeness inputs to %s, naming each property once',
    async (_label, properties, read) => {
      const result = await runToolContract(getCompoundDetails, {
        cids: [5793],
        properties,
        includeDrugLikeness: true,
      } as never);

      expect(result.isError).toBeFalsy();
      expect(requestedProperties()).toEqual([withRideAlongs(read)]);
    },
  );

  it('states the name pairing in the output properties description', () => {
    const schema = getCompoundDetails.output['~standard'].jsonSchema.output({
      target: 'draft-2020-12',
    }) as {
      properties: {
        compounds: { items: { properties: { properties: { description: string } } } };
      };
    };
    const { description } = schema.properties.compounds.items.properties.properties;
    expect(description).toMatch(/\bSMILES\b[^.]*\bIsomericSMILES\b/);
    expect(description).toMatch(/\bConnectivitySMILES\b[^.]*\bCanonicalSMILES\b/);
  });
});

// ── properties: [] reads as unset (fold-in) ───────────────────────────

/** The core set `properties` defaults to, as its description lists it. */
const CORE_SET = [
  'Title',
  'MolecularFormula',
  'MolecularWeight',
  'IUPACName',
  'CanonicalSMILES',
  'IsomericSMILES',
  'InChIKey',
  'XLogP',
  'TPSA',
  'HBondDonorCount',
  'HBondAcceptorCount',
  'RotatableBondCount',
  'HeavyAtomCount',
  'Charge',
  'Complexity',
];

describe('getCompoundDetails reads an empty properties list as the default core set', () => {
  beforeEach(() => {
    // As the real client does: no properties, no request, no rows.
    mockClient.getProperties.mockImplementation(async (cids: number[], props: string[]) =>
      props.length === 0 ? [] : cids.map((CID) => ({ CID, MolecularFormula: 'C9H8O4' })),
    );
  });

  it.each<[string, Record<string, unknown>]>([
    ['omitted', {}],
    ['empty', { properties: [] }],
  ])(
    'fetches the core set when properties is %s, and finds the compound',
    async (_label, extra) => {
      const result = await runToolContract(getCompoundDetails, { cids: [2244], ...extra });

      expect(result.isError).toBeFalsy();
      expect(requestedProperties()).toEqual([withRideAlongs(CORE_SET)]);
      const sc = result.structuredContent as Structured;
      expect(sc.compounds[0]).toMatchObject({ cid: 2244, found: true });
      const text = (result.content[0] as { type: 'text'; text: string }).text;
      expect(text).toContain('## CID 2244 (found, live)');
      expect(readTrailerValue(text, 'Formula')).toBe('C9H8O4');
    },
  );
});

// ── A real compound lacking the requested properties is found (fold-in); Title by default (#101) ──

/**
 * Two compounds as PubChem holds them (property table, 2026-11-23), keyed by this server's
 * property names: celecoxib, and CID 130000000, which has no Title.
 */
const PUBCHEM_RECORDS = new Map<number, Record<string, unknown>>([
  [
    2662,
    {
      MolecularFormula: 'C17H14F3N3O2S',
      MolecularWeight: '381.4',
      IsomericSMILES: 'CC1=CC=C(C=C1)C2=CC(=NN2C3=CC=C(C=C3)S(=O)(=O)N)C(F)(F)F',
      CanonicalSMILES: 'CC1=CC=C(C=C1)C2=CC(=NN2C3=CC=C(C=C3)S(=O)(=O)N)C(F)(F)F',
      InChIKey: 'RZEKVGVHFLEQIL-UHFFFAOYSA-N',
      IUPACName: '4-[5-(4-methylphenyl)-3-(trifluoromethyl)pyrazol-1-yl]benzenesulfonamide',
      XLogP: 3.4,
      TPSA: 86.4,
      Complexity: 577,
      Charge: 0,
      HBondDonorCount: 1,
      HBondAcceptorCount: 7,
      RotatableBondCount: 3,
      HeavyAtomCount: 26,
      Title: 'Celecoxib',
    },
  ],
  [
    130000000,
    {
      MolecularFormula: 'C10H14N2O',
      MolecularWeight: '178.23',
      IsomericSMILES: 'COC1=CC(=C(C=C1)N)C(C=C)N',
      CanonicalSMILES: 'COC1=CC(=C(C=C1)N)C(C=C)N',
      InChIKey: 'LHAZJQZQZQKHKJ-UHFFFAOYSA-N',
      IUPACName: '2-(1-aminoprop-2-enyl)-4-methoxyaniline',
      XLogP: 1.5,
      TPSA: 61.3,
      Complexity: 172,
      Charge: 0,
      HBondDonorCount: 2,
      HBondAcceptorCount: 3,
      RotatableBondCount: 3,
      HeavyAtomCount: 13,
    },
  ],
]);

/** Answers getProperties as PUG REST's property table does: each row holds the CID and the
 * requested properties the compound has, so a CID with no record (1234567890) comes back as its
 * CID alone — and so does a real compound holding none of the requested properties. CID
 * 130000000 is non-live, with no preferred CID (sids, 2026-12-03). */
function servePubChemRows() {
  mockClient.getProperties.mockImplementation(async (cids: number[], props: string[]) =>
    cids.map((CID) => {
      const record = PUBCHEM_RECORDS.get(CID) ?? {};
      return {
        CID,
        ...Object.fromEntries(props.flatMap((p) => (p in record ? [[p, record[p]]] : []))),
      };
    }),
  );
  mockClient.getLiveStatus.mockImplementation(
    async (cids: number[]) => new Map(cids.map((cid) => [cid, cid !== 130000000])),
  );
}

describe('getCompoundDetails finds a real compound that lacks every requested property (fold-in)', () => {
  beforeEach(servePubChemRows);

  it('reports a CID PubChem has no record for as not found on both surfaces', async () => {
    const result = await runToolContract(getCompoundDetails, {
      cids: [1234567890],
      properties: ['Title'],
    });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as Structured).compounds).toEqual([
      { cid: 1234567890, found: false, properties: {} },
    ]);
    expect(formatBlock(result)).toContain('## CID 1234567890 — not found in PubChem');
  });

  it('answers { cids: [130000000], properties: ["Title"] } as found, with neither Title nor MolecularFormula', async () => {
    const result = await runToolContract(getCompoundDetails, {
      cids: [130000000],
      properties: ['Title'],
    });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as Structured).compounds).toEqual([
      { cid: 130000000, found: true, live: false, properties: {} },
    ]);
    const text = formatBlock(result);
    expect(text).toContain('## CID 130000000 (found, non-live)');
    expect(readTrailerValue(text, 'Title')).toBeUndefined();
    expect(readTrailerValue(text, 'Formula')).toBeUndefined();
    expect(readCommonMark(text)).toContain(
      '⟨strong⟩Properties:⟨/strong⟩ PubChem records none of the requested properties for this compound.',
    );
  });

  it('keeps MolecularFormula when the caller asked for it', async () => {
    const result = await runToolContract(getCompoundDetails, {
      cids: [130000000],
      properties: ['Title', 'MolecularFormula'],
    });

    expect((result.structuredContent as Structured).compounds).toEqual([
      { cid: 130000000, found: true, live: false, properties: { MolecularFormula: 'C10H14N2O' } },
    ]);
    expect(readTrailerValue(formatBlock(result), 'Formula')).toBe('C10H14N2O');
  });

  it('asks PubChem for MolecularFormula beside the requested properties, naming it once', async () => {
    await runToolContract(getCompoundDetails, { cids: [2662], properties: ['Title', 'XLogP'] });
    await runToolContract(getCompoundDetails, {
      cids: [2662],
      properties: ['MolecularFormula', 'Title'],
    });

    expect(requestedProperties()).toEqual([
      ['Title', 'XLogP', 'MolecularFormula', 'CovalentUnitCount', 'Charge'],
      ['MolecularFormula', 'Title', 'CovalentUnitCount', 'Charge'],
    ]);
  });

  it('sorts a mixed batch into found and not found, each record holding only what was asked', async () => {
    const result = await runToolContract(getCompoundDetails, {
      cids: [2662, 1234567890, 130000000],
      properties: ['Title'],
    });

    expect((result.structuredContent as Structured).compounds).toEqual([
      { cid: 2662, found: true, live: true, properties: { Title: 'Celecoxib' } },
      { cid: 1234567890, found: false, properties: {} },
      { cid: 130000000, found: true, live: false, properties: {} },
    ]);
  });
});

describe('getCompoundDetails returns Title in its default property set (#101)', () => {
  beforeEach(servePubChemRows);

  it('answers { cids: [2662] } with Title "Celecoxib", rendered above the IUPAC name', async () => {
    const result = await runToolContract(getCompoundDetails, { cids: [2662] });

    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as Structured;
    expect(sc.compounds[0]!.properties.Title).toBe('Celecoxib');
    expect(readCommonMark(formatBlock(result))).toContain(
      '⟨strong⟩Title:⟨/strong⟩ ⟨code_inline:Celecoxib⟩\n⟨strong⟩IUPAC Name:⟨/strong⟩ ⟨code_inline:4-[5-(4-methylphenyl)-3-(trifluoromethyl)pyrazol-1-yl]benzenesulfonamide⟩',
    );
  });

  it('leaves Title out where PubChem has none (CID 130000000), never filling it from IUPACName', async () => {
    const result = await runToolContract(getCompoundDetails, { cids: [130000000] });

    const compound = (result.structuredContent as Structured).compounds[0]!;
    expect(compound).toMatchObject({ cid: 130000000, found: true });
    expect(compound.properties).not.toHaveProperty('Title');
    expect(compound.properties.IUPACName).toBe('2-(1-aminoprop-2-enyl)-4-methoxyaniline');
    const text = formatBlock(result);
    expect(readTrailerValue(text, 'Title')).toBeUndefined();
    expect(readTrailerValue(text, 'IUPAC Name')).toBe('2-(1-aminoprop-2-enyl)-4-methoxyaniline');
  });

  it('returns no Title for an explicit properties list without it', async () => {
    const result = await runToolContract(getCompoundDetails, {
      cids: [2662],
      properties: ['IUPACName'],
    });

    expect((result.structuredContent as Structured).compounds[0]!.properties).toEqual({
      IUPACName: '4-[5-(4-methylphenyl)-3-(trifluoromethyl)pyrazol-1-yl]benzenesulfonamide',
    });
    expect(readTrailerValue(formatBlock(result), 'Title')).toBeUndefined();
  });
});

// ── A zero Charge renders in content[] (#115) ─────────────────────────────

/** CID 2244 (aspirin) as PubChem's property table returns the default set (2026-12-09). */
const ASPIRIN: Record<string, unknown> = {
  MolecularFormula: 'C9H8O4',
  MolecularWeight: '180.16',
  IsomericSMILES: 'CC(=O)OC1=CC=CC=C1C(=O)O',
  CanonicalSMILES: 'CC(=O)OC1=CC=CC=C1C(=O)O',
  InChIKey: 'BSYNRYMUTXBXSQ-UHFFFAOYSA-N',
  IUPACName: '2-acetyloxybenzoic acid',
  XLogP: 1.2,
  TPSA: 63.6,
  Complexity: 212,
  Charge: 0,
  HBondDonorCount: 1,
  HBondAcceptorCount: 4,
  RotatableBondCount: 3,
  HeavyAtomCount: 13,
  Title: 'Aspirin',
};

/** The counts line of a one-compound format block, as a CommonMark parse reads it. */
const countsOf = (properties: Record<string, unknown>) =>
  readTrailerValue(
    (
      getCompoundDetails.format!({ compounds: [{ cid: 1, found: true, properties }] })[0] as {
        text: string;
      }
    ).text,
    'Counts',
  );

describe('getCompoundDetails renders a zero Charge on both surfaces (#115)', () => {
  beforeEach(() => {
    mockClient.getProperties.mockImplementation(async (cids: number[], props: string[]) =>
      cids.map((CID) => ({
        CID,
        ...Object.fromEntries(props.flatMap((p) => (p in ASPIRIN ? [[p, ASPIRIN[p]]] : []))),
      })),
    );
  });

  it('answers { cids: [2244], properties: ["Charge"] } with Charge: 0 on both surfaces', async () => {
    const result = await runToolContract(getCompoundDetails, {
      cids: [2244],
      properties: ['Charge'],
    });

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as Structured).compounds[0]!.properties).toEqual({
      Charge: 0,
    });
    expect(readTrailerValue(formatBlock(result), 'Counts')).toBe('Charge: 0');
  });

  it('closes the default-set counts line for CID 2244 with Charge: 0', async () => {
    const result = await runToolContract(getCompoundDetails, { cids: [2244] });

    expect((result.structuredContent as Structured).compounds[0]!.properties.Charge).toBe(0);
    expect(readTrailerValue(formatBlock(result), 'Counts')).toBe(
      'HBD: 1 | HBA: 4 | Rotatable: 3 | Heavy: 13 | Charge: 0',
    );
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['a positive charge', { HeavyAtomCount: 5, Charge: 1 }, 'Heavy: 5 | Charge: 1'],
    ['a negative charge', { Charge: -2 }, 'Charge: -2'],
    [
      'zero counts beside a zero charge',
      { HBondDonorCount: 0, HBondAcceptorCount: 0, RotatableBondCount: 0, Charge: 0 },
      'HBD: 0 | HBA: 0 | Rotatable: 0 | Charge: 0',
    ],
  ])('renders %s', (_label, properties, counts) => {
    expect(countsOf(properties)).toBe(counts);
  });

  it('renders no Charge for a record without one', () => {
    expect(countsOf({ HBondDonorCount: 1, HeavyAtomCount: 13 })).toBe('HBD: 1 | Heavy: 13');
    expect(countsOf({ MolecularWeight: 18.015 })).toBeUndefined();
  });

  it('keeps a zero descriptor beside a zero charge', () => {
    const text = (
      getCompoundDetails.format!({
        compounds: [{ cid: 1, found: true, properties: { TPSA: 0, Charge: 0 } }],
      })[0] as { text: string }
    ).text;
    expect(readTrailerValue(text, 'Descriptors')).toBe('TPSA: 0');
    expect(readTrailerValue(text, 'Counts')).toBe('Charge: 0');
  });
});

// ── Patent and literature counts; a CID is found by its formula (#118) ─────

const COUNTS = ['PatentCount', 'PatentFamilyCount', 'LiteratureCount'];

/** Rows PUG REST's property table returned for the counts (2026-12-09): each found CID carries
 * MolecularFormula beside them, non-live 130000000 included, whose counts are all 0. */
const COUNT_RECORDS = new Map<number, Record<string, unknown>>([
  [
    9554,
    {
      MolecularFormula: 'C8HF15O2',
      PatentCount: 30922,
      PatentFamilyCount: 11904,
      LiteratureCount: 5817,
    },
  ],
  [
    14671316,
    { MolecularFormula: 'C8HF15O2', PatentCount: 25, PatentFamilyCount: 4, LiteratureCount: 6 },
  ],
  [
    24848983,
    { MolecularFormula: 'C8HF15O2', PatentCount: 0, PatentFamilyCount: 0, LiteratureCount: 5 },
  ],
  [
    130000000,
    { MolecularFormula: 'C10H14N2O', PatentCount: 0, PatentFamilyCount: 0, LiteratureCount: 0 },
  ],
]);

/** What PUG REST sent for a CID it has no record for (2026-12-09): no formula, but a zero for
 * some or all of the counts, depending on the batch. */
const NO_RECORD_COUNT_ROWS: [string, Record<string, unknown>][] = [
  ['every count, beside found CIDs', { PatentCount: 0, PatentFamilyCount: 0, LiteratureCount: 0 }],
  ['LiteratureCount alone, in a batch of CIDs it has no record for', { LiteratureCount: 0 }],
  ['PatentCount alone, beside found CIDs', { PatentCount: 0 }],
];

/** Answers getProperties from {@link COUNT_RECORDS}, with `noRecord` for any other CID. */
function serveCountRows(noRecord = NO_RECORD_COUNT_ROWS[0]![1]) {
  mockClient.getProperties.mockImplementation(async (cids: number[], props: string[]) =>
    cids.map((CID) => {
      const record = COUNT_RECORDS.get(CID);
      if (!record) return { CID, ...noRecord };
      return {
        CID,
        ...Object.fromEntries(props.flatMap((p) => (p in record ? [[p, record[p]]] : []))),
      };
    }),
  );
}

/** The format block from the heading of `cid` to the next heading, or to the end. */
const sectionOf = (text: string, cid: number) => {
  const start = text.indexOf(`## CID ${cid} `);
  const end = text.indexOf('## CID ', start + 1);
  return text.slice(start, end === -1 ? undefined : end);
};

describe('getCompoundDetails returns patent and literature counts on request (#118)', () => {
  beforeEach(() => serveCountRows());

  it('answers { cids: [9554, 14671316, 24848983, 999999999] } with each count as a number, zeros included, on both surfaces', async () => {
    const result = await runToolContract(getCompoundDetails, {
      cids: [9554, 14671316, 24848983, 999999999],
      properties: COUNTS,
    } as never);

    expect(result.isError).toBeFalsy();
    expect(requestedProperties()).toEqual([withRideAlongs(COUNTS)]);
    expect((result.structuredContent as Structured).compounds).toEqual([
      {
        cid: 9554,
        found: true,
        live: true,
        properties: { PatentCount: 30922, PatentFamilyCount: 11904, LiteratureCount: 5817 },
      },
      {
        cid: 14671316,
        found: true,
        live: true,
        properties: { PatentCount: 25, PatentFamilyCount: 4, LiteratureCount: 6 },
      },
      {
        cid: 24848983,
        found: true,
        live: true,
        properties: { PatentCount: 0, PatentFamilyCount: 0, LiteratureCount: 5 },
      },
      { cid: 999999999, found: false, properties: {} },
    ]);

    const text = formatBlock(result);
    expect(sectionOf(text, 9554)).toContain(
      '**PatentCount:** 30922 | **PatentFamilyCount:** 11904 | **LiteratureCount:** 5817',
    );
    expect(sectionOf(text, 24848983)).toBe(
      '## CID 24848983 (found, live)\n**Properties:**\n**PatentCount:** 0 | **PatentFamilyCount:** 0 | **LiteratureCount:** 5\n\n',
    );
    expect(sectionOf(text, 999999999)).toBe('## CID 999999999 — not found in PubChem\n');
  });

  it.each(NO_RECORD_COUNT_ROWS)(
    'reports a CID whose row holds %s, and no formula, as not found with no properties',
    async (_label, row) => {
      serveCountRows(row);

      const result = await runToolContract(getCompoundDetails, {
        cids: [9554, 999999999],
        properties: COUNTS,
      } as never);

      expect((result.structuredContent as Structured).compounds[1]).toEqual({
        cid: 999999999,
        found: false,
        properties: {},
      });
      expect(sectionOf(formatBlock(result), 999999999)).toBe(
        '## CID 999999999 — not found in PubChem\n',
      );
      // A CID not found draws no status lookup.
      expect(mockClient.getLiveStatus).toHaveBeenCalledWith([9554], expect.any(AbortSignal));
    },
  );

  it('answers { cids: [999999999], properties: ["PatentCount"] } as not found', async () => {
    serveCountRows({ PatentCount: 0 });

    const result = await runToolContract(getCompoundDetails, {
      cids: [999999999],
      properties: ['PatentCount'],
    } as never);

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as Structured).compounds).toEqual([
      { cid: 999999999, found: false, properties: {} },
    ]);
    expect(formatBlock(result)).toContain('## CID 999999999 — not found in PubChem');
    expect(mockClient.getLiveStatus).not.toHaveBeenCalled();
  });

  it('keeps non-live CID 130000000, whose counts are all 0, found with each 0 on both surfaces', async () => {
    // Its status as PubChem gives it: non-live, with no other CID preferred in its place.
    mockClient.getLiveStatus.mockResolvedValueOnce(new Map([[130000000, false]]));

    const result = await runToolContract(getCompoundDetails, {
      cids: [130000000],
      properties: COUNTS,
    } as never);

    expect((result.structuredContent as Structured).compounds).toEqual([
      {
        cid: 130000000,
        found: true,
        live: false,
        properties: { PatentCount: 0, PatentFamilyCount: 0, LiteratureCount: 0 },
      },
    ]);
    expect(formatBlock(result)).toContain(
      '**PatentCount:** 0 | **PatentFamilyCount:** 0 | **LiteratureCount:** 0',
    );
  });

  it('leaves the counts out of the default core set', async () => {
    await runToolContract(getCompoundDetails, { cids: [9554] });

    expect(requestedProperties()).toEqual([withRideAlongs(CORE_SET)]);
  });
});

// ── Non-live CIDs carry live: false and their preferred CID (#105) ─────────

/** Statuses as PubChem returned them (sids and cids_type=preferred, 2026-12-03): CIDs 10 and
 * 130000000 are non-live, and PubChem prefers CID 135402006 in place of 10. */
const LIVE = new Map([
  [10, false],
  [2244, true],
  [130000000, false],
]);
const PREFERRED = new Map([[10, 135402006]]);
const NO_RECORD = 999999999;

/** A property row per CID — the CID alone for one PubChem has no record of — and each status
 * lookup answering for the CIDs it holds, as the real lookups do. */
function serveStatuses() {
  mockClient.getProperties.mockImplementation(async (cids: number[]) =>
    cids.map((CID) => (CID === NO_RECORD ? { CID } : { CID, MolecularFormula: 'C9H8O4' })),
  );
  mockClient.getLiveStatus.mockImplementation(
    async (cids: number[]) =>
      new Map(cids.flatMap((cid) => (LIVE.has(cid) ? [[cid, LIVE.get(cid)!] as const] : []))),
  );
  mockClient.getPreferredCids.mockImplementation(
    async (cids: number[]) =>
      new Map(
        cids.flatMap((cid) => (PREFERRED.has(cid) ? [[cid, PREFERRED.get(cid)!] as const] : [])),
      ),
  );
}

type StatusStructured = {
  compounds: Array<{ cid: number; found: boolean; live?: boolean; preferredCid?: number }>;
  notice?: string;
};

/** The notice as content[] carries it: the trailer block quote following the format block. */
const noticeText = (result: Result) =>
  readBlockquotes(
    result.content.map((block) => (block as { type: 'text'; text: string }).text).join('\n\n'),
  );

describe('getCompoundDetails reports non-live CIDs and their preferred CID (#105)', () => {
  beforeEach(serveStatuses);

  it('answers { cids: [10, 2244, 130000000, 999999999] } with each status on both surfaces', async () => {
    const result = await runToolContract(getCompoundDetails, {
      cids: [10, 2244, 130000000, NO_RECORD],
    });

    expect(result.isError).toBeFalsy();
    const [cid10, cid2244, cid130000000, missing] = (result.structuredContent as StatusStructured)
      .compounds;
    expect(cid10).toMatchObject({ cid: 10, found: true, live: false, preferredCid: 135402006 });
    expect(cid2244).toMatchObject({ cid: 2244, found: true, live: true });
    expect(cid2244).not.toHaveProperty('preferredCid');
    expect(cid130000000).toMatchObject({ cid: 130000000, found: true, live: false });
    expect(cid130000000).not.toHaveProperty('preferredCid');
    expect(missing).toEqual({ cid: NO_RECORD, found: false, properties: {} });

    const headings = readCommonMark(formatBlock(result))
      .split('\n\n')
      .filter((_, i, parts) => parts[i - 1] === '⟨heading_open⟩');
    expect(headings).toEqual([
      "CID 10 (found, non-live; PubChem's preferred record is CID 135402006)",
      'CID 2244 (found, live)',
      'CID 130000000 (found, non-live)',
      `CID ${NO_RECORD} — not found in PubChem`,
    ]);
    expect((result.structuredContent as StatusStructured).notice).toBeUndefined();
  });

  it('reads the status of the found CIDs in one request, and preferred CIDs only for the non-live', async () => {
    await runToolContract(getCompoundDetails, { cids: [10, 2244, 130000000, NO_RECORD] });

    expect(mockClient.getLiveStatus).toHaveBeenCalledTimes(1);
    expect(mockClient.getLiveStatus).toHaveBeenCalledWith(
      [10, 2244, 130000000],
      expect.any(AbortSignal),
    );
    expect(mockClient.getPreferredCids).toHaveBeenCalledTimes(1);
    expect(mockClient.getPreferredCids).toHaveBeenCalledWith(
      [10, 130000000],
      expect.any(AbortSignal),
    );
  });

  it('reads no preferred CID when every found CID is live', async () => {
    const result = await runToolContract(getCompoundDetails, { cids: [2244] });

    expect((result.structuredContent as StatusStructured).compounds[0]).toMatchObject({
      live: true,
    });
    expect(mockClient.getPreferredCids).not.toHaveBeenCalled();
  });

  it('reads no status at all for a batch with no found CID', async () => {
    const result = await runToolContract(getCompoundDetails, { cids: [NO_RECORD] });

    expect(result.isError).toBeFalsy();
    expect(mockClient.getLiveStatus).not.toHaveBeenCalled();
    expect(mockClient.getPreferredCids).not.toHaveBeenCalled();
  });

  it('leaves live off every record, with a notice and no error, when the status lookup fails', async () => {
    mockClient.getLiveStatus.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'PubChem returned HTTP 503.'),
    );

    const result = await runToolContract(getCompoundDetails, { cids: [10, 2244] });

    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as StatusStructured;
    for (const compound of sc.compounds) {
      expect(compound).toMatchObject({ found: true });
      expect(compound).not.toHaveProperty('live');
      expect(compound).not.toHaveProperty('preferredCid');
    }
    expect(sc.notice).toBe(
      'PubChem did not return whether CID 10, 2244 are live, so they carry no live field; retry the call to read it.',
    );
    expect(noticeText(result)).toEqual([sc.notice]);
    expect(formatBlock(result)).toContain('## CID 10 (found)');
    expect(mockClient.getPreferredCids).not.toHaveBeenCalled();
  });

  it('leaves preferredCid off a non-live record, with a notice, when the preferred lookup fails', async () => {
    mockClient.getPreferredCids.mockRejectedValue(
      new McpError(JsonRpcErrorCode.Timeout, 'PubChem did not respond in time.'),
    );

    const result = await runToolContract(getCompoundDetails, { cids: [10, 2244] });

    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as StatusStructured;
    expect(sc.compounds[0]).toMatchObject({ cid: 10, live: false });
    expect(sc.compounds[0]).not.toHaveProperty('preferredCid');
    expect(sc.compounds[1]).toMatchObject({ cid: 2244, live: true });
    expect(sc.notice).toBe(
      'PubChem did not return the preferred CID of non-live CID 10, so it carries no preferredCid; retry the call to read it.',
    );
    expect(formatBlock(result)).toContain('## CID 10 (found, non-live)');
  });

  it('ends the call when the caller cancels during the status lookup', async () => {
    mockClient.getLiveStatus.mockRejectedValue(
      new McpError(JsonRpcErrorCode.RequestCancelled, 'PubChem request cancelled by the caller.'),
    );

    const result = await runToolContract(getCompoundDetails, { cids: [2244] });

    expect(result.isError).toBe(true);
    expect((result.structuredContent as { error: { code: number } }).error.code).toBe(
      JsonRpcErrorCode.RequestCancelled,
    );
  });

  it('reads the status before the PUG View fan-out, so it never waits behind it', async () => {
    mockClient.getSynonyms.mockResolvedValue(new Map([[2244, ['Aspirin']]]));

    await runToolContract(getCompoundDetails, { cids: [10, 2244], includeSynonyms: true });

    expect(mockClient.getSynonyms).toHaveBeenCalledOnce();
    const preferredAt = mockClient.getPreferredCids.mock.invocationCallOrder[0]!;
    for (const synonymsAt of mockClient.getSynonyms.mock.invocationCallOrder) {
      expect(preferredAt).toBeLessThan(synonymsAt);
    }
  });

  it('composes a status notice with a page notice in one notice', async () => {
    mockClient.getLiveStatus.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'PubChem returned HTTP 503.'),
    );
    mockClient.getSynonyms.mockResolvedValue(new Map([[2244, ['a', 'b', 'c']]]));

    const result = await runToolContract(getCompoundDetails, {
      cids: [2244],
      includeSynonyms: true,
      maxSynonyms: 1,
    });

    const { notice } = result.structuredContent as StatusStructured;
    expect(notice).toContain('PubChem did not return whether CID 2244 is live');
    expect(notice).toContain('pass synonymOffset=1 to continue');
  });
});

// ── PubChem's parent compound for salts, mixtures, and ions (#128) ─────────

/** What PubChem's property table holds for these compounds (2026-12-14), trimmed. */
const PARENT_RECORDS = new Map<number, Record<string, unknown>>([
  [
    14219,
    {
      Title: 'Metformin Hydrochloride',
      MolecularFormula: 'C4H12ClN5',
      CovalentUnitCount: 2,
      Charge: 0,
    },
  ],
  [
    3434975,
    { Title: 'Acetylsalicylate', MolecularFormula: 'C9H7O4-', CovalentUnitCount: 1, Charge: -1 },
  ],
  [5234, { Title: 'Sodium Chloride', MolecularFormula: 'ClNa', CovalentUnitCount: 2, Charge: 0 }],
  [2244, { Title: 'Aspirin', MolecularFormula: 'C9H8O4', CovalentUnitCount: 1, Charge: 0 }],
]);

const PARENTS = { 14219: 'CID 4091 (Metformin)', 3434975: 'CID 2244 (Aspirin)' };

type ParentStructured = {
  compounds: Array<{
    cid: number;
    found: boolean;
    parentCid?: number;
    properties: Record<string, unknown>;
  }>;
  notice?: string;
  skippedCids?: number[];
  truncated: boolean;
};

const text = (result: Result) =>
  result.content.map((block) => (block as { type: 'text'; text: string }).text).join('\n\n');

// The handler over the real client and a stubbed fetch, so the requests, the 404 that means "no
// parent", and the cache are the client's own.
describe('getCompoundDetails reports PubChem’s parent compound (#128)', () => {
  const fetchMock = vi.fn<typeof fetch>();
  const PROPERTY_PATH = /^\/rest\/pug\/compound\/cid\/([\d,]+)\/property\/([\w,]+)\/JSON$/;

  /** The path of each request sent, in order. */
  const paths = () => fetchMock.mock.calls.map(([input]) => new URL(String(input)).pathname);
  const parentLookups = () => parentRequests(fetchMock.mock.calls);

  /** Answers property tables from `records`, every CID live, and parent lookups with `parent`;
   * description and synonym requests answer with PubChem's 404. Any other request rejects. */
  const serve = (
    parent: typeof fetch = async (input) => answerParent(input, PARENTS)!,
    records: ReadonlyMap<number, Record<string, unknown>> = PARENT_RECORDS,
  ) =>
    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const table = PROPERTY_PATH.exec(url.pathname);
      if (table) {
        const names = table[2]!.split(',');
        return Response.json({
          PropertyTable: {
            Properties: table[1]!.split(',').map((cid) => {
              const record = records.get(Number(cid)) ?? {};
              return {
                CID: Number(cid),
                ...Object.fromEntries(
                  names.flatMap((name) => (name in record ? [[name, record[name]]] : [])),
                ),
              };
            }),
          },
        });
      }
      if (parentLookupCid(input) !== undefined) return parent(input, init);
      if (url.search === '?heading=Record+Description') {
        return Response.json(NO_PARENT, { status: 404 });
      }
      const status = answerStatus(input, init);
      if (status) return status;
      throw new Error(`unmocked fetch: ${url}`);
    });

  const run = (input: Record<string, unknown>, context?: { signal: AbortSignal }) =>
    runToolContract(getCompoundDetails, input as never, context && { context });

  beforeEach(async () => {
    vi.useFakeTimers();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    const { PubChemClient } = await vi.importActual<
      typeof import('@/services/pubchem/pubchem-client.js')
    >('@/services/pubchem/pubchem-client.js');
    const client = new PubChemClient();
    mockClient.getProperties.mockImplementation(
      (...args: Parameters<typeof client.getProperties>) => client.getProperties(...args),
    );
    mockClient.getLiveStatus.mockImplementation(
      (...args: Parameters<typeof client.getLiveStatus>) => client.getLiveStatus(...args),
    );
    mockClient.getParentCid.mockImplementation((...args: Parameters<typeof client.getParentCid>) =>
      client.getParentCid(...args),
    );
    mockClient.getDescription.mockImplementation(
      (...args: Parameters<typeof client.getDescription>) => client.getDescription(...args),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('answers { cids: [14219, 3434975, 5234, 2244] } with parents 4091 and 2244 on the first two, on both surfaces', async () => {
    serve();

    const result = await settle(run({ cids: [14219, 3434975, 5234, 2244] }));

    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as ParentStructured;
    expect(sc.compounds.map((c) => [c.cid, c.parentCid])).toEqual([
      [14219, 4091],
      [3434975, 2244],
      [5234, undefined],
      [2244, undefined],
    ]);
    // Absent, not a key holding undefined.
    expect(sc.compounds[2]).not.toHaveProperty('parentCid');
    for (const { properties } of sc.compounds) {
      expect(properties).not.toHaveProperty('CovalentUnitCount');
      // Charge is in the default set, so it stays.
      expect(properties).toHaveProperty('Charge');
    }
    expect(sc.notice).toBeUndefined();
    expect(sc.truncated).toBe(false);

    const block = formatBlock(result);
    expect(sectionOf(block, 14219)).toContain(
      '\n**Parent compound of CID 14219:** CID 4091, a different PubChem record; this entry describes CID 14219\n',
    );
    expect(sectionOf(block, 3434975)).toContain('**Parent compound of CID 3434975:** CID 2244,');
    expect(sectionOf(block, 5234)).not.toContain('Parent compound');
    expect(sectionOf(block, 2244)).not.toContain('Parent compound');
    // The heading stays the CID and its status.
    expect(block).toContain('## CID 14219 (found, live)\n');

    expect(parentLookups()).toEqual([14219, 3434975, 5234]);
    // One properties request, one status read, three parent lookups.
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('asks for the two values beside the caller’s properties, naming each once, and returns only what was asked', async () => {
    serve();
    const read = async (properties: string[]) => {
      const result = await settle(run({ cids: [14219], properties }));
      const { compounds } = result.structuredContent as ParentStructured;
      expect(compounds[0]!.parentCid).toBe(4091);
      return { properties: compounds[0]!.properties, block: formatBlock(result) };
    };

    expect((await read(['Title'])).properties).toEqual({ Title: 'Metformin Hydrochloride' });
    expect((await read(['Charge'])).properties).toEqual({ Charge: 0 });
    expect((await read(['CovalentUnitCount'])).properties).toEqual({ CovalentUnitCount: 2 });
    // PubChem holds no XLogP for this salt, so nothing the caller asked for came back.
    const none = await read(['XLogP']);
    expect(none.properties).toEqual({});
    expect(none.block).toContain(
      'PubChem records none of the requested properties for this compound.',
    );
    expect(none.block).not.toMatch(/Charge|CovalentUnitCount/);

    expect(requestedProperties()).toEqual([
      ['Title', 'MolecularFormula', 'CovalentUnitCount', 'Charge'],
      ['Charge', 'MolecularFormula', 'CovalentUnitCount'],
      ['CovalentUnitCount', 'MolecularFormula', 'Charge'],
      ['XLogP', 'MolecularFormula', 'CovalentUnitCount', 'Charge'],
    ]);
  });

  /** Twelve two-component salts, CIDs 1001 to 1012. */
  const twelve = Array.from({ length: 12 }, (_, i) => 1001 + i);
  const twelveSalts = new Map(
    twelve.map((cid) => [cid, { MolecularFormula: 'C4H12ClN5', CovalentUnitCount: 2, Charge: 0 }]),
  );
  const PAST_CAP =
    'The parent compound was looked up for the first 10 of 12 compounds in this call with several covalent units or a net charge (limit: 10 per call). CID 1011, 1012 carry no parentCid because they were not looked up; request those CIDs in a follow-up call.';

  it('looks up ten of twelve salts and names the other two, without skippedCids', async () => {
    serve(async (input) => answerParent(input, { 1001: 'CID 4091' })!, twelveSalts);

    const result = await settle(run({ cids: twelve }));

    const sc = result.structuredContent as ParentStructured;
    expect(parentLookups()).toEqual(twelve.slice(0, 10));
    expect(sc.notice).toBe(PAST_CAP);
    expect(text(result)).toContain(PAST_CAP);
    expect(sc.truncated).toBe(true);
    expect(sc).not.toHaveProperty('skippedCids');
    expect(sc).not.toHaveProperty('enrichedCids');
    expect(sc.compounds[0]!.parentCid).toBe(4091);
  });

  it('reads parents before descriptions, and discloses each limit on its own', async () => {
    serve(undefined, twelveSalts);

    const result = await settle(run({ cids: twelve, includeDescription: true }));

    const sc = result.structuredContent as ParentStructured;
    expect(sc.skippedCids).toEqual([1011, 1012]);
    expect(sc.notice).toContain(PAST_CAP);
    expect(sc.notice).toContain('Descriptions and classification were fetched for the first 10');
    const searches = fetchMock.mock.calls.map(([input]) => new URL(String(input)).search);
    expect(searches.lastIndexOf('?heading=Parent+Compound')).toBeLessThan(
      searches.indexOf('?heading=Record+Description'),
    );
  });

  it.each<[string, typeof fetch]>([
    ['a 503', async () => new Response('busy', { status: 503 })],
    ['a lookup PubChem never answers', hangUntilAborted],
    [
      'a heading with no readable CID',
      async (input) => Response.json(parentRecord(parentLookupCid(input)!, 'Metformin')),
    ],
  ])('leaves parentCid absent and named in the notice after %s', async (_label, failing) => {
    serve(async (input, init) =>
      parentLookupCid(input) === 14219 ? failing(input, init) : answerParent(input, PARENTS)!,
    );

    const result = await settle(run({ cids: [14219, 3434975, 5234] }));

    expect(result.isError).toBeFalsy();
    const sc = result.structuredContent as ParentStructured;
    expect(sc.compounds[0]).toMatchObject({ cid: 14219, found: true, live: true });
    expect(sc.compounds[0]).not.toHaveProperty('parentCid');
    expect(sc.compounds[1]!.parentCid).toBe(2244);
    const notice =
      'PubChem did not return whether CID 14219 has a parent compound, so it carries no parentCid; retry the call to read it.';
    expect(sc.notice).toBe(notice);
    expect(noticeText(result)).toEqual([notice]);
    // Nothing was held back by a limit.
    expect(sc.truncated).toBe(false);
    expect(parentLookups()).toEqual([14219, 3434975, 5234]);
  });

  it('ends the call as cancelled when the caller cancels during a parent lookup', async () => {
    serve(hangUntilAborted);
    const controller = new AbortController();

    const call = track(run({ cids: [14219, 2244] }, { signal: controller.signal }));
    await vi.advanceTimersByTimeAsync(500);
    expect(parentLookups()).toEqual([14219]);
    controller.abort('caller went away');
    await vi.advanceTimersByTimeAsync(0);

    expect(call.value?.isError).toBe(true);
    expect((call.value!.structuredContent as { error: { code: number } }).error.code).toBe(
      JsonRpcErrorCode.RequestCancelled,
    );
  });

  it('sends a later page of the same CIDs no parent lookup', async () => {
    serve();

    await settle(run({ cids: [14219, 5234], includeDescription: true }));
    const result = await settle(
      run({ cids: [14219, 5234], includeDescription: true, descriptionOffset: 3 }),
    );

    expect((result.structuredContent as ParentStructured).compounds[0]!.parentCid).toBe(4091);
    expect(parentLookups()).toEqual([14219, 5234]);
  });

  it('looks up no parent for a CID PubChem has no record of', async () => {
    serve();

    const result = await settle(run({ cids: [NO_RECORD] }));

    expect((result.structuredContent as ParentStructured).compounds).toEqual([
      { cid: NO_RECORD, found: false, properties: {} },
    ]);
    expect(paths()).toHaveLength(1);
  });

  it('hands every parent lookup the call’s own signal', async () => {
    serve();
    const ctx = createMockContext();

    const input = getCompoundDetails.input.parse({ cids: [14219, 5234] });
    await settle(Promise.resolve(getCompoundDetails.handler(input, ctx)));

    // Identity, not toHaveBeenCalledWith: two AbortSignals compare deep-equal.
    expect(mockClient.getParentCid.mock.calls.map(([, signal]) => signal === ctx.signal)).toEqual([
      true,
      true,
    ]);
  });

  it('says in the output schema which compounds are not looked up', () => {
    const schema = getCompoundDetails.output['~standard'].jsonSchema.output({
      target: 'draft-2020-12',
    }) as {
      properties: { compounds: { items: { properties: Record<string, { description: string }> } } };
    };
    const { description } = schema.properties.compounds.items.properties.parentCid!;
    expect(description).toMatch(/one covalent unit and no net charge is not looked up/);
  });
});

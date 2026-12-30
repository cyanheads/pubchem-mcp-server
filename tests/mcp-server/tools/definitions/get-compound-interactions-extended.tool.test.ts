/**
 * @fileoverview Extended tests for get-compound-interactions — per-kind offset continuation,
 * terminal pages, out-of-range offsets, and notice composition (#38).
 * @module mcp-server/tools/definitions/get-compound-interactions-extended.test
 */

import { createMockContext, getEnrichment } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getCompoundInteractions } from '@/mcp-server/tools/definitions/get-compound-interactions.tool.js';
import type { InteractionEntry } from '@/services/pubchem/types.js';
import { readBlockquotes, readTrailerValue } from '../../../helpers/commonmark.js';
import { runToolContract } from '../../../helpers/run-tool-contract.js';

const mockClient = {
  getInteractions: vi.fn(),
};

vi.mock('@/services/pubchem/pubchem-client.js', () => ({
  getPubChemClient: () => mockClient,
}));

beforeEach(() => {
  vi.resetAllMocks();
});

const ddi = (n: number): InteractionEntry => ({
  kind: 'drug-drug',
  partner: `Partner ${n}`,
  source: 'DrugBank',
  text: `Statement ${n}.`,
});
const targetEntry = (n: number): InteractionEntry => ({
  kind: 'target',
  partner: `Target ${n}`,
  source: 'ChEMBL',
  text: `IC50 = ${n} uM`,
});

describe('getCompoundInteractions — offset input', () => {
  it('defaults to 0 and forwards the requested offset to the client', async () => {
    mockClient.getInteractions.mockResolvedValue({
      entries: [],
      pages: [{ kind: 'drug-food', returnedCount: 0, totalRecords: 0, recordsConsumed: 0 }],
      failedKinds: [],
    });
    const ctx = createMockContext();

    await getCompoundInteractions.handler(
      getCompoundInteractions.input.parse({ cid: 2244 }),
      createMockContext(),
    );
    expect(mockClient.getInteractions).toHaveBeenLastCalledWith(
      2244,
      ['drug-food'],
      10,
      0,
      expect.any(AbortSignal),
    );

    await getCompoundInteractions.handler(
      getCompoundInteractions.input.parse({ cid: 2244, offset: 40 }),
      ctx,
    );
    expect(mockClient.getInteractions).toHaveBeenLastCalledWith(
      2244,
      ['drug-food'],
      10,
      40,
      expect.any(AbortSignal),
    );
    expect(getEnrichment(ctx).offset).toBe(40);
  });

  it('rejects a negative or fractional offset', () => {
    expect(() => getCompoundInteractions.input.parse({ cid: 1, offset: -1 })).toThrow();
    expect(() => getCompoundInteractions.input.parse({ cid: 1, offset: 2.5 })).toThrow();
  });

  it('rejects an offset past PubChem’s 32-bit record cursor', () => {
    expect(() => getCompoundInteractions.input.parse({ cid: 1, offset: 2147483646 })).not.toThrow();
    expect(() => getCompoundInteractions.input.parse({ cid: 1, offset: 2147483647 })).toThrow();
  });
});

describe('getCompoundInteractions — a repeated kind (#125)', () => {
  it('asks for each kind once, in first-seen order, and echoes the kinds it asked for', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [targetEntry(1)],
      pages: [
        { kind: 'target', returnedCount: 1, totalRecords: 1, recordsConsumed: 1 },
        { kind: 'drug-food', returnedCount: 0, totalRecords: 0, recordsConsumed: 0 },
      ],
      failedKinds: [],
    });

    const result = await runToolContract(getCompoundInteractions, {
      cid: 176870,
      kinds: ['target', 'drug-food', 'target', 'drug-food'],
      maxEntries: 5,
    });

    expect(mockClient.getInteractions).toHaveBeenCalledExactlyOnceWith(
      176870,
      ['target', 'drug-food'],
      5,
      0,
      expect.any(AbortSignal),
    );
    expect(result.structuredContent).toMatchObject({ requestedKinds: 'target, drug-food' });
  });
});

describe('getCompoundInteractions — per-kind continuation', () => {
  it('derives nextOffset from the records the page read, never from maxEntries', async () => {
    // 10 records read for 4 entries — a maxEntries-derived stride would skip 6 records.
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [1, 2, 3, 4].map(targetEntry),
      pages: [{ kind: 'target', returnedCount: 4, totalRecords: 7253, recordsConsumed: 10 }],
      failedKinds: [],
    });
    const ctx = createMockContext();
    const result = await getCompoundInteractions.handler(
      getCompoundInteractions.input.parse({ cid: 2244, kinds: ['target'], maxEntries: 4 }),
      ctx,
    );

    expect(result.paging).toEqual([
      {
        kind: 'target',
        returnedCount: 4,
        totalRecords: 7253,
        nextOffset: 10,
        truncated: true,
      },
    ]);
    expect(getEnrichment(ctx).nextOffset).toBe(10);
  });

  it('omits nextOffset on the terminal page', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [ddi(1)],
      pages: [{ kind: 'drug-drug', returnedCount: 1, totalRecords: 41, recordsConsumed: 1 }],
      failedKinds: [],
    });
    const ctx = createMockContext();
    const result = await getCompoundInteractions.handler(
      getCompoundInteractions.input.parse({ cid: 2244, offset: 40 }),
      ctx,
    );
    const enrichment = getEnrichment(ctx);

    expect(result.paging[0]).toEqual({
      kind: 'drug-drug',
      returnedCount: 1,
      totalRecords: 41,
      truncated: false,
    });
    expect(result.paging[0]).not.toHaveProperty('nextOffset');
    expect(enrichment.nextOffset).toBeUndefined();
    expect(enrichment.notice).toBeUndefined();
  });

  it('emits a scalar nextOffset for one remaining kind but not for two at different positions', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [ddi(1), targetEntry(1)],
      pages: [
        { kind: 'drug-drug', returnedCount: 1, totalRecords: 1777, recordsConsumed: 1 },
        { kind: 'target', returnedCount: 1, totalRecords: 7253, recordsConsumed: 12 },
      ],
      failedKinds: [],
    });
    const ctx = createMockContext();
    const result = await getCompoundInteractions.handler(
      getCompoundInteractions.input.parse({ cid: 2244, kinds: ['drug-drug', 'target'] }),
      ctx,
    );
    const enrichment = getEnrichment(ctx);

    expect(result.paging.map((p) => p.nextOffset)).toEqual([1, 12]);
    // A depth-0 signal still says records remain, even where no single nextOffset can.
    expect(enrichment.truncated).toBe(true);
    // Two kinds advance to different positions — no single value can stand for both.
    expect(enrichment.nextOffset).toBeUndefined();
    expect(enrichment.notice).toContain('drug-drug: pass offset=1 of 1777 total');
    expect(enrichment.notice).toContain('target: pass offset=12 of 7253 total');
  });

  it('walks every page of a kind without repeating or skipping an entry', async () => {
    // The handler's own entry type, not the service's: Zod-derived optionals carry
    // `| undefined`, which `exactOptionalPropertyTypes` will not assign to `partner?: string`.
    const collected: Awaited<ReturnType<typeof getCompoundInteractions.handler>>['entries'] = [];
    const records = [1, 2, 3, 4, 5].map(ddi);
    let offset = 0;

    for (let page = 0; page < 3; page++) {
      const slice = records.slice(offset, offset + 2);
      mockClient.getInteractions.mockResolvedValueOnce({
        entries: slice,
        pages: [
          {
            kind: 'drug-drug',
            returnedCount: slice.length,
            totalRecords: records.length,
            recordsConsumed: slice.length,
          },
        ],
        failedKinds: [],
      });
      const result = await getCompoundInteractions.handler(
        getCompoundInteractions.input.parse({ cid: 2244, offset, maxEntries: 2 }),
        createMockContext(),
      );
      collected.push(...result.entries);
      const next = result.paging[0]?.nextOffset;
      if (next === undefined) break;
      offset = next;
    }

    expect(collected).toEqual(records);
  });
});

describe('getCompoundInteractions — empty-page notices', () => {
  it('names the valid bound when the offset runs past every requested kind', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [],
      pages: [{ kind: 'drug-drug', returnedCount: 0, totalRecords: 1777, recordsConsumed: 0 }],
      failedKinds: [],
    });
    const ctx = createMockContext();
    await getCompoundInteractions.handler(
      getCompoundInteractions.input.parse({ cid: 2244, offset: 5000 }),
      ctx,
    );

    expect(getEnrichment(ctx).notice).toBe(
      'offset 5000 is past every requested kind — the largest has 1777 record(s). Pass an offset below 1777.',
    );
  });

  it('separates "records exist but none named an interaction" from "no data at all"', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [],
      pages: [{ kind: 'target', returnedCount: 0, totalRecords: 7253, recordsConsumed: 20 }],
      failedKinds: [],
    });
    const ctx = createMockContext();
    await getCompoundInteractions.handler(
      getCompoundInteractions.input.parse({ cid: 2244, kinds: ['target'] }),
      ctx,
    );
    const notice = getEnrichment(ctx).notice as string;

    expect(notice).toContain('none read on this page carried a reportable interaction');
    expect(notice).toContain('pass offset=20');
  });
});

describe('getCompoundInteractions — empty target page (#78)', () => {
  it('says the assays name no target, without the approved-drug coverage line', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [],
      pages: [{ kind: 'target', returnedCount: 0, totalRecords: 0, recordsConsumed: 0 }],
      failedKinds: [],
    });
    const ctx = createMockContext();
    await getCompoundInteractions.handler(
      getCompoundInteractions.input.parse({ cid: 962, kinds: ['target'] }),
      ctx,
    );

    // #96: assaysummary answers a CID with no record as it answers one without assay data, so
    // the empty page also points at verifying the CID.
    expect(getEnrichment(ctx).notice).toBe(
      'No target interaction data found for CID 962. None of its assays names a molecular target, or PubChem holds no assay data for it. PubChem may also have no record for this CID — verify the CID with pubchem_search_compounds.',
    );
  });

  it('names the valid bound when the offset runs past the last target', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [],
      pages: [{ kind: 'target', returnedCount: 0, totalRecords: 738, recordsConsumed: 0 }],
      failedKinds: [],
    });
    const ctx = createMockContext();
    const result = await getCompoundInteractions.handler(
      getCompoundInteractions.input.parse({ cid: 176870, kinds: ['target'], offset: 900 }),
      ctx,
    );

    expect(result.paging).toEqual([
      { kind: 'target', returnedCount: 0, totalRecords: 738, truncated: false },
    ]);
    expect(getEnrichment(ctx).notice).toBe(
      'offset 900 is past every requested kind — the largest has 738 record(s). Pass an offset below 738.',
    );
  });
});

describe('getCompoundInteractions — a CID PubChem has no record for (#96)', () => {
  const MISSING =
    'PubChem has no record for CID 999999999 — verify the CID with pubchem_search_compounds.';
  const MAYBE_MISSING =
    'PubChem may also have no record for this CID — verify the CID with pubchem_search_compounds.';
  /** The drug-food page the client returns when PUG View answers 404 `No record found`. */
  const missingFood = {
    kind: 'drug-food',
    returnedCount: 0,
    totalRecords: 0,
    recordsConsumed: 0,
    recordMissing: true,
  };
  const emptyTarget = { kind: 'target', returnedCount: 0, totalRecords: 0, recordsConsumed: 0 };

  it('says PubChem has no record in place of every kind’s no-data reading, on both surfaces', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [],
      pages: [missingFood, emptyTarget],
      failedKinds: [],
    });

    const result = await runToolContract(getCompoundInteractions, {
      cid: 999999999,
      kinds: ['drug-food', 'target'],
    });
    const structured = result.structuredContent as {
      notice?: string;
      paging: Array<Record<string, unknown>>;
    };
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');

    expect(result.isError).toBeFalsy();
    expect(structured.notice).toBe(MISSING);
    // Still a page per kind: zero records is true of a CID with no record.
    expect(structured.paging).toEqual([
      { kind: 'drug-food', returnedCount: 0, totalRecords: 0, truncated: false },
      { kind: 'target', returnedCount: 0, totalRecords: 0, truncated: false },
    ]);
    expect(readBlockquotes(text)).toContain(MISSING);
    expect(text).not.toContain('no deposited interaction records');
    expect(text).not.toContain('None of its assays names a molecular target');
  });

  it('drops the kinds: ["target"] lever from a drug-food-only call', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [],
      pages: [missingFood],
      failedKinds: [],
    });
    const ctx = createMockContext();
    await getCompoundInteractions.handler(
      getCompoundInteractions.input.parse({ cid: 999999999, kinds: ['drug-food'] }),
      ctx,
    );

    expect(getEnrichment(ctx).notice).toBe(MISSING);
  });

  it('claims no missing record while another kind returned entries for the CID', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [
        {
          kind: 'target',
          partner: 'PTGS2 (Gene ID 5743)',
          source: 'PubChem BioAssay',
          text: 'Active in 3 of 4 assays.',
        },
      ],
      pages: [
        missingFood,
        { kind: 'target', returnedCount: 1, totalRecords: 1, recordsConsumed: 1 },
      ],
      failedKinds: [],
    });
    const ctx = createMockContext();
    const result = await getCompoundInteractions.handler(
      getCompoundInteractions.input.parse({ cid: 999999999, kinds: ['drug-food', 'target'] }),
      ctx,
    );

    expect(result.entries).toHaveLength(1);
    // The page reads as it did before the missing-record notice: complete, nothing to add.
    expect(getEnrichment(ctx).notice).toBeUndefined();
  });

  it('keeps the SDQ refusal and failedKinds beside the missing record', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [],
      pages: [missingFood],
      failedKinds: [
        { kind: 'drug-drug', reason: 'sdq_unavailable', message: 'refused', retryable: false },
      ],
    });
    const ctx = createMockContext();
    await getCompoundInteractions.handler(
      getCompoundInteractions.input.parse({ cid: 999999999, kinds: ['drug-food', 'drug-drug'] }),
      ctx,
    );
    const enrichment = getEnrichment(ctx);

    expect(enrichment.failedKinds).toBe('drug-drug');
    expect(enrichment.notice).toBe(
      `Could not retrieve drug-drug interaction for CID 999999999: PubChem's SDQ service, the source of drug-drug interactions, did not answer with data. It can refuse automated requests, and repeating the call does not change that. ${MISSING}`,
    );
  });

  it('points at verifying the CID when the drug-food request that could tell failed', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [],
      pages: [emptyTarget],
      failedKinds: [{ kind: 'drug-food', message: 'PubChem returned HTTP 503.', retryable: true }],
    });
    const ctx = createMockContext();
    await getCompoundInteractions.handler(
      getCompoundInteractions.input.parse({ cid: 999999999, kinds: ['drug-food', 'target'] }),
      ctx,
    );

    expect(getEnrichment(ctx).notice).toBe(
      `Could not retrieve drug-food interaction for CID 999999999. Retry to re-attempt it. No target interaction data found for CID 999999999. None of its assays names a molecular target, or PubChem holds no assay data for it. ${MAYBE_MISSING}`,
    );
  });
});

describe('getCompoundInteractions — failure isolation', () => {
  it('leaves the surviving kind’s continuation intact and omits the failed kind from paging', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [ddi(1)],
      pages: [{ kind: 'drug-drug', returnedCount: 1, totalRecords: 1777, recordsConsumed: 1 }],
      failedKinds: [
        { kind: 'target', message: 'PubChem returned HTTP 503 after 2 attempts.', retryable: true },
      ],
    });
    const ctx = createMockContext();
    const result = await getCompoundInteractions.handler(
      getCompoundInteractions.input.parse({ cid: 2244, kinds: ['drug-drug', 'target'] }),
      ctx,
    );
    const enrichment = getEnrichment(ctx);

    expect(result.paging.map((p) => p.kind)).toEqual(['drug-drug']);
    expect(result.paging[0]!.nextOffset).toBe(1);
    // The failure notice and the continuation guidance compose — notice is last-wins.
    expect(enrichment.failedKinds).toBe('target');
    expect(enrichment.notice).toContain('Could not retrieve target interaction');
    expect(enrichment.notice).toContain('pass offset=1');
  });

  it('does not report "no interaction data" when every kind failed', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [],
      pages: [],
      failedKinds: [{ kind: 'drug-drug', message: 'timeout', retryable: true }],
    });
    const ctx = createMockContext();
    await getCompoundInteractions.handler(getCompoundInteractions.input.parse({ cid: 2244 }), ctx);
    const notice = getEnrichment(ctx).notice as string;

    expect(notice).toContain('Could not retrieve drug-drug interaction');
    expect(notice).not.toContain('No drug-drug interaction data found');
  });
});

describe('getCompoundInteractions — SDQ refusals (#62)', () => {
  const refused = (kind: 'drug-drug') => ({
    kind,
    reason: 'sdq_unavailable',
    message: `PubChem's SDQ service answered HTTP 404 instead of SDQ data.`,
    retryable: false,
  });

  it('names a drug-drug SDQ refusal without advising a retry, and no longer names target as an SDQ kind (#78)', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [],
      pages: [
        { kind: 'target', returnedCount: 0, totalRecords: 0, recordsConsumed: 0 },
        { kind: 'drug-food', returnedCount: 0, totalRecords: 0, recordsConsumed: 0 },
      ],
      failedKinds: [refused('drug-drug')],
    });
    const ctx = createMockContext();
    await getCompoundInteractions.handler(
      getCompoundInteractions.input.parse({
        cid: 2244,
        kinds: ['drug-drug', 'target', 'drug-food'],
      }),
      ctx,
    );
    const enrichment = getEnrichment(ctx);
    const notice = enrichment.notice as string;

    expect(enrichment.failedKinds).toBe('drug-drug');
    expect(notice).toContain(
      "Could not retrieve drug-drug interaction for CID 2244: PubChem's SDQ service, the source of drug-drug interactions, did not answer with data. It can refuse automated requests, and repeating the call does not change that.",
    );
    expect(notice).not.toMatch(/retry/i);
    expect(notice).not.toContain('pubchem_get_bioactivity');
  });

  it('carries the refusal on structuredContent and in content[] text', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [],
      pages: [],
      failedKinds: [refused('drug-drug')],
    });

    const result = await runToolContract(getCompoundInteractions, {
      cid: 2244,
      kinds: ['drug-drug'],
    });
    const structured = result.structuredContent as Record<string, unknown>;
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');

    const refusal =
      "Could not retrieve drug-drug interaction for CID 2244: PubChem's SDQ service, the source of drug-drug interactions, did not answer with data. It can refuse automated requests, and repeating the call does not change that.";

    expect(result.isError).toBeFalsy();
    expect(structured.failedKinds).toBe('drug-drug');
    expect(structured.paging).toEqual([]);
    expect(structured.notice).toBe(refusal);
    expect(readTrailerValue(text, 'failedKinds')).toBe('drug-drug');
    expect(readBlockquotes(text)).toContain(refusal);
  });

  it('leaves out the bioactivity pointer when target was not refused', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [],
      pages: [],
      failedKinds: [refused('drug-drug')],
    });
    const ctx = createMockContext();
    await getCompoundInteractions.handler(getCompoundInteractions.input.parse({ cid: 2244 }), ctx);
    const notice = getEnrichment(ctx).notice as string;

    expect(notice).toContain('drug-drug');
    expect(notice).not.toMatch(/retry/i);
    expect(notice).not.toContain('pubchem_get_bioactivity');
  });

  it('keeps the retry wording for a transient failure beside a refusal', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [],
      pages: [],
      failedKinds: [
        refused('drug-drug'),
        {
          kind: 'drug-food',
          message: 'PubChem returned HTTP 503 after 2 attempts.',
          retryable: true,
        },
      ],
    });
    const ctx = createMockContext();
    await getCompoundInteractions.handler(
      getCompoundInteractions.input.parse({ cid: 2244, kinds: ['drug-drug', 'drug-food'] }),
      ctx,
    );
    const notice = getEnrichment(ctx).notice as string;

    expect(notice).toContain('Could not retrieve drug-food interaction');
    expect(notice).toMatch(/Retry to re-attempt it\./);
    expect(notice).toContain('Could not retrieve drug-drug interaction');
    expect(notice.match(/retry/gi)).toHaveLength(1);
  });
});

describe('getCompoundInteractions — retry advice follows the failure (#82)', () => {
  const NO_RETRY = (kinds: string) =>
    `Could not retrieve ${kinds} for CID 2244: PubChem rejected the request or answered in a shape this server does not expect, and repeating the call fails the same way.`;

  it('gives a kind that failed beyond a retry no retry advice', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [],
      pages: [],
      failedKinds: [{ kind: 'target', message: 'PubChem returned HTTP 400.', retryable: false }],
    });
    const ctx = createMockContext();
    await getCompoundInteractions.handler(
      getCompoundInteractions.input.parse({ cid: 2244, kinds: ['target'] }),
      ctx,
    );
    const notice = getEnrichment(ctx).notice as string;

    expect(notice).toBe(NO_RETRY('target interaction'));
    expect(notice).not.toMatch(/retry/i);
  });

  it('keeps "Retry to re-attempt" for a retryable kind', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [],
      pages: [],
      failedKinds: [{ kind: 'drug-food', message: 'PubChem returned HTTP 503.', retryable: true }],
    });
    const ctx = createMockContext();
    await getCompoundInteractions.handler(getCompoundInteractions.input.parse({ cid: 2244 }), ctx);

    expect(getEnrichment(ctx).notice).toBe(
      'Could not retrieve drug-food interaction for CID 2244. Retry to re-attempt it.',
    );
  });

  it('names each kind of a mixed call under its own advice, refusals included, on both surfaces', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [],
      pages: [],
      failedKinds: [
        {
          kind: 'drug-drug',
          reason: 'sdq_unavailable',
          message: 'refused',
          retryable: false,
        },
        { kind: 'target', message: 'PubChem returned HTTP 403.', retryable: false },
        { kind: 'drug-food', message: 'PubChem returned HTTP 503.', retryable: true },
      ],
    });

    const result = await runToolContract(getCompoundInteractions, {
      cid: 2244,
      kinds: ['drug-drug', 'target', 'drug-food'],
    });
    const structured = result.structuredContent as { failedKinds?: string; notice?: string };
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');

    const notice = [
      'Could not retrieve drug-food interaction for CID 2244. Retry to re-attempt it.',
      NO_RETRY('target interaction'),
      "Could not retrieve drug-drug interaction for CID 2244: PubChem's SDQ service, the source of drug-drug interactions, did not answer with data. It can refuse automated requests, and repeating the call does not change that.",
    ].join(' ');
    expect(result.isError).toBeFalsy();
    expect(structured.failedKinds).toBe('drug-drug, target, drug-food');
    expect(structured.notice).toBe(notice);
    expect(readTrailerValue(text, 'failedKinds')).toBe('drug-drug, target, drug-food');
    expect(readBlockquotes(text)).toContain(notice);
  });

  it('pluralizes two kinds that both failed beyond a retry', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [],
      pages: [],
      failedKinds: [
        { kind: 'target', message: 'x', retryable: false },
        { kind: 'drug-food', message: 'y', retryable: false },
      ],
    });
    const ctx = createMockContext();
    await getCompoundInteractions.handler(
      getCompoundInteractions.input.parse({ cid: 2244, kinds: ['target', 'drug-food'] }),
      ctx,
    );

    expect(getEnrichment(ctx).notice).toBe(NO_RETRY('target, drug-food interactions'));
  });

  it('describes the retry split on the failedKinds enrichment field', () => {
    const description = getCompoundInteractions.enrichment?.failedKinds?.description ?? '';

    // The split the client's `retryable` records: an unreadable body and a 5xx other than 501
    // clear; 400, 403, 501, and a body in an unexpected shape do not.
    const [clears, doesNot] = description.split(' while ');
    expect(clears).toContain('unreadable response');
    expect(clears).toContain('5xx other than 501');
    expect(doesNot).toContain('HTTP 400, 403, or 501');
    expect(doesNot).toContain('a response in a shape the server does not expect');
    expect(description).not.toMatch(/cannot read/);
  });
});

describe('getCompoundInteractions — target entries on both surfaces (#78)', () => {
  const egfr: InteractionEntry = {
    kind: 'target',
    partner: 'EGFR - epidermal growth factor receptor [Homo sapiens (human)] (GeneID:1956)',
    source: 'PubChem BioAssay',
    text: 'Active in 253 of 351 assays (Inactive 1, Inconclusive 4, Unspecified 93); most potent active: IC50 0.000029 uM (AID 1956454)',
  };
  const fixJ: InteractionEntry = {
    kind: 'target',
    partner: 'accession:WP_006493245 (group of 18 Gene IDs)',
    source: 'PubChem BioAssay',
    text: 'Active in 0 of 1 assay (Inactive 1)',
  };

  it('carries partner, source, statement, and the target paging on structuredContent and content[]', async () => {
    mockClient.getInteractions.mockResolvedValueOnce({
      entries: [egfr, fixJ],
      pages: [{ kind: 'target', returnedCount: 2, totalRecords: 738, recordsConsumed: 2 }],
      failedKinds: [],
    });

    const result = await runToolContract(getCompoundInteractions, {
      cid: 176870,
      kinds: ['target'],
      maxEntries: 2,
    });
    const structured = result.structuredContent as {
      entries: InteractionEntry[];
      paging: Array<Record<string, unknown>>;
      nextOffset?: number;
    };
    const text = result.content
      .map((block) => (block.type === 'text' ? block.text : ''))
      .join('\n');

    expect(result.isError).toBeFalsy();
    expect(structured.entries).toEqual([egfr, fixJ]);
    expect(structured.paging).toEqual([
      { kind: 'target', returnedCount: 2, totalRecords: 738, nextOffset: 2, truncated: true },
    ]);
    expect(structured.nextOffset).toBe(2);
    expect(text).toContain('**target** — 2 entries from 738 target(s) — truncated');
    expect(text).toContain('Next offset: 2');
    expect(text).toContain(
      '- (target) `EGFR - epidermal growth factor receptor [Homo sapiens (human)] (GeneID:1956)` _(source: PubChem BioAssay)_',
    );
    expect(text).toContain(
      '  > Active in 253 of 351 assays (Inactive 1, Inconclusive 4, Unspecified 93); most potent active: IC50 0.000029 uM (AID 1956454)',
    );
    expect(text).toContain('- (target) `accession:WP_006493245 (group of 18 Gene IDs)`');
    expect(text).toContain('  > Active in 0 of 1 assay (Inactive 1)');
  });
});

describe('getCompoundInteractions format — paging block', () => {
  it('renders each kind’s entry count, record total, truncation, and next offset', () => {
    const blocks = getCompoundInteractions.format!({
      cid: 2244,
      entries: [ddi(1)],
      paging: [
        {
          kind: 'drug-drug',
          returnedCount: 1,
          totalRecords: 1777,
          nextOffset: 1,
          truncated: true,
        },
        { kind: 'drug-food', returnedCount: 0, totalRecords: 0, truncated: false },
      ],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;

    expect(text).toContain('**drug-drug** — 1 entry from 1777 source record(s) — truncated');
    expect(text).toContain('Next offset: 1');
    expect(text).toContain('**drug-food** — 0 entries from 0 source record(s)');
  });

  it('renders the paging block even when the page carried no entries', () => {
    const blocks = getCompoundInteractions.format!({
      cid: 2244,
      entries: [],
      paging: [
        {
          kind: 'drug-drug',
          returnedCount: 0,
          totalRecords: 7253,
          nextOffset: 20,
          truncated: true,
        },
      ],
    });
    const text = (blocks[0]! as { type: 'text'; text: string }).text;

    expect(text).toContain('7253 source record(s)');
    expect(text).toContain('No interaction entries returned.');
  });
});

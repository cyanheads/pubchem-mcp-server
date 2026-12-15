/**
 * @fileoverview Tests for the assay resource.
 * @module mcp-server/resources/definitions/assay.resource.test
 */

import {
  JsonRpcErrorCode,
  requestCancelled,
  serviceUnavailable,
} from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { assayResource } from '@/mcp-server/resources/definitions/assay.resource.js';
import type { AssayRecordStatus } from '@/services/pubchem/types.js';

const mockClient = {
  getAssaySummariesByAid: vi.fn(),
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

const ctx = () => createMockContext({ errors: assayResource.errors });

/** The error reading `pubchem://assay/{aid}` fails with. */
async function readError(aid: number): Promise<unknown> {
  try {
    await assayResource.handler({ aid }, ctx());
  } catch (error) {
    return error;
  }
  throw new Error(`pubchem://assay/${aid} was read without an error`);
}

describe('assayResource', () => {
  it('returns the assay summary', async () => {
    mockClient.getAssaySummariesByAid.mockResolvedValueOnce(
      new Map([[1000, { AID: 1000, Name: 'Test assay' }]]),
    );
    const result = await assayResource.handler({ aid: 1000 }, ctx());

    expect(result).toEqual({ aid: 1000, summary: { AID: 1000, Name: 'Test assay' } });
    expect(mockClient.getAssaySummariesByAid.mock.calls).toEqual([
      [[1000], expect.any(AbortSignal)],
    ]);
  });

  it('returns every target in the order PubChem served them, past the summary tool’s page of 25', async () => {
    const Target = Array.from({ length: 60 }, (_, i) => ({ Accession: `P${60 - i}`, Name: 'n' }));
    mockClient.getAssaySummariesByAid.mockResolvedValueOnce(
      new Map([[1982, { AID: 1982, Name: 'Kinase panel', Target: structuredClone(Target) }]]),
    );

    const result = await assayResource.handler({ aid: 1982 }, ctx());

    expect(result).toEqual({
      aid: 1982,
      summary: { AID: 1982, Name: 'Kinase panel', Target },
    });
  });

  it('throws aid_not_found when the assay does not exist', async () => {
    mockClient.getAssaySummariesByAid.mockResolvedValueOnce(new Map());
    await expect(assayResource.handler({ aid: 999999999 }, ctx())).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: expect.stringMatching(/No PubChem assay/),
      data: { reason: 'aid_not_found', aid: 999999999 },
    });
  });

  it('keeps the never-issued message, with no status, when PubChem has no record of the AID', async () => {
    mockClient.getAssaySummariesByAid.mockResolvedValueOnce(new Map());

    const error = await readError(2);

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: 'No PubChem assay found for AID 2.',
    });
    expect((error as { data: Record<string, unknown> }).data).toEqual({
      reason: 'aid_not_found',
      aid: 2,
    });
  });

  it('names a revoked assay’s record status and name, carried in data.status and data.name (#106)', async () => {
    const title = 'Literature data for small-molecule inhibitors of Avian Sarcoma Virus Src.';
    mockClient.getAssaySummariesByAid.mockResolvedValueOnce(new Map());
    mockClient.getAssayStatus.mockResolvedValueOnce({ status: 'Revoked', name: title });

    const error = await readError(369);

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: `PubChem has no live assay with AID 369 (record status "Revoked", record name "${title}").`,
    });
    expect((error as { data: Record<string, unknown> }).data).toEqual({
      reason: 'aid_not_found',
      aid: 369,
      status: 'Revoked',
      name: title,
      recovery: {
        hint: 'If the record name points to a biological target, search pubchem_search_assays for that target by gene symbol or protein name and read one of the AIDs it returns.',
      },
    });
  });

  it('says PubChem keeps no name for a revoked record without one, never "the same target" (#106)', async () => {
    mockClient.getAssaySummariesByAid.mockResolvedValueOnce(new Map());
    mockClient.getAssayStatus.mockResolvedValueOnce({ status: 'Revoked' });

    const error = await readError(369);

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message:
        'PubChem has no live assay with AID 369 (record status "Revoked"). PubChem keeps no name for the record.',
    });
    expect((error as { data: Record<string, unknown> }).data).toEqual({
      reason: 'aid_not_found',
      aid: 369,
      status: 'Revoked',
      recovery: {
        hint: 'The record names no target to search for; find assays for a biological target with pubchem_search_assays and read one of the AIDs it returns.',
      },
    });
  });

  it('sends the summary and the status read the read’s own signal, not a fresh one', async () => {
    mockClient.getAssaySummariesByAid.mockResolvedValueOnce(new Map());
    mockClient.getAssayStatus.mockResolvedValueOnce({ status: 'Revoked' });
    const context = ctx();

    await expect(assayResource.handler({ aid: 369 }, context)).rejects.toMatchObject({
      data: { reason: 'aid_not_found' },
    });

    // Identity, not toHaveBeenCalledWith: two AbortSignals compare deep-equal. The call's 50 s
    // budget is keyed on this object, and the caller's cancellation aborts it.
    expect(mockClient.getAssayStatus.mock.calls).toHaveLength(1);
    expect(mockClient.getAssaySummariesByAid.mock.calls[0]?.[1]).toBe(context.signal);
    expect(mockClient.getAssayStatus.mock.calls[0]?.[1]).toBe(context.signal);
  });

  it('says the record status could not be read when the status read fails (#106)', async () => {
    mockClient.getAssaySummariesByAid.mockResolvedValueOnce(new Map());
    mockClient.getAssayStatus.mockRejectedValueOnce(
      serviceUnavailable('PubChem returned HTTP 503.'),
    );

    const error = await readError(5);

    expect(error).toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message:
        'PubChem has no live assay with AID 5. Its record status could not be read, so the AID may be revoked rather than never issued.',
    });
    expect((error as { data: Record<string, unknown> }).data).toEqual({
      reason: 'aid_not_found',
      aid: 5,
    });
  });

  it('ends the read when the caller cancels during the status read (#106)', async () => {
    mockClient.getAssaySummariesByAid.mockResolvedValueOnce(new Map());
    mockClient.getAssayStatus.mockRejectedValueOnce(
      requestCancelled('PubChem request cancelled by the caller.'),
    );

    await expect(assayResource.handler({ aid: 369 }, ctx())).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
    });
  });

  it('reads no status for an assay PubChem serves a summary for', async () => {
    mockClient.getAssaySummariesByAid.mockResolvedValueOnce(
      new Map([[1000, { AID: 1000, Name: 'Test assay' }]]),
    );

    await assayResource.handler({ aid: 1000 }, ctx());

    expect(mockClient.getAssayStatus).not.toHaveBeenCalled();
  });

  it('declares aid_not_found for an AID with no live assay', () => {
    expect(assayResource.errors?.[0]).toMatchObject({
      reason: 'aid_not_found',
      when: 'PubChem has no live assay for the requested AID',
    });
  });
});

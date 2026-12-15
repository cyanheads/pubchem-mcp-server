/**
 * @fileoverview Tests for the compound resource.
 * @module mcp-server/resources/definitions/compound.resource.test
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { compoundResource } from '@/mcp-server/resources/definitions/compound.resource.js';

const mockClient = {
  getProperties: vi.fn(),
  getLiveStatus: vi.fn(),
  getPreferredCids: vi.fn(),
  getParentCid: vi.fn(),
};

vi.mock('@/services/pubchem/pubchem-client.js', () => ({
  getPubChemClient: () => mockClient,
}));

beforeEach(() => {
  vi.resetAllMocks();
  // PubChem's answer for a live compound (#105): live, not replaced.
  mockClient.getLiveStatus.mockImplementation(
    async (cids: number[]) => new Map(cids.map((cid) => [cid, true])),
  );
  mockClient.getPreferredCids.mockResolvedValue(new Map());
  // PubChem's answer for a compound it records no parent for (#128).
  mockClient.getParentCid.mockResolvedValue(null);
});

const ctx = () => createMockContext({ errors: compoundResource.errors });

describe('compoundResource', () => {
  it('returns properties for an existing compound', async () => {
    mockClient.getProperties.mockResolvedValueOnce([{ CID: 2244, MolecularFormula: 'C9H8O4' }]);
    const result = await compoundResource.handler({ cid: 2244 }, ctx());

    expect(result).toEqual({ cid: 2244, live: true, properties: { MolecularFormula: 'C9H8O4' } });
  });

  it('asks for Title with the default property set and returns it (#101)', async () => {
    mockClient.getProperties.mockResolvedValueOnce([
      { CID: 2662, MolecularFormula: 'C17H14F3N3O2S', Title: 'Celecoxib' },
    ]);
    const result = await compoundResource.handler({ cid: 2662 }, ctx());

    const [cids, props] = mockClient.getProperties.mock.calls[0]!;
    expect(cids).toEqual([2662]);
    expect(props).toContain('Title');
    // Every real compound has a formula, so its row holds more than the CID even without a Title.
    expect(props).toContain('MolecularFormula');
    expect(result).toEqual({
      cid: 2662,
      live: true,
      properties: { MolecularFormula: 'C17H14F3N3O2S', Title: 'Celecoxib' },
    });
  });

  it('returns a compound PubChem has no Title for without one (CID 130000000, #101)', async () => {
    const properties = {
      MolecularFormula: 'C10H14N2O',
      IUPACName: '2-(1-aminoprop-2-enyl)-4-methoxyaniline',
    };
    mockClient.getProperties.mockResolvedValueOnce([{ CID: 130000000, ...properties }]);
    // Non-live, with no preferred CID (sids and cids_type=preferred, 2026-12-03).
    mockClient.getLiveStatus.mockResolvedValueOnce(new Map([[130000000, false]]));
    const result = await compoundResource.handler({ cid: 130000000 }, ctx());

    expect(result).toEqual({ cid: 130000000, live: false, properties });
  });

  it('throws cid_not_found for a CID-only row (nonexistent compound)', async () => {
    mockClient.getProperties.mockResolvedValueOnce([{ CID: 999999 }]);
    await expect(compoundResource.handler({ cid: 999999 }, ctx())).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      message: expect.stringMatching(/No PubChem compound/),
      data: { reason: 'cid_not_found', cid: 999999 },
    });
  });

  it('throws cid_not_found for a row padded with zero counts but no formula', async () => {
    mockClient.getProperties.mockResolvedValueOnce([{ CID: 999999999, PatentCount: 0 }]);
    await expect(compoundResource.handler({ cid: 999999999 }, ctx())).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'cid_not_found', cid: 999999999 },
    });
  });

  it('throws cid_not_found for an empty result', async () => {
    mockClient.getProperties.mockResolvedValueOnce([]);
    await expect(compoundResource.handler({ cid: 1 }, ctx())).rejects.toMatchObject({
      code: JsonRpcErrorCode.NotFound,
      data: { reason: 'cid_not_found' },
    });
  });
});

describe('compoundResource reports a non-live CID and its preferred CID (#105)', () => {
  beforeEach(() => {
    mockClient.getProperties.mockImplementation(async (cids: number[]) =>
      cids.map((CID) => ({ CID, MolecularFormula: 'C20H23N7O7' })),
    );
  });

  it('returns pubchem://compound/10 with live: false and preferredCid: 135402006', async () => {
    mockClient.getLiveStatus.mockResolvedValueOnce(new Map([[10, false]]));
    mockClient.getPreferredCids.mockResolvedValueOnce(new Map([[10, 135402006]]));

    const result = await compoundResource.handler({ cid: 10 }, ctx());

    expect(result).toEqual({
      cid: 10,
      live: false,
      preferredCid: 135402006,
      properties: { MolecularFormula: 'C20H23N7O7' },
    });
    expect(mockClient.getLiveStatus).toHaveBeenCalledWith([10], expect.any(AbortSignal));
    expect(mockClient.getPreferredCids).toHaveBeenCalledWith([10], expect.any(AbortSignal));
  });

  it('sends the properties request and both status lookups the read’s own signal, not a fresh one', async () => {
    mockClient.getLiveStatus.mockResolvedValueOnce(new Map([[10, false]]));
    mockClient.getPreferredCids.mockResolvedValueOnce(new Map([[10, 135402006]]));
    const context = ctx();

    await compoundResource.handler({ cid: 10 }, context);

    // Identity, not toHaveBeenCalledWith: two AbortSignals compare deep-equal. The call's 50 s
    // budget is keyed on this object, and the caller's cancellation aborts it.
    expect(mockClient.getProperties.mock.calls[0]?.[2]).toBe(context.signal);
    expect(mockClient.getLiveStatus.mock.calls[0]?.[1]).toBe(context.signal);
    expect(mockClient.getPreferredCids.mock.calls[0]?.[1]).toBe(context.signal);
  });

  it('leaves live out and says so when the status answer omits the CID it was sent', async () => {
    // The lookup succeeded, but PubChem's answer listed no entry for CID 10.
    mockClient.getLiveStatus.mockResolvedValueOnce(new Map());

    const result = await compoundResource.handler({ cid: 10 }, ctx());

    const notice =
      'PubChem did not return whether CID 10 is live, so it carries no live field; retry the call to read it.';
    // Strict: a live key holding undefined fails it, so the serialized read carries no live.
    expect(result).toStrictEqual({
      cid: 10,
      properties: { MolecularFormula: 'C20H23N7O7' },
      notice,
    });
    expect(mockClient.getPreferredCids).not.toHaveBeenCalled();
  });

  it('reads no preferred CID for a live compound', async () => {
    await compoundResource.handler({ cid: 2244 }, ctx());

    expect(mockClient.getLiveStatus).toHaveBeenCalledTimes(1);
    expect(mockClient.getPreferredCids).not.toHaveBeenCalled();
  });

  it('reads no status for a CID PubChem has no record of', async () => {
    mockClient.getProperties.mockResolvedValueOnce([{ CID: 999999999 }]);

    await expect(compoundResource.handler({ cid: 999999999 }, ctx())).rejects.toMatchObject({
      data: { reason: 'cid_not_found' },
    });
    expect(mockClient.getLiveStatus).not.toHaveBeenCalled();
  });

  it('returns the record without live, saying so in notice, when the status lookup fails', async () => {
    mockClient.getLiveStatus.mockRejectedValueOnce(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'PubChem returned HTTP 503.'),
    );

    const result = await compoundResource.handler({ cid: 10 }, ctx());

    expect(result).toEqual({
      cid: 10,
      properties: { MolecularFormula: 'C20H23N7O7' },
      notice:
        'PubChem did not return whether CID 10 is live, so it carries no live field; retry the call to read it.',
    });
  });

  it('returns a non-live record without preferredCid, saying so in notice, when the preferred lookup fails', async () => {
    mockClient.getLiveStatus.mockResolvedValueOnce(new Map([[10, false]]));
    mockClient.getPreferredCids.mockRejectedValueOnce(
      new McpError(JsonRpcErrorCode.Timeout, 'PubChem did not respond in time.'),
    );

    const result = await compoundResource.handler({ cid: 10 }, ctx());

    expect(result).toEqual({
      cid: 10,
      live: false,
      properties: { MolecularFormula: 'C20H23N7O7' },
      notice:
        'PubChem did not return the preferred CID of non-live CID 10, so it carries no preferredCid; retry the call to read it.',
    });
  });

  it('ends the read when the caller cancels during the status lookup', async () => {
    mockClient.getLiveStatus.mockRejectedValueOnce(
      new McpError(JsonRpcErrorCode.RequestCancelled, 'PubChem request cancelled by the caller.'),
    );

    await expect(compoundResource.handler({ cid: 10 }, ctx())).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
    });
  });
});

describe('compoundResource reports PubChem’s parent compound (#128)', () => {
  /** Metformin hydrochloride as PubChem's property table returns it (2026-12-14), trimmed. */
  const SALT = { CID: 14219, MolecularFormula: 'C4H12ClN5', Charge: 0, CovalentUnitCount: 2 };
  const properties = { MolecularFormula: 'C4H12ClN5', Charge: 0 };

  it('returns pubchem://compound/14219 with parentCid 4091, and no CovalentUnitCount', async () => {
    mockClient.getProperties.mockResolvedValueOnce([SALT]);
    mockClient.getParentCid.mockResolvedValueOnce(4091);
    const context = ctx();

    const result = await compoundResource.handler({ cid: 14219 }, context);

    expect(result).toStrictEqual({ cid: 14219, live: true, parentCid: 4091, properties });
    expect(mockClient.getProperties.mock.calls[0]?.[1]).toContain('CovalentUnitCount');
    expect(mockClient.getParentCid.mock.calls.map(([cid]) => cid)).toEqual([14219]);
    // Identity, not toHaveBeenCalledWith: two AbortSignals compare deep-equal.
    expect(mockClient.getParentCid.mock.calls[0]?.[1]).toBe(context.signal);
  });

  it('leaves parentCid out, with no notice, for a salt PubChem records no parent for', async () => {
    mockClient.getProperties.mockResolvedValueOnce([SALT]);

    const result = await compoundResource.handler({ cid: 14219 }, ctx());

    expect(result).toStrictEqual({ cid: 14219, live: true, properties });
  });

  it('looks up no parent for a compound of one covalent unit and no net charge', async () => {
    mockClient.getProperties.mockResolvedValueOnce([
      { CID: 2244, MolecularFormula: 'C9H8O4', Charge: 0, CovalentUnitCount: 1 },
    ]);

    await compoundResource.handler({ cid: 2244 }, ctx());

    expect(mockClient.getParentCid).not.toHaveBeenCalled();
  });

  it('returns the record and says so in notice when the parent lookup fails, beside a status notice', async () => {
    mockClient.getProperties.mockResolvedValue([SALT]);
    mockClient.getParentCid.mockRejectedValue(
      new McpError(JsonRpcErrorCode.ServiceUnavailable, 'PubChem returned HTTP 503.'),
    );
    const parentNotice =
      'PubChem did not return whether CID 14219 has a parent compound, so it carries no parentCid; retry the call to read it.';

    await expect(compoundResource.handler({ cid: 14219 }, ctx())).resolves.toStrictEqual({
      cid: 14219,
      live: true,
      properties,
      notice: parentNotice,
    });

    mockClient.getLiveStatus.mockResolvedValueOnce(new Map());
    const { notice } = (await compoundResource.handler({ cid: 14219 }, ctx())) as {
      notice: string;
    };
    expect(notice).toBe(
      `PubChem did not return whether CID 14219 is live, so it carries no live field; retry the call to read it. ${parentNotice}`,
    );
  });

  it('ends the read when the caller cancels during the parent lookup', async () => {
    mockClient.getProperties.mockResolvedValueOnce([SALT]);
    mockClient.getParentCid.mockRejectedValueOnce(
      new McpError(JsonRpcErrorCode.RequestCancelled, 'PubChem request cancelled by the caller.'),
    );

    await expect(compoundResource.handler({ cid: 14219 }, ctx())).rejects.toMatchObject({
      code: JsonRpcErrorCode.RequestCancelled,
    });
  });
});

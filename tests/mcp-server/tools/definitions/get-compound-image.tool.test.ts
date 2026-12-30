/**
 * @fileoverview Compound image wire contract, from the PUG REST response through MCP formatting.
 * @module mcp-server/tools/definitions/get-compound-image.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCompoundImage } from '@/mcp-server/tools/definitions/get-compound-image.tool.js';
import { initPubChemClient } from '@/services/pubchem/pubchem-client.js';
import { runToolContract } from '../../../helpers/run-tool-contract.js';

const fetchImage = vi.fn<typeof fetch>();

beforeEach(() => {
  initPubChemClient();
  vi.stubGlobal('fetch', fetchImage.mockReset().mockRejectedValue(new Error('Unexpected fetch')));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('getCompoundImage', () => {
  it.each([{ cid: 0 }, { cid: -1 }, { cid: 2.5 }, { cid: 2244, size: 'medium' }])(
    'rejects %j before calling PubChem',
    async (args) => {
      const result = await runToolContract<Parameters<typeof runToolContract>[0]>(
        getCompoundImage,
        args,
      );
      expect(result.structuredContent).toMatchObject({
        error: { code: JsonRpcErrorCode.InvalidParams, data: { reason: 'invalid_arguments' } },
      });
      expect(fetchImage).not.toHaveBeenCalled();
    },
  );

  it.each([
    [{ cid: 2244 }, 'large', 300],
    [{ cid: 2519, size: 'large' }, 'large', 300],
    [{ cid: 702, size: 'small' }, 'small', 100],
  ] as const)('returns one PNG with its caption for %j', async (args, size, dimension) => {
    const header = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    fetchImage.mockResolvedValueOnce(
      new Response(header, { headers: { 'Content-Type': 'image/png' } }),
    );
    const result = await runToolContract(getCompoundImage, args);
    expect(fetchImage).toHaveBeenCalledTimes(1);
    expect(String(fetchImage.mock.calls[0]?.[0])).toBe(
      `https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/cid/${args.cid}/PNG?image_size=${size}`,
    );
    expect(fetchImage.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(result.content).toEqual([
      { type: 'image', data: 'iVBORw0KGgo=', mimeType: 'image/png' },
      {
        type: 'text',
        text: `2D structure for CID ${args.cid} (${dimension}x${dimension}, image/png)`,
      },
    ]);
    expect(result.structuredContent).toEqual({
      cid: args.cid,
      mimeType: 'image/png',
      width: dimension,
      height: dimension,
    });
  });

  it('advertises only image metadata in the output schema', () => {
    expect(Object.keys(getCompoundImage.output.shape).sort()).toEqual([
      'cid',
      'height',
      'mimeType',
      'width',
    ]);
  });

  it('returns cid_not_found and a recovery hint without an image for a missing CID', async () => {
    fetchImage.mockResolvedValueOnce(
      Response.json(
        { Fault: { Code: 'PUGREST.NotFound', Message: 'No CID found' } },
        { status: 404 },
      ),
    );
    const result = await runToolContract(getCompoundImage, { cid: 999999999 });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: JsonRpcErrorCode.NotFound,
        data: {
          reason: 'cid_not_found',
          recovery: { hint: expect.stringContaining('pubchem_search_compounds') },
        },
      },
    });
    expect(result.content).toEqual([
      { type: 'text', text: expect.stringContaining('pubchem_search_compounds') },
    ]);
  });
});

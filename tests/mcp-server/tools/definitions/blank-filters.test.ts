/**
 * @fileoverview A malformed filter must not widen the search to all assays.
 * @module tests/mcp-server/tools/definitions/blank-filters
 */
import { expect, it } from 'vitest';
import { getBioactivity } from '@/mcp-server/tools/definitions/get-bioactivity.tool.js';
import { searchAssays } from '@/mcp-server/tools/definitions/search-assays.tool.js';
import { runToolContract } from '../../../helpers/run-tool-contract.js';

it.each([
  [getBioactivity, { cid: 2244, aid: '' }],
  [getBioactivity, { cid: 2244, assayType: '' }],
  [getBioactivity, { cid: 2244, targetGeneId: '' }],
  [getBioactivity, { cid: 2244, geneId: '', outcomeFilter: 'active' }],
  [getBioactivity, { cid: 2244, outcomeFilter: '' }],
  [searchAssays, { targetType: 'genesymbol', targetQuery: 'EGFR', assayType: '' }],
] as const)('rejects blank filters (case %#)', async (tool, args) => {
  // Exercise raw wire values that the individual tools' input types exclude.
  const result = await runToolContract<Parameters<typeof runToolContract>[0]>(tool, args);
  expect(result.isError).toBe(true);
  expect(result.structuredContent).toMatchObject({
    error: { code: -32602, data: { reason: 'invalid_arguments' } },
  });
  expect(result.content).toEqual([
    { type: 'text', text: expect.stringContaining('invalid_arguments') },
  ]);
});

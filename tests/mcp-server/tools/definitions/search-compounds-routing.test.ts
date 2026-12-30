/**
 * @fileoverview Compound search configuration, cap, and per-call telemetry.
 * @module tests/mcp-server/tools/definitions/search-compounds-routing.test
 */
import { createMockContext } from '@cyanheads/mcp-ts-core/testing';
import { afterEach, expect, it, vi } from 'vitest';
import { inferIdentifierType } from '@/mcp-server/tools/definitions/resolve-identifiers.js';
import { readBlockquotes } from '../../../helpers/commonmark.js';
import { runToolContract } from '../../../helpers/run-tool-contract.js';

const { add, searchByName, searchByInchiKey } = vi.hoisted(() => ({
  add: vi.fn(),
  searchByName: vi.fn(async () => []),
  searchByInchiKey: vi.fn(async () => []),
}));

vi.mock('@cyanheads/mcp-ts-core/utils', async (importOriginal) => {
  const utils = await importOriginal<typeof import('@cyanheads/mcp-ts-core/utils')>();
  return {
    ...utils,
    createCounter: (...args: Parameters<typeof utils.createCounter>) =>
      args[0] === 'pubchem.search.inferred' ? { add } : utils.createCounter(...args),
  };
});
vi.mock('@/services/pubchem/pubchem-client.js', () => ({
  getPubChemClient: () => ({ searchByName, searchByInchiKey }),
}));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
  vi.resetModules();
});

it.each([
  ['RYYVLZVUVIJVGH-UHFFFAOYSA-N', 'inchikey'],
  [' ryyvlzvuvijvgh-uhfffaoysa-n\n', 'inchikey'],
  ['RYYVLZVUVIJVGH-UHFFFAOYSA-1', 'name'],
  ['RYYVLZVUVIJVGH-UHFFFAOYSA-Nx', 'name'],
  ['RYYVLZVUVIJVG-HUHFFFAOYSA-N', 'name'],
  ['InChI=1S/H2O/h1H2', 'inchi'],
  [' InChI=1/H2O/h1H2', 'inchi'],
  ['inchi=1S/H2O/h1H2', 'name'],
  ['50-78-2', 'name'],
  ['CCO', 'name'],
])('recognizes the identifier shape of %s', (value, expected) => {
  expect(inferIdentifierType(value)).toBe(expected);
});

it('requires searchType in the schema and on calls when inference is off', async () => {
  vi.stubEnv('PUBCHEM_INFER_SEARCH_TYPE', 'false');
  const { searchCompounds } = await import(
    '@/mcp-server/tools/definitions/search-compounds.tool.js'
  );
  const schema = searchCompounds.input['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
  expect(schema).toMatchObject({
    type: 'object',
    required: ['searchType'],
    properties: {
      threshold: { default: 90 },
      allowOtherElements: { default: false },
      activeOnly: { default: true },
      identifierType: { enum: ['name', 'smiles', 'inchi', 'inchikey', 'cas'] },
    },
  });
  expect(searchCompounds.input.shape.searchType.description).not.toContain('Omit only');
  const omitted = await runToolContract(searchCompounds, { query: 'caffeine' });
  expect(omitted.structuredContent).toMatchObject({
    error: { data: { reason: 'invalid_arguments' } },
  });
  expect(omitted.content[0]).toMatchObject({ text: expect.stringContaining('searchType') });
  expect(searchByName).not.toHaveBeenCalled();
  const explicit = await runToolContract(searchCompounds, {
    searchType: 'identifier',
    identifierType: 'cas',
    query: '50-78-2',
  });
  expect(explicit.isError).toBeFalsy();
  expect(searchByName).toHaveBeenCalledWith('50-78-2', expect.any(AbortSignal));
  expect(add).not.toHaveBeenCalled();
});

it('rejects an invalid inference setting at definition time', async () => {
  vi.stubEnv('PUBCHEM_INFER_SEARCH_TYPE', 'sometimes');
  await expect(import('@/mcp-server/tools/definitions/search-compounds.tool.js')).rejects.toThrow(
    /PUBCHEM_INFER_SEARCH_TYPE/,
  );
});

it('counts one inferred call at the cap and logs only bounded mode labels', async () => {
  vi.stubEnv('PUBCHEM_INFER_SEARCH_TYPE', 'true');
  const { searchCompounds } = await import(
    '@/mcp-server/tools/definitions/search-compounds.tool.js'
  );
  const ctx = createMockContext({ errors: searchCompounds.errors });
  const info = vi.spyOn(ctx.log, 'info');
  const identifiers = [
    ...Array.from({ length: 24 }, () => 'sensitive'),
    'ryyvlzvuvijvgh-uhfffaoysa-n',
    'tail',
  ];
  const result = await searchCompounds.handler(searchCompounds.input.parse({ identifiers }), ctx);
  expect(result.unprocessed).toEqual(['tail']);
  expect(searchByName).toHaveBeenCalledTimes(24);
  expect(searchByInchiKey).toHaveBeenCalledWith('RYYVLZVUVIJVGH-UHFFFAOYSA-N', ctx.signal);
  expect(info.mock.calls.filter(([msg]) => msg === 'Inferred compound search type')).toEqual([
    ['Inferred compound search type', { searchType: 'identifier', identifierType: 'inferred' }],
  ]);
  expect(JSON.stringify(info.mock.calls)).not.toContain('sensitive');
  await runToolContract(searchCompounds, { query: 'ignored', threshold: 90 });
  await runToolContract(searchCompounds, {
    searchType: 'identifier',
    query: 'explicit',
    identifierType: 'name',
  });
  expect(add.mock.calls).toEqual([[1]]);
  const call = await runToolContract(searchCompounds, { identifiers, identifierType: 'cas' });
  expect(add.mock.calls).toEqual([[1], [1]]);
  expect(call.structuredContent).toMatchObject({
    cappedInputs: [{ input: 'identifiers', requested: 26, served: 25, unprocessed: 1 }],
    unprocessed: ['tail'],
  });
  const text = call.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('\n');
  expect(text).toContain('**Unprocessed (1, past the per-call cap):** `tail`');
  expect(readBlockquotes(text).at(-1)).toContain('identifierType="cas"');
});

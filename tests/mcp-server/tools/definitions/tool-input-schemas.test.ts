/**
 * @fileoverview Portability checks on every registered tool's advertised input schema, plus
 * the lower bound of each positive-integer input (#51). Copilot Studio fails to parse a
 * numeric `exclusiveMinimum`, so positive integers are bounded with `minimum: 1` instead.
 * @module tests/mcp-server/tools/definitions/tool-input-schemas.test
 */

import { describe, expect, it } from 'vitest';
import { allResourceDefinitions } from '@/mcp-server/resources/definitions/index.js';
import { allToolDefinitions } from '@/mcp-server/tools/definitions/index.js';
import { COMPOUND_PROPERTIES } from '@/services/pubchem/types.js';

/** The input schema as `tools/list` advertises it: the framework hands the SDK the definition's
 * `input['~standard'].jsonSchema`, and the SDK renders it with `.input()` at draft-2020-12. */
function advertisedInputSchema(tool: (typeof allToolDefinitions)[number]): unknown {
  return tool.input['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
}

/** JSON-pointer-style paths of every `key` occurrence anywhere in `node`. */
function pathsOfKey(node: unknown, key: string, path = ''): string[] {
  if (Array.isArray(node)) return node.flatMap((item, i) => pathsOfKey(item, key, `${path}/${i}`));
  if (node === null || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([k, v]) => [
    ...(k === key ? [`${path}/${k}`] : []),
    ...pathsOfKey(v, key, `${path}/${k}`),
  ]);
}

/** Reads the value at a `/`-separated path inside a JSON Schema. */
function at(node: unknown, path: string): unknown {
  return path
    .split('/')
    .filter(Boolean)
    .reduce<unknown>((acc, part) => (acc as Record<string, unknown> | undefined)?.[part], node);
}

const toolByName = new Map(allToolDefinitions.map((t) => [t.name, t]));

/** Every positive-integer tool input: the tool, the field path to vary, a minimal valid call,
 * and where that field's bound sits in the advertised schema. */
const positiveIntegerInputs = [
  ['pubchem_get_compound_details', 'cids.0', { cids: [2244] }, '/properties/cids/items'],
  ['pubchem_get_compound_safety', 'cids.0', { cids: [2244] }, '/properties/cids/items'],
  ['pubchem_get_compound_image', 'cid', { cid: 2244 }, '/properties/cid'],
  ['pubchem_get_compound_xrefs', 'cid', { cid: 2244, xrefTypes: ['RN'] }, '/properties/cid'],
  ['pubchem_get_compound_interactions', 'cid', { cid: 2244 }, '/properties/cid'],
  ['pubchem_get_bioactivity', 'cid', { cid: 2244 }, '/properties/cid'],
  ['pubchem_get_bioactivity', 'targetGeneId', { cid: 2244 }, '/properties/targetGeneId'],
  ['pubchem_get_bioactivity', 'aid.0', { cid: 2244, aid: [1000] }, '/properties/aid/items'],
  ['pubchem_get_compound_3d_structure', 'cid', { cid: 2244 }, '/properties/cid'],
  ['pubchem_get_compound_3d_structure', 'maxAtoms', { cid: 2244 }, '/properties/maxAtoms'],
  ['pubchem_get_compound_3d_structure', 'maxBonds', { cid: 2244 }, '/properties/maxBonds'],
  ['pubchem_search_compounds', 'aid', { searchType: 'assay', aid: 1000 }, '/properties/aid'],
] as const;

/** Returns a copy of `base` with the dotted `field` path set to `value`. */
function withField(base: Record<string, unknown>, field: string, value: number) {
  const input = structuredClone(base) as Record<string, unknown>;
  const [head, index] = field.split('.');
  if (index === undefined) input[head as string] = value;
  else (input[head as string] as number[])[Number(index)] = value;
  return input;
}

describe('advertised tool input schemas (#51)', () => {
  it('covers every registered tool', () => {
    expect(allToolDefinitions.length).toBeGreaterThan(0);
    for (const tool of allToolDefinitions) {
      expect(advertisedInputSchema(tool)).toMatchObject({ type: 'object' });
    }
  });

  it.each(allToolDefinitions.map((t) => [t.name, t] as const))(
    '%s carries no exclusiveMinimum anywhere in its input schema',
    (_name, tool) => {
      expect(pathsOfKey(advertisedInputSchema(tool), 'exclusiveMinimum')).toEqual([]);
    },
  );
});

describe('positive-integer tool inputs (#51)', () => {
  it.each(positiveIntegerInputs)(
    '%s %s advertises an integer with minimum 1',
    (name, _field, _base, schemaPath) => {
      const tool = toolByName.get(name);
      expect(tool).toBeDefined();
      const bound = at(advertisedInputSchema(tool!), schemaPath);
      expect(bound).toMatchObject({ type: 'integer', minimum: 1 });
    },
  );

  it.each(positiveIntegerInputs)(
    '%s %s accepts 1 and rejects 0 and negatives',
    (name, field, base) => {
      const tool = toolByName.get(name)!;
      expect(tool.input.safeParse(withField(base, field, 1)).success).toBe(true);
      for (const value of [0, -1, -2244]) {
        expect(tool.input.safeParse(withField(base, field, value)).success).toBe(false);
      }
      expect(tool.input.safeParse(withField(base, field, 1.5)).success).toBe(false);
    },
  );
});

/** PubChem's CID is a signed 32-bit integer: PUG REST wraps 2147483648-4294967295 into
 * negative IDs and answers HTTP 400 from 4294967296 up. */
const MAX_CID = 2147483647;

const cidInputs = positiveIntegerInputs.filter(([, field]) => field.startsWith('cid'));

describe('CID tool inputs carry the 32-bit upper bound (#59)', () => {
  it('covers the seven tool CID fields', () => {
    expect(cidInputs).toHaveLength(7);
  });

  it.each(cidInputs)(
    '%s %s advertises maximum 2147483647 and no exclusiveMaximum',
    (name, _field, _base, schemaPath) => {
      const schema = advertisedInputSchema(toolByName.get(name)!);
      expect(at(schema, schemaPath)).toMatchObject({ type: 'integer', maximum: MAX_CID });
      expect(pathsOfKey(schema, 'exclusiveMaximum')).toEqual([]);
    },
  );

  it.each(cidInputs)('%s %s accepts 2147483647 and rejects 2147483648', (name, field, base) => {
    const tool = toolByName.get(name)!;
    expect(tool.input.safeParse(withField(base, field, MAX_CID)).success).toBe(true);
    for (const value of [MAX_CID + 1, 4294967296, 99999999999]) {
      expect(tool.input.safeParse(withField(base, field, value)).success).toBe(false);
    }
  });
});

/** AIDs and NCBI Gene IDs share the CID's signed 32-bit range; an AID past it reaches PubChem as
 * a wrapped negative ID or a raw HTTP 400. */
const int32IdInputs = positiveIntegerInputs.filter(
  ([, field]) => field === 'aid' || field === 'aid.0' || field === 'targetGeneId',
);

describe('AID and Gene ID tool inputs carry the 32-bit upper bound', () => {
  it('covers search_compounds aid and get_bioactivity targetGeneId and aid items', () => {
    expect(int32IdInputs.map(([name, field]) => `${name}.${field}`)).toEqual([
      'pubchem_get_bioactivity.targetGeneId',
      'pubchem_get_bioactivity.aid.0',
      'pubchem_search_compounds.aid',
    ]);
  });

  it.each(int32IdInputs)(
    '%s %s advertises maximum 2147483647 and names it in the description',
    (name, _field, _base, schemaPath) => {
      const node = at(advertisedInputSchema(toolByName.get(name)!), schemaPath) as Record<
        string,
        unknown
      >;
      expect(node).toMatchObject({ type: 'integer', maximum: MAX_CID });
      expect(String(node.description)).toContain('2147483647');
    },
  );

  it.each(int32IdInputs)('%s %s accepts 2147483647 and rejects 3000000000', (name, field, base) => {
    const tool = toolByName.get(name)!;
    expect(tool.input.safeParse(withField(base, field, MAX_CID)).success).toBe(true);
    for (const value of [MAX_CID + 1, 3000000000, 99999999999]) {
      expect(tool.input.safeParse(withField(base, field, value)).success).toBe(false);
    }
  });

  it('pubchem://assay/{aid} accepts "2147483647" and rejects "3000000000"', () => {
    const assay = allResourceDefinitions.find((r) => r.uriTemplate === 'pubchem://assay/{aid}');
    expect(assay?.params?.safeParse({ aid: String(MAX_CID) }).success).toBe(true);
    for (const value of [String(MAX_CID + 1), '3000000000']) {
      expect(assay?.params?.safeParse({ aid: value }).success).toBe(false);
    }
  });
});

describe('search_compounds offset leaves its ceiling to the handler (#76)', () => {
  const offsetNode = () =>
    at(advertisedInputSchema(toolByName.get('pubchem_search_compounds')!), '/properties/offset') as
      | Record<string, unknown>
      | undefined;

  it('advertises an integer from 0 with no maximum below the safe-integer range', () => {
    const node = offsetNode();
    expect(node).toMatchObject({ type: 'integer', minimum: 0 });
    expect(node?.maximum ?? Number.MAX_SAFE_INTEGER).toBe(Number.MAX_SAFE_INTEGER);
    expect(node).not.toHaveProperty('exclusiveMaximum');
  });

  it('scopes the 10000 ceiling to the four bounded modes in its description', () => {
    expect(String(offsetNode()?.description)).toMatch(
      /Formula, substructure, superstructure, and similarity searches[^.]*those four accept an offset up to 10000\./,
    );
  });

  it.each([10001, 305434, 2 ** 31])('accepts offset %i at the schema', (offset) => {
    const tool = toolByName.get('pubchem_search_compounds')!;
    expect(tool.input.safeParse({ searchType: 'assay', aid: 2551, offset }).success).toBe(true);
  });
});

describe('compound identifier schema (#90, #134)', () => {
  const schema = advertisedInputSchema(toolByName.get('pubchem_search_compounds')!);
  it('advertises cas and explains where a match comes from', () => {
    expect(at(schema, '/properties/identifierType')).toMatchObject({
      enum: ['name', 'smiles', 'inchi', 'inchikey', 'cas'],
      description: expect.stringMatching(
        /"name" and "cas".*CAS Registry Numbers.*depositor.*registry check/,
      ),
    });
    expect(at(schema, '/properties/searchType/description')).toContain('Omit only');
  });
  it('preserves the advertised defaults for explicit modes', () => {
    expect(at(schema, '/properties/allowOtherElements/default')).toBe(false);
    expect(at(schema, '/properties/activeOnly/default')).toBe(true);
    expect(at(schema, '/properties/threshold/default')).toBe(90);
  });
});

describe('search_compounds mass inputs (#98)', () => {
  const schema = () => advertisedInputSchema(toolByName.get('pubchem_search_compounds')!);
  const mass = (bounds: { massMin: number; massMax: number }) =>
    toolByName
      .get('pubchem_search_compounds')!
      .input.safeParse({ searchType: 'mass', massType: 'monoisotopic_mass', ...bounds });

  it('advertises massType as the three PUG REST mass path segments', () => {
    expect(at(schema(), '/properties/massType')).toMatchObject({
      type: 'string',
      enum: ['monoisotopic_mass', 'exact_mass', 'molecular_weight'],
    });
  });

  it.each(['massMin', 'massMax'])('advertises %s as a number from 0', (field) => {
    expect(at(schema(), `/properties/${field}`)).toMatchObject({ type: 'number', minimum: 0 });
  });

  it('keeps the mass fields optional, leaving their coupling to the handler', () => {
    expect(at(schema(), '/required')).toBeUndefined();
  });

  it.each([
    { massMin: 0, massMax: 0 },
    { massMin: 180.0633881, massMax: 180.0633881 },
    { massMin: 551.5034, massMax: 551.5044 },
  ])('accepts %j', (bounds) => {
    expect(mass(bounds).success).toBe(true);
  });

  it.each([
    { massMin: -5, massMax: 10 },
    { massMin: 0, massMax: -0.0001 },
    { massMin: Number.NaN, massMax: 10 },
    { massMin: 0, massMax: Number.POSITIVE_INFINITY },
  ])('rejects %j', (bounds) => {
    expect(mass(bounds).success).toBe(false);
  });
});

/** Read-side workload inputs (#70): each serves up to its per-call cap and advertises only the
 * 1000 ceiling, so a value between the two is clamped by the handler, not rejected. */
const cappedWorkloadInputs = [
  ['pubchem_get_compound_details', '/properties/cids', 'maxItems'],
  ['pubchem_get_compound_details', '/properties/maxSynonyms', 'maximum'],
  ['pubchem_get_compound_details', '/properties/maxDescriptions', 'maximum'],
  ['pubchem_get_compound_safety', '/properties/cids', 'maxItems'],
  ['pubchem_search_compounds', '/properties/identifiers', 'maxItems'],
  ['pubchem_search_compounds', '/properties/maxResults', 'maximum'],
  ['pubchem_get_summary', '/properties/identifiers', 'maxItems'],
  ['pubchem_search_assays', '/properties/maxResults', 'maximum'],
  ['pubchem_get_bioactivity', '/properties/maxResults', 'maximum'],
  ['pubchem_get_compound_xrefs', '/properties/maxPerType', 'maximum'],
  ['pubchem_get_compound_interactions', '/properties/maxEntries', 'maximum'],
] as const;

describe('capped workload inputs advertise the 1000 ceiling (#70)', () => {
  it.each(cappedWorkloadInputs)('%s %s advertises %s 1000', (name, schemaPath, bound) => {
    const node = at(advertisedInputSchema(toolByName.get(name)!), schemaPath) as Record<
      string,
      unknown
    >;
    expect(node[bound]).toBe(1000);
    expect(String(node.description)).toMatch(/per-call cap/);
  });
});

describe('compound resource CID params carry the 32-bit upper bound (#59)', () => {
  const compoundResources = allResourceDefinitions.filter((r) =>
    r.uriTemplate.startsWith('pubchem://compound/{cid}'),
  );

  it('covers the five compound resources', () => {
    expect(compoundResources).toHaveLength(5);
  });

  it.each(compoundResources.map((r) => [r.name, r] as const))(
    '%s accepts "2147483647" and rejects "2147483648"',
    (_name, resource) => {
      expect(resource.params!.safeParse({ cid: String(MAX_CID) }).success).toBe(true);
      for (const value of [String(MAX_CID + 1), '4294967296']) {
        expect(resource.params!.safeParse({ cid: value }).success).toBe(false);
      }
    },
  );
});

/** Fields a tool reads before its schema sees them (#91 `cids`, #92 `properties`), with the node
 * each advertises (0.8.0's, except the details `properties` description, which names Title since
 * #101). A read in front of a field changes what a call may send, never what `tools/list` tells
 * the model to send. */
const fieldsReadBeforeTheSchema = [
  [
    'pubchem_get_compound_details',
    'cids',
    {
      type: 'array',
      minItems: 1,
      maxItems: 1000,
      items: { type: 'integer', minimum: 1, maximum: MAX_CID },
      description:
        'PubChem Compound IDs to fetch. The per-call cap is 100: the first 100 are fetched, and any past that (up to 1000 in all) are returned in unprocessed, in input order, and reported in cappedInputs. Resolve from names/SMILES with pubchem_search_compounds.',
    },
  ],
  [
    'pubchem_get_compound_safety',
    'cids',
    {
      type: 'array',
      minItems: 1,
      maxItems: 1000,
      items: { type: 'integer', minimum: 1, maximum: MAX_CID },
      description:
        'PubChem Compound IDs to fetch safety data for. The per-call cap is 25: the first 25 are looked up, and any past that (up to 1000 in all) are returned in unprocessed, in input order, and reported in cappedInputs. Resolve from names/SMILES with pubchem_search_compounds.',
    },
  ],
] as const;

/** The same, for nodes that must come back byte for byte — key order included. */
const fieldsAdvertisedByteForByte = [
  [
    'pubchem_get_compound_details',
    'properties',
    {
      description:
        "Properties to retrieve. Defaults to a core set: Title (PubChem's display name: the common name when the record has one, otherwise often the IUPAC name or a depositor ID; absent on some records), MolecularFormula, MolecularWeight, IUPACName, CanonicalSMILES, IsomericSMILES, InChIKey, XLogP, TPSA, HBondDonorCount, HBondAcceptorCount, RotatableBondCount, HeavyAtomCount, Charge, Complexity. Opt-in beyond it: PatentCount, PatentFamilyCount, and LiteratureCount, the number of patent documents, unique patent families, and articles PubChem links to the compound (its own counts, which can differ from the PatentID and PubMedID lists of pubchem_get_compound_xrefs).",
      type: 'array',
      items: { type: 'string', enum: [...COMPOUND_PROPERTIES] },
    },
  ],
  [
    'pubchem_search_compounds',
    'properties',
    {
      description:
        'Optional: fetch these properties for each result, avoiding a follow-up details call. E.g. ["MolecularFormula", "MolecularWeight", "CanonicalSMILES"]. PatentCount, PatentFamilyCount, and LiteratureCount give the number of patent documents, unique patent families, and articles PubChem links to each compound (its own counts, which can differ from the PatentID and PubMedID lists of pubchem_get_compound_xrefs).',
      type: 'array',
      items: { type: 'string', enum: [...COMPOUND_PROPERTIES] },
    },
  ],
] as const;

describe('fields read before the schema keep their advertised node (#91, #92)', () => {
  it.each(fieldsReadBeforeTheSchema)('%s %s, key order aside', (name, field, node) => {
    const schema = advertisedInputSchema(toolByName.get(name)!);
    expect(at(schema, `/properties/${field}`)).toEqual(node);
  });

  it.each(fieldsAdvertisedByteForByte)('%s %s, byte for byte', (name, field, node) => {
    const schema = advertisedInputSchema(toolByName.get(name)!);
    expect(JSON.stringify(at(schema, `/properties/${field}`))).toBe(JSON.stringify(node));
  });
});

describe('resource template ID params (#51)', () => {
  it.each(allResourceDefinitions.map((r) => [r.name, r] as const))(
    '%s accepts "1" and rejects "0" and negatives',
    (_name, resource) => {
      const params = resource.params;
      expect(params).toBeDefined();
      const [key] = Object.keys(params!.shape);
      expect(key).toBeDefined();

      expect(params!.safeParse({ [key!]: '1' }).success).toBe(true);
      for (const value of ['0', '-1', '1.5']) {
        expect(params!.safeParse({ [key!]: value }).success).toBe(false);
      }
    },
  );
});

/**
 * @fileoverview Printed charges in name lookups through both tools and the real client (#131).
 * @module mcp-server/tools/definitions/charge-spelling.tool.test
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { searchAssays } from '@/mcp-server/tools/definitions/search-assays.tool.js';
import { searchCompounds } from '@/mcp-server/tools/definitions/search-compounds.tool.js';
import { initPubChemClient } from '@/services/pubchem/pubchem-client.js';
import { readBlockquotes, readTrailerValue } from '../../../helpers/commonmark.js';
import { answerStatus } from '../../../helpers/pubchem-status.js';
import { runToolContract } from '../../../helpers/run-tool-contract.js';

const pug = 'https://pubchem.ncbi.nlm.nih.gov/rest/pug';
const requests: string[] = [];
const replies = new Map<string, Response>();

function textOf(result: Awaited<ReturnType<typeof runToolContract>>): string {
  return result.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n');
}

function names(...identifiers: string[]) {
  return runToolContract(searchCompounds, {
    searchType: 'identifier',
    identifierType: 'name',
    identifiers,
  });
}

function ionUrl(name: string): string {
  return `${pug}/compound/name/${name}/property/MolecularFormula,Charge/JSON`;
}

function ion(name: string, CID: number, MolecularFormula: string, Charge: number): void {
  replies.set(
    ionUrl(name),
    Response.json({ PropertyTable: { Properties: [{ CID, MolecularFormula, Charge }] } }),
  );
}

beforeEach(() => {
  initPubChemClient();
  requests.length = 0;
  replies.clear();
  vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const status = answerStatus(input, init);
    if (status) return status;
    const url = decodeURIComponent(String(input));
    requests.push(url);
    return (
      replies.get(url)?.clone() ??
      Response.json(
        { Fault: { Code: 'PUGREST.NotFound', Message: 'No CID found' } },
        { status: 404 },
      )
    );
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('printed charge spellings', () => {
  it.each(['CO(2+)', 'Ni(+)', 'NADP+', 'Ca2+'])('sends ASCII %s as written', async (id) => {
    const result = await names(id);
    expect(requests).toEqual([`${pug}/compound/name/${id}/cids/JSON`]);
    expect(result.structuredContent).toHaveProperty('unresolvedIdentifiers', [id]);
  });

  it.each([
    ['Ca²⁺', 'Ca2+', 'Ca+2', 2, 271],
    ['Ca2⁺', 'Ca2+', 'Ca+2', 2, 271],
    ['Ca²+', 'Ca2+', 'Ca+2', 2, 271],
    ['Ca⁺²', 'Ca+2', 'Ca+2', 2, 271],
    ['Fe⁺⁺⁺', 'Fe+++', 'Fe+3', 3, 29936],
    ['SO₄⁻⁻', 'SO₄--', 'O4S-2', -2, 1117],
    ['SO4²⁻', 'SO42-', 'O4S-2', -2, 1117],
    ['SO₄2⁻', 'SO₄2-', 'O4S-2', -2, 1117],
    ['NH4⁺', 'NH4+', 'H4N+', 1, 223],
    ['Co²⁺', 'Co2+', 'Co+2', 2, 104729],
    ['Co(²⁺)', 'Co(2+)', 'Co+2', 2, 104729],
    ['ca²⁺', 'ca2+', 'Ca+2', 2, 271],
    ['so₄²⁻', 'so₄2-', 'O4S-2', -2, 1117],
    ['Ca⁽²⁺⁾', 'Ca(2+)', 'Ca+2', 2, 271],
    ['Ca ² ⁺', 'Ca2+', 'Ca+2', 2, 271],
    ['SO₄²−', 'SO₄2-', 'O4S-2', -2, 1117],
    ['Mg²⁺', 'Mg2+', 'Mg+2', 2, 888],
    ['SO₄²⁻', 'SO₄2-', 'O4S-2', -2, 1117],
    ['Na⁺', 'Na+', 'Na+', 1, 923],
    ['NH₄⁺', 'NH₄+', 'H4N+', 1, 223],
    ['Fe³⁺', 'Fe3+', 'Fe+3', 3, 29936],
  ] as const)(
    'resolves %s once and reports both spellings',
    async (identifier, lookedUpAs, formula, charge, cid) => {
      ion(lookedUpAs, cid, formula, charge);
      const result = await names(identifier);
      expect(requests).toEqual([ionUrl(lookedUpAs)]);
      expect(result.structuredContent).toHaveProperty('results', [
        { cid, live: true, identifier, lookedUpAs },
      ]);
      expect(textOf(result)).toContain(
        `${cid} (live) (\`${identifier}\`, looked up as \`${lookedUpAs}\`)`,
      );
    },
  );

  it('reports a rewritten spelling even when another name owns the row', async () => {
    replies.set(
      `${pug}/compound/name/SO42-/cids/JSON`,
      Response.json({ IdentifierList: { CID: [1117] } }),
    );
    ion('SO₄2-', 1117, 'O4S-2', -2);
    const result = await names('SO42-', 'SO₄²⁻');
    expect(result.structuredContent).toHaveProperty('results', [
      { cid: 1117, live: true, identifier: 'SO42-' },
    ]);
    const [notice] = readBlockquotes(textOf(result));
    expect(notice).toContain('"SO₄²⁻" (looked up as "SO₄2-")');
    expect(result.structuredContent).toHaveProperty('notice', notice);
  });

  it.each([
    ['O₂⁻', 'O₂-', 'O₂(-)', 'O2-', -1, 5359597],
    ['O²⁻', 'O2-', 'O(2-)', 'O-2', -2, 190217],
    ['H⁻', 'H-', 'H(-)', 'H-', -1, 166653],
    ['CO₃²⁻', 'CO₃2-', 'CO₃(2-)', 'CO3-2', -2, 19660],
    ['CO₃²−', 'CO₃2-', 'CO₃(2-)', 'CO3-2', -2, 19660],
    ['CO₃ ²－', 'CO₃2-', 'CO₃(2-)', 'CO3-2', -2, 19660],
    ['CO₃⁻²', 'CO₃-2', 'CO₃(2-)', 'CO3-2', -2, 19660],
    ['MnO₄⁻', 'MnO₄-', 'MnO₄(-)', 'MnO4-', -1, 24401],
  ] as const)(
    'tries a separate charge for %s when plain returns no matching ion',
    async (identifier, plain, lookedUpAs, formula, charge, cid) => {
      ion('CO₃2-', 769, 'CHO3-', -1);
      ion('CO₃-2', 769, 'CHO3-', -1);
      ion('MnO₄-', 422689, 'HMnO4', 0);
      ion(lookedUpAs, cid, formula, charge);
      const result = await names(identifier);
      expect(requests).toEqual([ionUrl(plain), ionUrl(lookedUpAs)]);
      expect(result.structuredContent).toHaveProperty('results', [
        { cid, live: true, identifier, lookedUpAs },
      ]);
      expect(textOf(result)).toContain(`looked up as \`${lookedUpAs}\``);
    },
  );

  it.each([
    ['CO²⁺', 'CO2+', 'CO(2+)', 104729, 'Co+2', 2],
    ['Ca₂⁺', 'Ca₂+', 'Ca₂(+)', 271, 'Ca+2', 2],
    ['S₂⁻', 'S₂-', 'S₂(-)', 29109, 'S-2', -2],
    ['Fe₃⁺', 'Fe₃+', 'Fe₃(+)', 29936, 'Fe+3', 3],
  ] as const)(
    'never reports an unrelated ion for %s, even as written',
    async (identifier, plain, alternate, cid, formula, charge) => {
      for (const spelling of [plain, alternate, identifier]) ion(spelling, cid, formula, charge);
      const result = await names(identifier);
      expect(requests).toEqual([ionUrl(plain), ionUrl(alternate), ionUrl(identifier)]);
      expect(result.structuredContent).toMatchObject({
        results: [],
        unresolvedIdentifiers: [identifier],
      });
      const [notice] = readBlockquotes(textOf(result));
      for (const spelling of [plain, alternate, identifier]) expect(notice).toContain(spelling);
      expect(result.structuredContent).toHaveProperty('notice', notice);
    },
  );

  it.each([
    ['CO(²⁺)', 'CO(2+)', 'Co+2', 2],
    ['CO²＋', 'CO2+', 'Co+2', 2],
    ['CO ²⁺', 'CO2+', 'Co+2', 2],
    ['[CO]²⁺', '[CO]2+', 'Co+2', 2],
    ['Ni(⁺)', 'Ni(+)', 'Ni', 0],
    ['s⁻', 's-', 'C17H18N6', 0],
    ['p⁻', 'p-', 'C10H15N', 0],
    ['ts⁻', 'ts-', 'C6H11NO2', 0],
    ['NE⁻', 'NE-', 'C20H34O4', 0],
    ['ca₂⁺', 'ca₂+', 'Ca+2', 2],
    ['CA₂(⁺)', 'CA₂(+)', 'Ca+2', 2],
    ['s₂⁻', 's₂-', 'S-2', -2],
    ['s ₂⁻', 's₂-', 'S-2', -2],
    ['Ca ₂ ⁺', 'Ca₂+', 'Ca+2', 2],
    ['Ca2(⁺)', 'Ca2(+)', 'Ca+2', 2],
  ] as const)(
    'checks composition and charge for %s without duplicate requests',
    async (id, plain, formula, charge) => {
      ion(plain, 123, formula, charge);
      replies.set(
        `${pug}/compound/name/${plain}/cids/JSON`,
        Response.json({ IdentifierList: { CID: [123] } }),
      );
      const result = await names(id);
      expect(requests[0]).toBe(ionUrl(plain));
      expect(new Set(requests).size).toBe(requests.length);
      expect(result.structuredContent).toMatchObject({ results: [], unresolvedIdentifiers: [id] });
      expect(readBlockquotes(textOf(result))[0]).toContain('no matching formula and charge');
    },
  );

  it.each(['ni⁺', 'no²⁺', 'co²⁺', 'co(²⁺)', '[co]²⁺'])(
    'keeps ambiguous element case in %s unresolved before sending it',
    async (id) => {
      const result = await names(id);
      expect(requests).toEqual([]);
      expect(result.structuredContent).toMatchObject({ results: [], unresolvedIdentifiers: [id] });
      expect(readBlockquotes(textOf(result))[0]).toContain(id);
    },
  );

  it('does not infer astatine and phosphorus from ATP', async () => {
    replies.set(
      `${pug}/compound/name/ATP(4-)/cids/JSON`,
      Response.json({ IdentifierList: { CID: [5461108] } }),
    );
    const result = await names('ATP(⁴⁻)');
    expect(result.structuredContent).toHaveProperty('results', [
      { cid: 5461108, identifier: 'ATP(⁴⁻)', lookedUpAs: 'ATP(4-)', live: true },
    ]);
  });

  it('leaves a subscript sign alone even after a subscript digit', async () => {
    const result = await names('Ca₂₊');
    expect(requests).toEqual([`${pug}/compound/name/Ca₂₊/cids/JSON`]);
    expect(result.structuredContent).toHaveProperty('unresolvedIdentifiers', ['Ca₂₊']);
  });

  it('keeps a named cofactor outside the formula check', async () => {
    replies.set(
      `${pug}/compound/name/NADP+/cids/JSON`,
      Response.json({ IdentifierList: { CID: [5885] } }),
    );
    const result = await names('NADP⁺');
    expect(result.structuredContent).toHaveProperty('results', [
      { cid: 5885, live: true, identifier: 'NADP⁺', lookedUpAs: 'NADP+' },
    ]);
  });

  it.each(['S₂-', 'ca₂+', 'O₂(-)', 'SO₄2-'])(
    'checks a printed count in %s once per distinct spelling',
    async (id) => {
      ion(id, 29109, 'S-2', -2);
      const result = await names(id);
      expect(requests[0]).toBe(ionUrl(id));
      expect(new Set(requests).size).toBe(requests.length);
      expect(result.structuredContent).toMatchObject({ results: [], unresolvedIdentifiers: [id] });
    },
  );

  it('keeps the literal subscript spelling when it matches directly', async () => {
    ion('SO₄2-', 1117, 'O4S-2', -2);
    const result = await names(' SO₄2- ');
    expect(requests).toEqual([ionUrl('SO₄2-')]);
    expect(result.structuredContent).toHaveProperty('results', [
      { cid: 1117, identifier: ' SO₄2- ', live: true },
    ]);
    expect(textOf(result)).not.toContain('looked up as');
  });

  it('keeps O₂ as two atoms when the sign is plain', async () => {
    ion('O₂(-)', 5359597, 'O2-', -1);
    const result = await names('O₂-');
    expect(requests).toEqual([ionUrl('O₂-'), ionUrl('O₂(-)')]);
    expect(result.structuredContent).toHaveProperty('results', [
      { cid: 5359597, identifier: 'O₂-', lookedUpAs: 'O₂(-)', live: true },
    ]);
  });

  it('does not add parentheses to settle an ambiguous ASCII digit on its own', async () => {
    ion('O(2-)', 190217, 'O-2', -2);
    ion('O2(-)', 5359597, 'O2-', -1);
    const result = await names('O2⁻');
    expect(requests).toEqual([ionUrl('O2-'), ionUrl('O2⁻')]);
    expect(result.structuredContent).toMatchObject({ results: [], unresolvedIdentifiers: ['O2⁻'] });
    expect(readBlockquotes(textOf(result))[0]).toContain(
      'O2⁻ (looked up as "O2-", then as written, no matching formula and charge found)',
    );
  });

  it('keeps matching CIDs in upstream order, including when the original spelling wins', async () => {
    replies.set(
      ionUrl('NO₃⁻'),
      Response.json({
        PropertyTable: {
          Properties: [
            { CID: 0 },
            { CID: 950, MolecularFormula: 'NO3', Charge: 0 },
            { CID: 943, MolecularFormula: 'NO3-', Charge: -1 },
            { CID: 944, MolecularFormula: 'NO3-', Charge: -1 },
          ],
        },
      }),
    );
    const result = await names('NO₃⁻');
    expect(requests).toEqual([ionUrl('NO₃-'), ionUrl('NO₃(-)'), ionUrl('NO₃⁻')]);
    expect(result.structuredContent).toHaveProperty('results', [
      { cid: 943, live: true, identifier: 'NO₃⁻' },
      { cid: 944, live: true, identifier: 'NO₃⁻' },
    ]);
    expect(readBlockquotes(textOf(result))[0]).toContain('matched only as written');
  });

  it('reports unavailable charge data as a failure, never a miss', async () => {
    replies.set(
      ionUrl('H+'),
      Response.json({ PropertyTable: { Properties: [{ CID: 1038, MolecularFormula: 'H+' }] } }),
    );
    const result = await names('H⁺');
    expect(requests).toEqual([ionUrl('H+')]);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('charge');
  });

  it('fails a rejected ion query without retrying it as written', async () => {
    replies.set(
      ionUrl('Ca2+'),
      Response.json(
        { Fault: { Code: 'PUGREST.BadRequest', Message: 'Bad query' } },
        { status: 400 },
      ),
    );
    const result = await names('Ca²⁺');
    expect(requests).toEqual([ionUrl('Ca2+')]);
    expect(result.structuredContent).toMatchObject({
      error: { data: { reason: 'identifier_rejected' } },
    });
    expect(textOf(result)).toContain('identifier_rejected');
  });

  it('stops on caller cancellation while trying a parenthesized charge', async () => {
    const controller = new AbortController();
    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = decodeURIComponent(String(input));
      requests.push(url);
      if (url === ionUrl('O(2-)')) {
        controller.abort('withdrawn');
        init?.signal?.throwIfAborted();
      }
      return Response.json(
        { Fault: { Code: 'PUGREST.NotFound', Message: 'No CID found' } },
        { status: 404 },
      );
    });
    const result = await runToolContract(
      searchCompounds,
      {
        searchType: 'identifier',
        identifierType: 'name',
        identifiers: ['O²⁻'],
      },
      { context: { signal: controller.signal } },
    );
    expect(requests).toEqual([ionUrl('O2-'), ionUrl('O(2-)')]);
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain('PubChem request cancelled by the caller.');
  });

  it('rewrites charge signs alongside Greek letters in a protein name', async () => {
    const url = `${pug}/assay/target/proteinname/Ca2+-ATPase alpha/aids/JSON`;
    replies.set(url, Response.json({ IdentifierList: { AID: [123] } }));
    const result = await runToolContract(searchAssays, {
      targetType: 'proteinname',
      targetQuery: 'Ca²⁺-ATPase α',
    });
    expect(requests).toEqual([url]);
    expect(result.structuredContent).toMatchObject({
      targetQuery: 'Ca²⁺-ATPase α',
      lookedUpAs: 'Ca2+-ATPase alpha',
      aids: [123],
    });
    expect(readTrailerValue(textOf(result), 'targetQuery')).toBe('Ca²⁺-ATPase α');
    expect(readTrailerValue(textOf(result), 'lookedUpAs')).toBe('Ca2+-ATPase alpha');
  });

  it('keeps gene symbols literal', async () => {
    const result = await runToolContract(searchAssays, {
      targetType: 'genesymbol',
      targetQuery: 'Ca²⁺',
    });
    expect(requests).toEqual([`${pug}/assay/target/genesymbol/Ca²⁺/aids/JSON`]);
    expect(result.structuredContent).toMatchObject({ targetQuery: 'Ca²⁺', aids: [] });
    expect(result.structuredContent).not.toHaveProperty('lookedUpAs');
    expect(readTrailerValue(textOf(result), 'targetQuery')).toBe('Ca²⁺');
    expect(textOf(result)).not.toContain('lookedUpAs');
  });

  it.each([
    ['smiles', '[Na⁺]'],
    ['inchi', 'InChI=1S/Na/q⁺1'],
    ['inchikey', 'X⁻-N'],
  ] as const)('leaves printed signs in %s input untouched', async (identifierType, id) => {
    const sent: string[] = [];
    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = decodeURIComponent(String(input));
      sent.push(new URLSearchParams(String(init?.body)).get(identifierType) ?? url);
      return Response.json({ IdentifierList: { CID: [0] } });
    });
    const result = await runToolContract(searchCompounds, {
      searchType: 'identifier',
      identifierType,
      identifiers: [id],
    });
    expect(sent).toEqual([
      identifierType === 'inchikey' ? `${pug}/compound/inchikey/X⁻-N/cids/JSON` : id,
    ]);
    expect(result.structuredContent).toHaveProperty('unresolvedIdentifiers', [id]);
    expect(textOf(result)).toContain(id);
  });

  it('retains the as-written match for a name with an embedded sign when the rewrite misses', async () => {
    replies.set(
      `${pug}/compound/name/β-X⁺ salt/cids/JSON`,
      Response.json({ IdentifierList: { CID: [123] } }),
    );
    const result = await names('β-X⁺ salt');
    expect(result.structuredContent).toHaveProperty('results', [
      { cid: 123, live: true, identifier: 'β-X⁺ salt' },
    ]);
    expect(readBlockquotes(textOf(result))).toEqual([
      expect.stringContaining('matched only as written'),
    ]);
  });
});

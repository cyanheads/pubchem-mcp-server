/**
 * @fileoverview Wire-level tests for pubchem_search_compounds identifier-mode batches: how
 * each identifier's upstream outcome — a CID list, a 404, CID 0 (#56), a 400 rejection
 * (#55), or a call-fatal failure — lands in results, unresolvedIdentifiers, the notice,
 * or the error envelope. Runs the real handler and the real PubChemClient against a
 * `fetch` stub routed per identifier, so status mapping and retry run unmocked.
 * @module tests/mcp-server/tools/definitions/search-compounds-identifier-batch.tool.test
 */

import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { searchCompounds } from '@/mcp-server/tools/definitions/search-compounds.tool.js';
import { initPubChemClient, PubChemClient } from '@/services/pubchem/pubchem-client.js';
import { readBlockquotes, readCommonMark, readTrailerValue } from '../../../helpers/commonmark.js';
import {
  answerStatus,
  type Statuses,
  statusLookupCids,
  statusRequests,
} from '../../../helpers/pubchem-status.js';
import { runToolContract } from '../../../helpers/run-tool-contract.js';

const fetchMock = vi.fn<typeof fetch>();

const PUG = 'https://pubchem.ncbi.nlm.nih.gov/rest/pug';

/** What PubChem answers for one identifier. */
type Upstream = number[] | { status: number; code: string; message: string };

const unreadable: Upstream = {
  status: 400,
  code: 'PUGREST.BadRequest',
  message:
    'Unable to standardize the given structure - perhaps some special characters need to be escaped or data packed in a MIME form?',
};
const noCid: Upstream = { status: 404, code: 'PUGREST.NotFound', message: 'No CID found' };
const unavailable: Upstream = { status: 503, code: 'PUGREST.ServerBusy', message: 'Server busy' };
const throttled: Upstream = {
  status: 429,
  code: 'PUGREST.ServerBusy',
  message: 'Too many requests or server too busy',
};

function answer(upstream: Upstream): Response {
  if (Array.isArray(upstream)) return Response.json({ IdentifierList: { CID: upstream } });
  return Response.json(
    { Fault: { Code: upstream.code, Message: upstream.message } },
    { status: upstream.status },
  );
}

/** Routes each identifier lookup to its scripted answer: SMILES and InChI arrive in the POST
 * body, names and InChIKeys in the URL path. A compound-status lookup (#105) is answered as
 * PubChem answers it, every CID live unless `statuses` names it. `fixed` answers any other exact
 * URL (a property hydration). An unscripted request is a test bug, so it rejects. */
function routeIdentifiers(
  table: Record<string, Upstream>,
  fixed: Record<string, unknown> = {},
  statuses: Statuses = {},
): void {
  fetchMock.mockImplementation(async (input, init) => {
    const url = String(input);
    if (url in fixed) return Response.json(fixed[url]);
    const status = answerStatus(input, init, statuses);
    if (status) return status;
    let identifier: string | null = null;
    if (url === `${PUG}/compound/smiles/cids/JSON`) {
      identifier = new URLSearchParams(String(init?.body)).get('smiles');
    } else if (url === `${PUG}/compound/inchi/cids/JSON`) {
      identifier = new URLSearchParams(String(init?.body)).get('inchi');
    } else {
      const named = url.match(/\/compound\/(?:name|inchikey)\/([^/]+)\/cids\/JSON$/)?.[1];
      if (named) identifier = decodeURIComponent(named);
    }
    const upstream = identifier === null ? undefined : table[identifier];
    if (!upstream) throw new Error(`unrouted fetch: ${url}`);
    return answer(upstream);
  });
}

/** Upstream requests made for one identifier. */
function requestsFor(identifier: string): number {
  return fetchMock.mock.calls.filter(([input, init]) => {
    const form = new URLSearchParams(String(init?.body ?? ''));
    return (
      form.get('smiles') === identifier ||
      form.get('inchi') === identifier ||
      String(input).includes(`/name/${encodeURIComponent(identifier)}/`)
    );
  }).length;
}

type ErrorEnvelope = {
  code: number;
  message: string;
  data?: { reason?: string; fault?: string; recovery?: { hint?: string } };
};

function errorOf(result: Awaited<ReturnType<typeof runToolContract>>): ErrorEnvelope {
  expect(result.isError).toBe(true);
  return (result.structuredContent as { error: ErrorEnvelope }).error;
}

function textOf(result: Awaited<ReturnType<typeof runToolContract>>): string {
  return result.content
    .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

function smilesBatch(identifiers: string[], extra: Record<string, unknown> = {}) {
  return {
    searchType: 'identifier' as const,
    identifierType: 'smiles' as const,
    identifiers,
    ...extra,
  };
}

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockRejectedValue(new Error('unmocked fetch'));
  vi.stubGlobal('fetch', fetchMock);
  initPubChemClient();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('identifier routing (#90, #134)', () => {
  const key = 'RYYVLZVUVIJVGH-UHFFFAOYSA-N';
  const water = 'InChI=1S/H2O/h1H2';
  function noticeOf(result: Awaited<ReturnType<typeof runToolContract>>) {
    const notice = readBlockquotes(textOf(result)).at(-1);
    expect(result.structuredContent).toMatchObject({ notice });
    return notice;
  }

  it.each([
    ['CCO', 446195],
    ['2,4-dinitrophenol', 1493],
    ['50-78-2', 2244],
  ] as const)('discloses even a successful name assumption for %s', async (query, cid) => {
    routeIdentifiers({ [query]: [cid] });
    const result = await runToolContract(searchCompounds, { query });
    expect(requestsFor(query)).toBe(1);
    expect(result.structuredContent).toMatchObject({
      searchType: 'identifier',
      results: [{ identifier: query, cid }],
    });
    expect(noticeOf(result)).toMatch(/Inferred.*identifier.*name.*identifierType="smiles"/);
  });

  it('routes each input, keeping collisions, partial rejections, misses and pagination together', async () => {
    routeIdentifiers({
      caffeine: [2519],
      [key]: [2519],
      [water]: [962],
      'InChI=bad': unreadable,
      nowhere: noCid,
    });
    const result = await runToolContract(searchCompounds, {
      query: 'ignored',
      identifiers: ['caffeine', ` ${key.toLowerCase()} `, water, 'InChI=bad', 'nowhere'],
      maxResults: 1,
    });
    expect(fetchMock.mock.calls.slice(0, 3).map(([url]) => String(url))).toEqual([
      `${PUG}/compound/name/caffeine/cids/JSON`,
      `${PUG}/compound/inchikey/${key}/cids/JSON`,
      `${PUG}/compound/inchi/cids/JSON`,
    ]);
    expect(result.structuredContent).toMatchObject({
      results: [{ cid: 2519, identifier: 'caffeine' }],
      unresolvedIdentifiers: ['InChI=bad', 'nowhere'],
      totalFound: 2,
      nextOffset: 1,
    });
    const notice = noticeOf(result);
    for (const fragment of [
      '0=name, 1=inchikey, 2=inchi, 3=inchi, 4=name',
      'complete InChI',
      'nowhere',
      'all resolved to CID 2519',
      'offset=1',
    ])
      expect(notice).toContain(fragment);
    expect(notice).not.toContain('undefined');
    expect(textOf(result)).toContain('Unresolved identifiers (2): `InChI=bad`, `nowhere`');
  });

  it('keeps the name hint on an empty page and when nothing resolves', async () => {
    routeIdentifiers({ CCO: [446195], nowhere: noCid });
    const past = await runToolContract(searchCompounds, { query: 'CCO', offset: 1 });
    expect(noticeOf(past)).toMatch(/smiles.*offset 1 is past/);
    const empty = await runToolContract(searchCompounds, { query: 'nowhere' });
    expect(noticeOf(empty)).toMatch(/smiles.*did not resolve.*Verify spelling/);
  });

  it('honors explicit SMILES with no mode and does not advertise a name assumption', async () => {
    routeIdentifiers({ CCO: [702] });
    const result = await runToolContract(searchCompounds, {
      query: 'CCO',
      identifierType: 'smiles',
    });
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe('smiles=CCO');
    expect(noticeOf(result)).toMatch(/Inferred.*identifier/);
    expect(noticeOf(result)).not.toContain('name');
  });

  it('lets a supplied type override the shape of every value and keeps identifiers over query', async () => {
    routeIdentifiers({ [key]: noCid, [water]: noCid });
    const result = await runToolContract(searchCompounds, {
      identifierType: 'name',
      query: 'ignored',
      identifiers: [key, water],
    });
    expect(result.structuredContent).toMatchObject({
      results: [],
      unresolvedIdentifiers: [key, water],
    });
    expect(requestsFor(key)).toBe(1);
    expect(requestsFor(water)).toBe(1);
    expect(noticeOf(result)).toContain('supplied identifierType="name"');
  });

  it('keeps case and padding in an inferred nonstandard InChI', async () => {
    const query = ' InChI=1/H2O/h1H2 ';
    routeIdentifiers({ [query]: [962] });
    const result = await runToolContract(searchCompounds, { query });
    expect(new URLSearchParams(String(fetchMock.mock.calls[0]?.[1]?.body)).get('inchi')).toBe(
      query,
    );
    expect(result.structuredContent).toMatchObject({ results: [{ identifier: query, cid: 962 }] });
    expect(noticeOf(result)).toContain('identifierType="inchi"');
  });

  it('reports all inferred rejection types without losing the typed reason', async () => {
    routeIdentifiers({ 'InChI=bad': unreadable, bad: unreadable });
    const result = await runToolContract(searchCompounds, { identifiers: ['InChI=bad', 'bad'] });
    expect(errorOf(result).data?.reason).toBe('identifier_rejected');
    for (const label of ['InChI strings', 'compound names']) {
      expect(errorOf(result).message).toContain(label);
      expect(textOf(result)).toContain(label);
    }
  });

  it.each(['cas', 'CAS', ' Cas '])(
    'sends %s queries to the name route unchanged',
    async (identifierType) => {
      routeIdentifiers({ '50-78-2': [2244] });
      const args: Record<string, unknown> = {
        searchType: 'identifier',
        identifierType,
        query: '50-78-2',
      };
      const result = await runToolContract(searchCompounds, args);
      expect(requestsFor('50-78-2')).toBe(1);
      expect(result.structuredContent).toMatchObject({
        results: [{ cid: 2244, identifier: '50-78-2' }],
      });
      expect(textOf(result)).toContain('2244 (live) (`50-78-2`)');
    },
  );

  it('keeps a CAS hit and the miss with compound-name advice on both surfaces', async () => {
    routeIdentifiers({ '1115-70-4': [14219], '1330-20-7': noCid });
    const result = await runToolContract(searchCompounds, {
      identifierType: 'cas',
      identifiers: ['1115-70-4', '1330-20-7'],
    });
    expect(result.structuredContent).toMatchObject({
      results: [{ cid: 14219 }],
      unresolvedIdentifiers: ['1330-20-7'],
    });
    expect(textOf(result)).toContain('14219 (live) (`1115-70-4`)');
    expect(textOf(result)).toContain('Unresolved identifiers (1): `1330-20-7`');
    expect(noticeOf(result)).toMatch(
      /Inferred.*identifier.*without its CAS number.*compound.s name/,
    );
  });

  it('keeps explicit name lookups on the name route even for CAS numbers, keys and SMILES', async () => {
    const key = 'ryyvlzvuvijvgh-uhfffaoysa-n';
    routeIdentifiers({ '50-78-2': [2244], CCO: [446195], [key]: noCid });
    const result = await runToolContract(searchCompounds, {
      searchType: 'identifier',
      identifierType: 'name',
      identifiers: ['50-78-2', 'CCO', key],
      query: 'ignored',
      allowOtherElements: false,
      threshold: 90,
      activeOnly: true,
    });
    expect(result.structuredContent).toMatchObject({
      results: [{ cid: 2244 }, { cid: 446195 }],
      unresolvedIdentifiers: [key],
    });
    expect(fetchMock.mock.calls.slice(0, 3).map(([url]) => String(url))).toEqual(
      ['50-78-2', 'CCO', key].map((id) => `${PUG}/compound/name/${id}/cids/JSON`),
    );
    expect(textOf(result)).not.toContain('Inferred');
  });
});

describe('identifier batch — incomplete printed ion checks', () => {
  const batch = ['ethanol', 'O²⁻', 'water'];

  it('shares only confirmed spelling misses for one call budget, with cancellation and expiry', async () => {
    vi.useFakeTimers();
    try {
      const client = new PubChemClient();
      const read = (spelling: string) =>
        client.searchIonByName(spelling, new AbortController().signal);
      const hit = () =>
        Response.json({
          PropertyTable: { Properties: [{ CID: 190217, Charge: -2, MolecularFormula: 'O-2' }] },
        });
      fetchMock.mockImplementation(async () => answer(noCid));
      expect(await read('O2-')).toEqual([]);
      expect(await read('O2-')).toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await expect(client.searchIonByName('O2-', AbortSignal.abort())).rejects.toMatchObject({
        code: JsonRpcErrorCode.RequestCancelled,
      });
      fetchMock.mockResolvedValueOnce(answer(throttled)).mockResolvedValueOnce(hit());
      await expect(read('O(2-)')).rejects.toMatchObject({ code: JsonRpcErrorCode.RateLimited });
      expect(await read('O(2-)')).toMatchObject([{ cid: 190217 }]);
      await vi.advanceTimersByTimeAsync(50_000);
      fetchMock.mockResolvedValueOnce(hit());
      expect(await read('O2-')).toMatchObject([{ cid: 190217 }]);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  function serveBatch(failure: Response) {
    fetchMock.mockImplementation(async (input, init) => {
      const status = answerStatus(input, init);
      if (status) return status;
      const route = decodeURIComponent(String(input)).slice(PUG.length);
      switch (route) {
        case '/compound/name/ethanol/cids/JSON':
          return answer([702]);
        case '/compound/name/water/cids/JSON':
          return answer([962]);
        case '/compound/name/O2-/property/MolecularFormula,Charge/JSON':
        case '/compound/name/O²⁻/property/MolecularFormula,Charge/JSON':
          return answer(noCid);
        case '/compound/name/O(2-)/property/MolecularFormula,Charge/JSON':
          return failure.clone();
        default:
          throw new Error(`Unexpected route ${route}`);
      }
    });
  }

  it('reserves enough time to hydrate a confirmed CID after an ion lookup stalls', async () => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementation(async (input, init) => {
        const status = answerStatus(input, init);
        if (status) return status;
        const route = decodeURIComponent(String(input)).slice(PUG.length);
        switch (route) {
          case '/compound/name/ethanol/cids/JSON':
            return answer([702]);
          case '/compound/name/O2-/property/MolecularFormula,Charge/JSON':
            return answer(noCid);
          case '/compound/name/O(2-)/property/MolecularFormula,Charge/JSON':
            return new Response(
              new ReadableStream({
                start(controller) {
                  init?.signal?.addEventListener(
                    'abort',
                    () => controller.error(init.signal?.reason),
                    { once: true },
                  );
                },
              }),
            );
          case '/compound/cid/702/property/Title/JSON':
            return Response.json({
              PropertyTable: { Properties: [{ CID: 702, Title: 'Ethanol' }] },
            });
          default:
            throw new Error(`Unexpected route ${route}`);
        }
      });
      const pending = runToolContract(searchCompounds, {
        identifiers: ['ethanol', 'O²⁻'],
        properties: ['Title'],
      });
      await vi.runAllTimersAsync();
      const result = await pending;
      expect(result.structuredContent).toMatchObject({
        results: [{ cid: 702, live: true, properties: { Title: 'Ethanol' } }],
        failedIdentifiers: [{ identifier: 'O²⁻', retryable: true }],
        totalFoundAtLeast: 1,
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [403, false],
    [422, false],
    [429, true],
    [503, true],
  ] as const)(
    'keeps other CIDs when the alternate spelling returns %i',
    async (status, retryable) => {
      serveBatch(
        Response.json({ Fault: { Code: 'PUGREST.Fault', Message: 'Unavailable' } }, { status }),
      );
      const result = await runToolContract(searchCompounds, {
        searchType: 'identifier',
        identifierType: 'name',
        identifiers: batch,
      });
      expect(result.structuredContent).toMatchObject({
        results: [{ cid: 702 }, { cid: 962 }],
        failedIdentifiers: [{ identifier: 'O²⁻', retryable }],
        totalFoundAtLeast: 2,
      });
      for (const field of ['unresolvedIdentifiers', 'totalFound', 'nextOffset', 'truncated']) {
        expect(result.structuredContent).not.toHaveProperty(field);
      }
      const text = textOf(result);
      expect(text).toContain(`\`O²⁻\` (retryable: ${retryable})`);
      expect(readTrailerValue(text, 'totalFoundAtLeast')).toBe('2');
      const [notice] = readBlockquotes(text);
      expect(notice).toContain('could not verify');
      expect(notice?.includes('Retry')).toBe(retryable);
      expect(result.structuredContent).toHaveProperty('notice', notice);
    },
  );

  it.each([0, 1, 2])(
    'pages only confirmed hits at offset %i when charge data is unavailable',
    async (offset) => {
      serveBatch(
        Response.json({
          PropertyTable: { Properties: [{ CID: 190217, MolecularFormula: 'O-2' }] },
        }),
      );
      const result = await runToolContract(searchCompounds, {
        identifiers: batch,
        maxResults: 1,
        offset,
      });
      expect(result.structuredContent).toMatchObject({
        results: [{ cid: 702 }, { cid: 962 }].slice(offset, offset + 1),
        failedIdentifiers: [{ identifier: 'O²⁻', retryable: true }],
        totalFoundAtLeast: 2,
        offset,
      });
      if (offset === 0) {
        expect(result.structuredContent).toMatchObject({ nextOffset: 1, truncated: true });
      } else {
        expect(result.structuredContent).not.toHaveProperty('nextOffset');
      }
      const [notice] = readBlockquotes(textOf(result));
      expect(notice).toContain('could not verify');
      expect(notice).not.toContain('PubChem reports no match count');
      expect(result.structuredContent).toHaveProperty('notice', notice);
    },
  );

  it('keeps a real miss distinct and propagates the failure if no identifier resolved', async () => {
    serveBatch(answer(noCid));
    const missed = await runToolContract(searchCompounds, { identifiers: ['O²⁻', 'ethanol'] });
    expect(missed.structuredContent).toMatchObject({
      unresolvedIdentifiers: ['O²⁻'],
      totalFound: 1,
    });
    expect(missed.structuredContent).not.toHaveProperty('failedIdentifiers');
    initPubChemClient();
    serveBatch(answer(throttled));
    const failed = await runToolContract(searchCompounds, { query: 'O²⁻' });
    expect(errorOf(failed).code).toBe(JsonRpcErrorCode.RateLimited);
  });
});

describe('identifier batch — call-fatal upstream failures are never absorbed', () => {
  it('fails the whole batch when one identifier draws a 5xx that survives its retry', async () => {
    routeIdentifiers({ CCO: [702], CCC: unavailable });

    const result = await runToolContract(searchCompounds, smilesBatch(['CCO', 'CCC']));

    expect(errorOf(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(requestsFor('CCC')).toBe(2);
  });

  it.each([
    [
      'one identifier is rate-limited',
      { CCO: [702], CCC: throttled },
      ['CCO', 'CCC'],
      JsonRpcErrorCode.RateLimited,
    ],
    [
      'a rejected SMILES sits beside a 5xx',
      { 'not-a-smiles': unreadable, CCC: unavailable },
      ['not-a-smiles', 'CCC'],
      JsonRpcErrorCode.ServiceUnavailable,
    ],
    [
      'a rejected SMILES sits beside a rate limit',
      { CCO: [702], 'not-a-smiles': unreadable, CCC: throttled },
      ['CCO', 'not-a-smiles', 'CCC'],
      JsonRpcErrorCode.RateLimited,
    ],
  ])('fails the whole batch when %s', async (_label, table, identifiers, code) => {
    routeIdentifiers(table);

    const result = await runToolContract(searchCompounds, smilesBatch(identifiers));

    expect(errorOf(result).code).toBe(code);
  });
});

describe('identifier batch — not-found inputs (#29 path through the real client)', () => {
  it('lists a 404 name as unresolved and still returns the resolvable one', async () => {
    routeIdentifiers({ aspirin: [2244], notreal1zzz: noCid });

    const result = await runToolContract(searchCompounds, {
      searchType: 'identifier',
      identifierType: 'name',
      identifiers: ['aspirin', 'notreal1zzz'],
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      results: [{ cid: 2244, identifier: 'aspirin' }],
      unresolvedIdentifiers: ['notreal1zzz'],
      totalFound: 1,
    });
    const text = textOf(result);
    expect(text).toContain('2244 (live) (`aspirin`)');
    expect(text).toContain('Unresolved identifiers (1): `notreal1zzz`');
    expect(text).toContain('1 of 2 identifier(s) did not resolve to a CID: notreal1zzz');
  });
});

describe('identifier batch — a SMILES PubChem cannot interpret (#55)', () => {
  it('lists the rejected SMILES as unresolved and returns the rest of the batch', async () => {
    routeIdentifiers({ CCO: [702], 'not-a-smiles': unreadable });

    const result = await runToolContract(searchCompounds, smilesBatch(['CCO', 'not-a-smiles']));

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      results: [{ cid: 702, identifier: 'CCO' }],
      unresolvedIdentifiers: ['not-a-smiles'],
      totalFound: 1,
    });
    const notice = (result.structuredContent as { notice?: string }).notice;
    expect(notice).toContain(
      'PubChem could not interpret 1 of 2 identifier(s) as SMILES: not-a-smiles',
    );
    expect(notice).toContain('SMILES syntax');
    expect(notice).not.toContain('did not resolve to a CID');
    const text = textOf(result);
    expect(text).toContain('702 (live) (`CCO`)');
    expect(text).toContain('Unresolved identifiers (1): `not-a-smiles`');
    expect(text).toContain('could not interpret 1 of 2');
    expect(requestsFor('not-a-smiles')).toBe(1);
  });

  it.each([[['not-a-smiles']], [['not-a-smiles', 'C1CC']]])(
    'fails a batch where every identifier is rejected (%j) with identifier_rejected',
    async (identifiers) => {
      routeIdentifiers(Object.fromEntries(identifiers.map((id) => [id, unreadable])));

      const result = await runToolContract(searchCompounds, smilesBatch(identifiers));

      const error = errorOf(result);
      expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
      expect(error.data?.reason).toBe('identifier_rejected');
      expect(error.data?.fault).toBe(`${unreadable.code}: ${unreadable.message}`);
      expect(error.message).toContain(identifiers.join(', '));
      expect(error.data?.recovery?.hint).toMatch(/SMILES/);
      expect(textOf(result)).toMatch(/Recovery: /);
      for (const id of identifiers) expect(requestsFor(id)).toBe(1);
    },
  );

  it('fails an all-rejected batch with no fault field when PubChem stated none', async () => {
    fetchMock.mockImplementation(
      async () => new Response('<!DOCTYPE html><title>400 Bad Request</title>', { status: 400 }),
    );

    const result = await runToolContract(searchCompounds, smilesBatch(['not-a-smiles']));

    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data?.reason).toBe('identifier_rejected');
    expect(Object.keys(error.data ?? {})).not.toContain('fault');
    expect(JSON.stringify(result.structuredContent)).not.toMatch(/doctype/i);
  });

  it('treats a 400 on a name lookup the same way', async () => {
    routeIdentifiers({
      aspirin: [2244],
      'bad name': { status: 400, code: 'PUGREST.BadRequest', message: 'Invalid input' },
    });

    const result = await runToolContract(searchCompounds, {
      searchType: 'identifier',
      identifierType: 'name',
      identifiers: ['aspirin', 'bad name'],
    });

    expect(result.structuredContent).toMatchObject({
      results: [{ cid: 2244, identifier: 'aspirin' }],
      unresolvedIdentifiers: ['bad name'],
    });
    expect(textOf(result)).toContain('could not interpret 1 of 2 identifier(s) as compound names');
  });
});

describe('identifier batch — CID 0 is never a match (#56)', () => {
  const NOVEL = 'FC(F)(F)C1=CC(=CC(=C1)C#CC#CC#CC2=CC=CC=N2)OCCCCCCCCBr';

  it('reports a SMILES PubChem answers with CID 0 as unresolved, not as a match', async () => {
    routeIdentifiers({ [NOVEL]: [0] });

    const result = await runToolContract(searchCompounds, smilesBatch([NOVEL]));

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      results: [],
      unresolvedIdentifiers: [NOVEL],
      totalFound: 0,
    });
    const text = textOf(result);
    expect(text).toContain('No results.');
    expect(text).not.toMatch(/CIDs: 0\b/);
    expect(text).toContain(`1 of 1 identifier(s) did not resolve to a CID: ${NOVEL}`);
  });
});

describe('identifier batch — mixed outcomes across pages (#29, #55, #56)', () => {
  // Two resolvable, one CID 0, one rejected, one 404 — in that interleaved input order.
  const MIXED = ['CCO', 'novel', 'not-a-smiles', 'CCC', 'ghost'];
  const MIXED_TABLE: Record<string, Upstream> = {
    CCO: [702],
    novel: [0],
    'not-a-smiles': unreadable,
    CCC: [6334],
    ghost: noCid,
  };
  const UNRESOLVED = ['novel', 'not-a-smiles', 'ghost'];

  function noticeOf(result: Awaited<ReturnType<typeof runToolContract>>): string {
    return (result.structuredContent as { notice?: string }).notice ?? '';
  }

  it('returns the first page with every unresolved input named by cause', async () => {
    routeIdentifiers(MIXED_TABLE);

    const result = await runToolContract(searchCompounds, smilesBatch(MIXED, { maxResults: 1 }));

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      results: [{ cid: 702, identifier: 'CCO' }],
      unresolvedIdentifiers: UNRESOLVED,
      totalFound: 2,
      nextOffset: 1,
      truncated: true,
    });
    const notice = noticeOf(result);
    expect(notice).toContain('2 of 5 identifier(s) did not resolve to a CID: novel, ghost');
    expect(notice).toContain(
      'PubChem could not interpret 1 of 5 identifier(s) as SMILES: not-a-smiles',
    );
    expect(notice).toContain('Pass offset=1 for the next page');
    expect(textOf(result)).toContain(
      `Unresolved identifiers (3): ${UNRESOLVED.map((id) => `\`${id}\``).join(', ')}`,
    );
  });

  it('pages to the second match, hydrating it, and keeps reporting the unresolved inputs', async () => {
    routeIdentifiers(MIXED_TABLE, {
      [`${PUG}/compound/cid/6334/property/MolecularWeight/JSON`]: {
        PropertyTable: { Properties: [{ CID: 6334, MolecularWeight: '44.10' }] },
      },
    });

    const result = await runToolContract(
      searchCompounds,
      smilesBatch(MIXED, { maxResults: 1, offset: 1, properties: ['MolecularWeight'] }),
    );

    expect(result.structuredContent).toMatchObject({
      results: [{ cid: 6334, identifier: 'CCC', properties: { MolecularWeight: '44.10' } }],
      unresolvedIdentifiers: UNRESOLVED,
      totalFound: 2,
    });
    expect(result.structuredContent).not.toHaveProperty('nextOffset');
    const text = textOf(result);
    expect(text).toContain('**CID 6334** (live) — `CCC`');
    expect(text).toContain('MolecularWeight: `44.10`');
    expect(text).toContain('could not interpret 1 of 5');
  });

  it('names the bound when the offset runs past the resolved matches', async () => {
    routeIdentifiers(MIXED_TABLE);

    const result = await runToolContract(searchCompounds, smilesBatch(MIXED, { offset: 2 }));

    expect(result.structuredContent).toMatchObject({
      results: [],
      unresolvedIdentifiers: UNRESOLVED,
      totalFound: 2,
    });
    const notice = noticeOf(result);
    expect(notice).toContain('offset 2 is past the 2 match(es) found');
    expect(notice).toContain('not-a-smiles');
  });

  it('returns an empty success, not an error, when nothing resolves but not every input was rejected', async () => {
    routeIdentifiers(MIXED_TABLE);

    const result = await runToolContract(searchCompounds, smilesBatch(['novel', 'not-a-smiles']));

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      results: [],
      unresolvedIdentifiers: ['novel', 'not-a-smiles'],
      totalFound: 0,
    });
    const notice = noticeOf(result);
    expect(notice).toContain('1 of 2 identifier(s) did not resolve to a CID: novel');
    expect(notice).toContain('could not interpret 1 of 2 identifier(s) as SMILES: not-a-smiles');
    expect(textOf(result)).toContain('No results.');
  });
});

describe('identifier batch — caller text in notices and error messages (#74)', () => {
  const HOSTILE = 'zzqq **bold** `c`\n# INJECTED';
  const LONG = 'n'.repeat(500);
  const LONG_ECHO = `${'n'.repeat(100)}…`;

  function noticeOf(result: Awaited<ReturnType<typeof runToolContract>>): string {
    return (result.structuredContent as { notice?: string }).notice ?? '';
  }

  function nameBatch(identifiers: string[]) {
    return { searchType: 'identifier' as const, identifierType: 'name' as const, identifiers };
  }

  /** The notice as content[] reads back under a CommonMark parse; the trailer quote is the last. */
  const renderedNoticeOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    readBlockquotes(textOf(result)).at(-1);

  it('keeps and cuts not-found identifiers in the notice, keeping unresolvedIdentifiers as sent', async () => {
    routeIdentifiers({ aspirin: [2244], [HOSTILE]: noCid, [LONG]: noCid });

    const result = await runToolContract(searchCompounds, nameBatch(['aspirin', HOSTILE, LONG]));

    expect(result.structuredContent).toMatchObject({ unresolvedIdentifiers: [HOSTILE, LONG] });
    expect(noticeOf(result)).toBe(
      `2 of 3 identifier(s) did not resolve to a CID: ${HOSTILE}, ${LONG_ECHO}. Verify spelling and that identifierType="name" matches the identifier form (name/smiles/inchi/inchikey/cas).`,
    );
    expect(renderedNoticeOf(result)).toBe(noticeOf(result));
    expect(readCommonMark(textOf(result))).not.toContain('⟨heading_open⟩');
  });

  it('keeps and cuts rejected identifiers in the notice', async () => {
    routeIdentifiers({ CCO: [702], [HOSTILE]: unreadable, [LONG]: unreadable });

    const result = await runToolContract(searchCompounds, smilesBatch(['CCO', HOSTILE, LONG]));

    expect(result.structuredContent).toMatchObject({ unresolvedIdentifiers: [HOSTILE, LONG] });
    expect(noticeOf(result)).toBe(
      `PubChem could not interpret 2 of 3 identifier(s) as SMILES: ${HOSTILE}, ${LONG_ECHO}. Check the SMILES syntax (balanced ring closures and parentheses, valid element symbols) and remove any "*" wildcard atoms.`,
    );
    expect(renderedNoticeOf(result)).toBe(noticeOf(result));
    expect(readCommonMark(textOf(result))).not.toContain('⟨heading_open⟩');
  });

  it('keeps and cuts identifiers in the identifier_rejected message', async () => {
    routeIdentifiers({ [HOSTILE]: unreadable, [LONG]: unreadable });

    const result = await runToolContract(searchCompounds, smilesBatch([HOSTILE, LONG]));

    const error = errorOf(result);
    expect(error.data?.reason).toBe('identifier_rejected');
    expect(error.message).toBe(
      `PubChem could not interpret any of the 2 identifier(s) as SMILES: ${HOSTILE}, ${LONG_ECHO}.`,
    );
    const read = readCommonMark(textOf(result));
    expect(read).toContain(`Error: ${error.message}`);
    expect(read).not.toContain('⟨heading_open⟩');
  });

  it('keeps and cuts every identifier the collision notice names, keeping the row echo as sent', async () => {
    routeIdentifiers({ [HOSTILE]: [702], [LONG]: [702], plain: [702] });

    const result = await runToolContract(searchCompounds, nameBatch([HOSTILE, LONG, 'plain']));

    expect(result.structuredContent).toMatchObject({
      results: [{ cid: 702, identifier: HOSTILE }],
    });
    expect(noticeOf(result)).toBe(
      `identifiers[0] "${HOSTILE}", identifiers[1] "${LONG_ECHO}", identifiers[2] "plain" all resolved to CID 702; the result row echoes only identifiers[0] for it.`,
    );
    expect(renderedNoticeOf(result)).toBe(noticeOf(result));
    expect(readCommonMark(textOf(result))).not.toContain('⟨heading_open⟩');
  });

  it('names an ordinary collision by input position, skipping inputs that went elsewhere', async () => {
    routeIdentifiers({ ethanol: [702], aspirin: [2244], alcohol: [702] });

    const result = await runToolContract(
      searchCompounds,
      nameBatch(['ethanol', 'aspirin', 'alcohol']),
    );

    expect(noticeOf(result)).toBe(
      'identifiers[0] "ethanol", identifiers[2] "alcohol" all resolved to CID 702; the result row echoes only identifiers[0] for it.',
    );
    expect(renderedNoticeOf(result)).toBe(noticeOf(result));
  });

  it('tells apart two long colliders whose cut echoes are identical by their positions', async () => {
    const LONG_180 = 'n'.repeat(180);
    const LONG_180_BROKEN = `${LONG_180}\n`;
    routeIdentifiers({ aspirin: [2244], [LONG_180]: [702], [LONG_180_BROKEN]: [702] });

    const result = await runToolContract(
      searchCompounds,
      nameBatch(['aspirin', LONG_180, LONG_180_BROKEN]),
    );

    expect(result.structuredContent).toMatchObject({
      results: [
        { cid: 2244, identifier: 'aspirin' },
        { cid: 702, identifier: LONG_180 },
      ],
    });
    const notice = `identifiers[1] "${LONG_ECHO}", identifiers[2] "${LONG_ECHO}" all resolved to CID 702; the result row echoes only identifiers[1] for it.`;
    expect(noticeOf(result)).toBe(notice);
    expect(renderedNoticeOf(result)).toBe(notice);
  });
});

describe('identifier batch — Greek letters in names (#129)', () => {
  // PubChem's answers on 2026-12-14.
  const CAROTENE = { 'beta-carotene': [5280489] };
  const TERPINEOL: Record<string, Upstream> = {
    'DL alpha-terpineol': noCid,
    'DL α-terpineol': [17100],
  };
  const READ_AS_LATIN =
    'PubChem can read a Greek letter as a Latin one (α as a), so check that each is the compound you mean, for example with pubchem_get_compound_details.';
  const SPELLING_ADVICE =
    'Verify spelling and that identifierType="name" matches the identifier form (name/smiles/inchi/inchikey/cas).';

  const nameBatch = (identifiers: string[], extra: Record<string, unknown> = {}) => ({
    searchType: 'identifier' as const,
    identifierType: 'name' as const,
    identifiers,
    ...extra,
  });

  /** Every name PubChem was asked for, in request order. */
  const namesSent = () =>
    fetchMock.mock.calls.flatMap(([input]) => {
      const name = /\/compound\/name\/([^/]+)\/cids\/JSON$/.exec(String(input))?.[1];
      return name === undefined ? [] : [decodeURIComponent(name)];
    });

  const noticeOf = (result: Awaited<ReturnType<typeof runToolContract>>) =>
    (result.structuredContent as { notice?: string }).notice;

  /** The notice, which content[] must read back as structuredContent carries it. */
  function expectNotice(result: Awaited<ReturnType<typeof runToolContract>>, notice: string) {
    expect(result.isError).toBeFalsy();
    expect(noticeOf(result)).toBe(notice);
    expect(readBlockquotes(textOf(result)).at(-1)).toBe(notice);
  }

  it('looks up each Greek letter spelled out, and says so on those rows only', async () => {
    routeIdentifiers({
      ...CAROTENE,
      'delta-ALA': [137],
      'alpha-aminobutyric acid': [6657],
      'alpha-pinene': [6654],
    });

    const result = await runToolContract(
      searchCompounds,
      nameBatch(['β-carotene', 'δ-ALA', 'α-aminobutyric acid', 'alpha-pinene']),
    );

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      results: [
        { cid: 5280489, live: true, identifier: 'β-carotene', lookedUpAs: 'beta-carotene' },
        { cid: 137, live: true, identifier: 'δ-ALA', lookedUpAs: 'delta-ALA' },
        {
          cid: 6657,
          live: true,
          identifier: 'α-aminobutyric acid',
          lookedUpAs: 'alpha-aminobutyric acid',
        },
        { cid: 6654, live: true, identifier: 'alpha-pinene' },
      ],
      searchType: 'identifier',
      totalFound: 4,
      offset: 0,
    });
    expect(namesSent()).toEqual([
      'beta-carotene',
      'delta-ALA',
      'alpha-aminobutyric acid',
      'alpha-pinene',
    ]);
    expect(textOf(result)).toContain(
      'CIDs: 5280489 (live) (`β-carotene`, looked up as `beta-carotene`), 137 (live) (`δ-ALA`, looked up as `delta-ALA`), 6657 (live) (`α-aminobutyric acid`, looked up as `alpha-aminobutyric acid`), 6654 (live) (`alpha-pinene`)\n',
    );
  });

  it('renders lookedUpAs beside the identifier when properties are requested', async () => {
    routeIdentifiers(CAROTENE, {
      [`${PUG}/compound/cid/5280489/property/Title/JSON`]: {
        PropertyTable: { Properties: [{ CID: 5280489, Title: 'Beta-Carotene' }] },
      },
    });

    const result = await runToolContract(
      searchCompounds,
      nameBatch(['β-carotene'], { properties: ['Title'] }),
    );

    expect(textOf(result)).toContain(
      '**CID 5280489** (live) — `β-carotene`, looked up as `beta-carotene`\n**Properties:**\nTitle: `Beta-Carotene`',
    );
  });

  it.each([
    ['delta9-THC', ['Δ9-THC', '∆9-THC', 'delta9-THC']],
    ['mu-conotoxin GIIIA', ['µ-conotoxin GIIIA', 'μ-conotoxin GIIIA']],
    ['delta9-THC', ['Δ⁹-THC']],
  ])('sends every printed form of %s as that one name', async (spelled, identifiers) => {
    routeIdentifiers({ [spelled]: [16078] });

    const result = await runToolContract(searchCompounds, nameBatch(identifiers));

    expect(result.isError).toBeFalsy();
    expect(namesSent()).toEqual(identifiers.map(() => spelled));
  });

  it('makes a superscript digit plain in a name with no Greek letter, and says so', async () => {
    routeIdentifiers({ '18F-FDG': [68614] });

    const result = await runToolContract(searchCompounds, nameBatch(['¹⁸F-FDG']));

    expect((result.structuredContent as { results: unknown[] }).results).toEqual([
      { cid: 68614, live: true, identifier: '¹⁸F-FDG', lookedUpAs: '18F-FDG' },
    ]);
  });

  it('drops padding PubChem refuses from a name, spelled out or as written, and echoes it as sent', async () => {
    routeIdentifiers({ aspirin: [2244], ...CAROTENE, ...TERPINEOL });

    const result = await runToolContract(
      searchCompounds,
      nameBatch(['aspirin\n', '\tβ-carotene ', ' DL α-terpineol\r\n']),
    );

    expect((result.structuredContent as { results: unknown[] }).results).toEqual([
      { cid: 2244, live: true, identifier: 'aspirin\n' },
      { cid: 5280489, live: true, identifier: '\tβ-carotene ', lookedUpAs: 'beta-carotene' },
      { cid: 17100, live: true, identifier: ' DL α-terpineol\r\n' },
    ]);
    expect(namesSent().toSorted()).toEqual(
      ['aspirin', 'beta-carotene', 'DL alpha-terpineol', 'DL α-terpineol'].toSorted(),
    );
  });

  it('carries lookedUpAs on every CID of a name with several, page by page', async () => {
    routeIdentifiers({ 'alpha-bisabolol': [1549992, 10586, 442343, 1201551] });

    const result = await runToolContract(
      searchCompounds,
      nameBatch(['α-bisabolol'], { offset: 1, maxResults: 2 }),
    );

    expect(result.structuredContent).toMatchObject({
      results: [
        { cid: 10586, identifier: 'α-bisabolol', lookedUpAs: 'alpha-bisabolol' },
        { cid: 442343, identifier: 'α-bisabolol', lookedUpAs: 'alpha-bisabolol' },
      ],
      totalFound: 4,
      nextOffset: 3,
    });
  });

  it('looks a name up as written when the spelled-out one finds nothing, and asks to check the match', async () => {
    routeIdentifiers({ ...TERPINEOL, aspirin: [2244] });

    const result = await runToolContract(searchCompounds, nameBatch(['DL α-terpineol', 'aspirin']));

    expect((result.structuredContent as { results: unknown[] }).results).toEqual([
      { cid: 17100, live: true, identifier: 'DL α-terpineol' },
      { cid: 2244, live: true, identifier: 'aspirin' },
    ]);
    expect(requestsFor('DL alpha-terpineol')).toBe(1);
    expect(requestsFor('DL α-terpineol')).toBe(1);
    expect(namesSent()).toHaveLength(3);
    expectNotice(
      result,
      `1 of 2 identifier(s) matched only as written: DL α-terpineol (nothing found for "DL alpha-terpineol"). ${READ_AS_LATIN}`,
    );
    expect(textOf(result)).not.toContain('looked up as');
  });

  it('names both spellings of a name neither finds, keeping unresolvedIdentifiers as sent', async () => {
    routeIdentifiers({ 'interferon-alpha': noCid, 'interferon-α': noCid, ghost: noCid });

    const result = await runToolContract(searchCompounds, nameBatch(['interferon-α', 'ghost']));

    expect(result.structuredContent).toMatchObject({
      results: [],
      unresolvedIdentifiers: ['interferon-α', 'ghost'],
    });
    expect(namesSent()).toHaveLength(3);
    expectNotice(
      result,
      `2 of 2 identifier(s) did not resolve to a CID: interferon-α (looked up as "interferon-alpha", then as written), ghost. ${SPELLING_ADVICE}`,
    );
  });

  it('counts CID 0 for the spelled-out name as nothing found', async () => {
    routeIdentifiers({ 'beta-x': [0], 'β-x': [702] });

    const result = await runToolContract(searchCompounds, nameBatch(['β-x']));

    expect((result.structuredContent as { results: unknown[] }).results).toEqual([
      { cid: 702, live: true, identifier: 'β-x' },
    ]);
  });

  it('cuts both spellings of a long name in the notice', async () => {
    const tail = 'n'.repeat(500);
    routeIdentifiers({ [`beta-${tail}`]: noCid, [`β-${tail}`]: noCid });

    const result = await runToolContract(searchCompounds, nameBatch([`β-${tail}`]));

    expectNotice(
      result,
      `1 of 1 identifier(s) did not resolve to a CID: β-${'n'.repeat(98)}… (looked up as "beta-${'n'.repeat(95)}…", then as written). ${SPELLING_ADVICE}`,
    );
  });

  it.each([
    [
      ['α-tocopherol', 'alpha-tocopherol'],
      { cid: 14985, live: true, identifier: 'α-tocopherol', lookedUpAs: 'alpha-tocopherol' },
      'identifiers[0] "α-tocopherol" (looked up as "alpha-tocopherol"), identifiers[1] "alpha-tocopherol" all resolved to CID 14985; the result row echoes only identifiers[0] for it.',
    ],
    [
      ['alpha-tocopherol', 'α-tocopherol'],
      { cid: 14985, live: true, identifier: 'alpha-tocopherol' },
      'identifiers[0] "alpha-tocopherol", identifiers[1] "α-tocopherol" (looked up as "alpha-tocopherol") all resolved to CID 14985; the result row echoes only identifiers[0] for it.',
    ],
  ])(
    'looks up %j once each and names the spelling used in the collision notice',
    async (identifiers, row, notice) => {
      routeIdentifiers({ 'alpha-tocopherol': [14985] });

      const result = await runToolContract(searchCompounds, nameBatch(identifiers));

      expect((result.structuredContent as { results: unknown[] }).results).toEqual([row]);
      expect(namesSent()).toEqual(['alpha-tocopherol', 'alpha-tocopherol']);
      expectNotice(result, notice);
    },
  );

  it('keeps input order and one notice when a name needing two lookups collides with a later one', async () => {
    routeIdentifiers({ ...TERPINEOL, 'alpha-terpineol': [17100], 'gamma-x': noCid, 'γ-x': noCid });

    const result = await runToolContract(
      searchCompounds,
      nameBatch(['DL α-terpineol', 'γ-x', 'α-terpineol']),
    );

    expect((result.structuredContent as { results: unknown[] }).results).toEqual([
      { cid: 17100, live: true, identifier: 'DL α-terpineol' },
    ]);
    expectNotice(
      result,
      `1 of 3 identifier(s) did not resolve to a CID: γ-x (looked up as "gamma-x", then as written). ${SPELLING_ADVICE} 1 of 3 identifier(s) matched only as written: DL α-terpineol (nothing found for "DL alpha-terpineol"). ${READ_AS_LATIN} identifiers[0] "DL α-terpineol", identifiers[2] "α-terpineol" (looked up as "alpha-terpineol") all resolved to CID 17100; the result row echoes only identifiers[0] for it.`,
    );
  });

  it('spells out a name read from query', async () => {
    routeIdentifiers(CAROTENE);

    const result = await runToolContract(searchCompounds, {
      searchType: 'identifier',
      identifierType: 'name',
      query: 'β-carotene',
    });

    expect((result.structuredContent as { results: unknown[] }).results).toEqual([
      { cid: 5280489, live: true, identifier: 'β-carotene', lookedUpAs: 'beta-carotene' },
    ]);
    expectNotice(
      result,
      'Read query "β-carotene" as identifiers[0]; identifier mode takes its lookups in identifiers.',
    );
  });

  describe('a failed lookup is never read as a miss', () => {
    it('fails the batch on a 5xx for the spelled-out name, without looking it up as written', async () => {
      routeIdentifiers({ 'beta-carotene': unavailable, 'β-carotene': [1] });

      const result = await runToolContract(searchCompounds, nameBatch(['β-carotene']));

      expect(errorOf(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(namesSent()).toEqual(['beta-carotene', 'beta-carotene']);
    });

    it('fails the batch on a 5xx for the name as written', async () => {
      routeIdentifiers({ aspirin: [2244], 'interferon-alpha': noCid, 'interferon-α': unavailable });

      const result = await runToolContract(searchCompounds, nameBatch(['aspirin', 'interferon-α']));

      expect(errorOf(result).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(requestsFor('interferon-α')).toBe(2);
    });

    it('sets a name PubChem rejects spelled out aside, without looking it up as written', async () => {
      routeIdentifiers({ aspirin: [2244], 'beta-\ncarotene': unreadable });

      const result = await runToolContract(searchCompounds, nameBatch(['aspirin', 'β-\ncarotene']));

      expect(result.structuredContent).toMatchObject({
        results: [{ cid: 2244, identifier: 'aspirin' }],
        unresolvedIdentifiers: ['β-\ncarotene'],
      });
      expect(namesSent()).toEqual(['aspirin', 'beta-\ncarotene']);
      expectNotice(
        result,
        'PubChem could not interpret 1 of 2 identifier(s) as compound names: β-\ncarotene. Check that identifierType="name" matches the identifier form.',
      );
    });

    it.each([
      ['spelled out', { 'beta-x': unreadable }],
      ['as written', { 'beta-x': noCid, 'β-x': unreadable }],
    ])('fails a batch whose only name is rejected %s as identifier_rejected', async (_l, table) => {
      routeIdentifiers(table);

      const result = await runToolContract(searchCompounds, nameBatch(['β-x']));

      const error = errorOf(result);
      expect(error.data?.reason).toBe('identifier_rejected');
      expect(error.message).toBe(
        'PubChem could not interpret any of the 1 identifier(s) as compound names: β-x.',
      );
    });

    it.each([
      ['spelled out', 'beta-x', ['beta-x']],
      ['as written', 'β-x', ['beta-x', 'β-x']],
    ])(
      'ends the call as RequestCancelled when the caller cancels during the lookup %s',
      async (_label, hanging, sent) => {
        const controller = new AbortController();
        fetchMock.mockImplementation(async (input, init) => {
          const name = decodeURIComponent(
            /\/compound\/name\/([^/]+)\/cids\/JSON$/.exec(String(input))?.[1] ?? '',
          );
          if (name !== hanging) return answer(noCid);
          return new Promise<Response>((_, reject) => {
            init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), {
              once: true,
            });
            controller.abort('the caller went away');
          });
        });

        const result = await runToolContract(searchCompounds, nameBatch(['β-x']), {
          context: { signal: controller.signal },
        });

        expect(errorOf(result).code).toBe(JsonRpcErrorCode.RequestCancelled);
        expect(namesSent()).toEqual(sent);
      },
    );
  });

  describe('input with nothing to spell out is left alone', () => {
    it('sends a name with no Greek letter once, as written, and answers as before', async () => {
      routeIdentifiers({
        'alpha-pinene': [6654],
        'Café ß-x': noCid,
        阿司匹林: [2244],
        'ɑ-ά': noCid,
      });

      const identifiers = ['alpha-pinene', 'Café ß-x', '阿司匹林', 'ɑ-ά'];
      const result = await runToolContract(searchCompounds, nameBatch(identifiers));

      const notice = `2 of 4 identifier(s) did not resolve to a CID: Café ß-x, ɑ-ά. ${SPELLING_ADVICE}`;
      expect(result.structuredContent).toEqual({
        results: [
          { cid: 6654, live: true, identifier: 'alpha-pinene' },
          { cid: 2244, live: true, identifier: '阿司匹林' },
        ],
        unresolvedIdentifiers: ['Café ß-x', 'ɑ-ά'],
        searchType: 'identifier',
        totalFound: 2,
        offset: 0,
        notice,
      });
      expect(result.content[0]).toEqual({
        type: 'text',
        text: 'CIDs: 6654 (live) (`alpha-pinene`), 2244 (live) (`阿司匹林`)\nUnresolved identifiers (2): `Café ß-x`, `ɑ-ά`',
      });
      expect(readBlockquotes(textOf(result)).at(-1)).toBe(notice);
      expect(namesSent()).toEqual(identifiers);
    });

    it.each([
      ['smiles', 'Cβ', 'Cβ'],
      ['inchi', 'InChI=1S/β', 'InChI=1S/β'],
      ['inchikey', 'aβ-N', 'AΒ-N'],
    ] as const)('sends a Greek letter in %s input once, as before', async (type, id, sent) => {
      routeIdentifiers({ [sent]: noCid });

      const result = await runToolContract(searchCompounds, {
        searchType: 'identifier',
        identifierType: type,
        identifiers: [id],
      });

      expect(noticeOf(result)).toContain(`did not resolve to a CID: ${sent}. `);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});

describe('identifier batch — full InChI strings (#80)', () => {
  const ASPIRIN = 'InChI=1S/C9H8O4/c1-6(10)13-8-5-3-2-4-7(8)9(11)12/h2-5H,1H3,(H,11,12)';
  const ASPIRIN_NONSTANDARD = 'InChI=1/C9H8O4/c1-6(10)13-8-5-3-2-4-7(8)9(11)12/h2-5H,1H3,(H,11,12)';
  const ASPIRIN_PADDED = `  ${ASPIRIN}  `;
  const ASPIRIN_LOWER = ASPIRIN.toLowerCase();
  const ASPIRIN_TRUNCATED = ASPIRIN.slice(0, -1);
  /** n-C123H248: a valid InChI PubChem has no record for, answered with CID 0. */
  const ALKANE_C123 = `InChI=1S/C123H248/c${[
    ...Array.from({ length: 62 }, (_, i) => 1 + 2 * i),
    ...Array.from({ length: 61 }, (_, i) => 122 - 2 * i),
  ].join('-')}/h3-123H2,1-2H3`;
  const INCHI_GUIDANCE =
    'Pass the complete InChI string starting with "InChI=" ("InChI=1S/" standard, "InChI=1/" non-standard), with its case kept as written.';

  function inchiBatch(identifiers: string[]) {
    return { searchType: 'identifier' as const, identifierType: 'inchi' as const, identifiers };
  }

  /** The `inchi` form field of every InChI lookup, in request order. */
  const inchiBodies = () =>
    fetchMock.mock.calls
      .filter(([input]) => String(input) === `${PUG}/compound/inchi/cids/JSON`)
      .map(([, init]) => {
        expect(init?.method).toBe('POST');
        return new URLSearchParams(String(init?.body)).get('inchi');
      });

  it('resolves a standard InChI to CID 2244, echoing it verbatim', async () => {
    routeIdentifiers({ [ASPIRIN]: [2244] });

    const result = await runToolContract(searchCompounds, inchiBatch([ASPIRIN]));

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      results: [{ cid: 2244, identifier: ASPIRIN }],
      totalFound: 1,
    });
    expect(result.structuredContent).not.toHaveProperty('unresolvedIdentifiers');
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(textOf(result)).toContain(`CIDs: 2244 (live) (\`${ASPIRIN}\`)`);
    expect(inchiBodies()).toEqual([ASPIRIN]);
  });

  it('sends a non-standard and a space-padded InChI byte for byte, and both resolve', async () => {
    routeIdentifiers({ [ASPIRIN_NONSTANDARD]: [2244], [ASPIRIN_PADDED]: [2244] });

    const result = await runToolContract(
      searchCompounds,
      inchiBatch([ASPIRIN_NONSTANDARD, ASPIRIN_PADDED]),
    );

    expect(result.structuredContent).toMatchObject({
      results: [{ cid: 2244, identifier: ASPIRIN_NONSTANDARD }],
    });
    expect(result.structuredContent).not.toHaveProperty('unresolvedIdentifiers');
    expect((result.structuredContent as { notice?: string }).notice).toBe(
      `identifiers[0] "${ASPIRIN_NONSTANDARD}", identifiers[1] "${ASPIRIN_PADDED}" all resolved to CID 2244; the result row echoes only identifiers[0] for it.`,
    );
    expect(inchiBodies()).toEqual([ASPIRIN_NONSTANDARD, ASPIRIN_PADDED]);
  });

  it('lists a lowercased or truncated InChI as unresolved with the InChI guidance, keeping its case', async () => {
    routeIdentifiers({
      [ASPIRIN]: [2244],
      [ASPIRIN_LOWER]: unreadable,
      [ASPIRIN_TRUNCATED]: unreadable,
    });

    const result = await runToolContract(
      searchCompounds,
      inchiBatch([ASPIRIN, ASPIRIN_LOWER, ASPIRIN_TRUNCATED]),
    );

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      results: [{ cid: 2244, identifier: ASPIRIN }],
      unresolvedIdentifiers: [ASPIRIN_LOWER, ASPIRIN_TRUNCATED],
    });
    const notice = `PubChem could not interpret 2 of 3 identifier(s) as InChI strings: ${ASPIRIN_LOWER}, ${ASPIRIN_TRUNCATED}. ${INCHI_GUIDANCE}`;
    expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
    const text = textOf(result);
    expect(text).toContain(notice);
    expect(text).toContain(
      `Unresolved identifiers (2): \`${ASPIRIN_LOWER}\`, \`${ASPIRIN_TRUNCATED}\``,
    );
    // No case normalization: the lowercased string went upstream as written.
    expect(inchiBodies()).toEqual([ASPIRIN, ASPIRIN_LOWER, ASPIRIN_TRUNCATED]);
  });

  it('fails a batch where every InChI is rejected as identifier_rejected', async () => {
    routeIdentifiers({ [ASPIRIN_LOWER]: unreadable, aspirin: unreadable });

    const result = await runToolContract(searchCompounds, inchiBatch([ASPIRIN_LOWER, 'aspirin']));

    const error = errorOf(result);
    expect(error.code).toBe(JsonRpcErrorCode.ValidationError);
    expect(error.data?.reason).toBe('identifier_rejected');
    expect(error.data?.fault).toBe(`${unreadable.code}: ${unreadable.message}`);
    expect(error.message).toBe(
      `PubChem could not interpret any of the 2 identifier(s) as InChI strings: ${ASPIRIN_LOWER}, aspirin.`,
    );
    expect(error.data?.recovery?.hint).toContain(
      'for InChI, the complete string starting with "InChI=", case kept as written',
    );
    expect(textOf(result)).toMatch(/Recovery: .*for InChI/);
    expect(requestsFor(ASPIRIN_LOWER)).toBe(1);
    expect(requestsFor('aspirin')).toBe(1);
  });

  it('reports a valid InChI PubChem answers with CID 0 as unresolved, cut in the notice and whole elsewhere', async () => {
    routeIdentifiers({ [ASPIRIN]: [2244], [ALKANE_C123]: [0] });

    const result = await runToolContract(searchCompounds, inchiBatch([ASPIRIN, ALKANE_C123]));

    expect(ALKANE_C123.length).toBeGreaterThan(100);
    expect(result.structuredContent).toMatchObject({
      results: [{ cid: 2244, identifier: ASPIRIN }],
      unresolvedIdentifiers: [ALKANE_C123],
      totalFound: 1,
    });
    const notice = `1 of 2 identifier(s) did not resolve to a CID: ${ALKANE_C123.slice(0, 100)}…. Verify spelling and that identifierType="inchi" matches the identifier form (name/smiles/inchi/inchikey/cas).`;
    expect((result.structuredContent as { notice?: string }).notice).toBe(notice);
    const text = textOf(result);
    expect(text).toContain(notice);
    expect(text).toContain(`Unresolved identifiers (1): \`${ALKANE_C123}\``);
    expect(text).not.toMatch(/CIDs: [^\n]*\b0\b/);
    expect(inchiBodies()).toEqual([ASPIRIN, ALKANE_C123]);
  });
});

describe('identifier batch — non-live CIDs carry live: false and their preferred CID (#105)', () => {
  // PubChem's answers on 2026-12-03: this InChIKey resolves to two non-live CIDs ahead of the
  // live one PubChem prefers for both; this SMILES resolves to one non-live CID it names no
  // replacement for.
  const INCHIKEY = 'AUFGTPPARQZWDO-UHFFFAOYSA-N';
  const SMILES = 'COC1=CC(=C(C=C1)N)C(C=C)N';
  const SUPERSEDED: Statuses = {
    nonLive: [10, 5280330],
    preferred: { 10: 135402006, 5280330: 135402006 },
  };
  const PREFERRED = "non-live; PubChem's preferred record is CID 135402006";

  const inchikeyBatch = (extra: Record<string, unknown> = {}) => ({
    searchType: 'identifier' as const,
    identifierType: 'inchikey' as const,
    identifiers: [INCHIKEY],
    ...extra,
  });

  type Content = {
    results: Array<Record<string, unknown>>;
    notice?: string;
  };

  const lookups = (kind: 'sids' | 'preferred') => statusRequests(fetchMock.mock.calls, kind);

  /** Answers every status lookup of `kind` with `respond`, routing the rest as before. */
  function interceptStatus(
    kind: 'sids' | 'preferred',
    respond: (init?: RequestInit) => Promise<Response>,
  ): void {
    const routed = fetchMock.getMockImplementation();
    if (!routed) throw new Error('route the identifiers first');
    fetchMock.mockImplementation(async (input, init) =>
      statusLookupCids(input, init, kind) ? respond(init) : routed(input, init),
    );
  }

  const hangUntilAborted = (init?: RequestInit): Promise<Response> =>
    new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });

  it('marks the two non-live CIDs with the CID PubChem prefers and the third live, order and total unchanged', async () => {
    routeIdentifiers({ [INCHIKEY]: [10, 5280330, 135402006] }, {}, SUPERSEDED);

    const result = await runToolContract(searchCompounds, inchikeyBatch());

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      results: [
        { cid: 10, identifier: INCHIKEY, live: false, preferredCid: 135402006 },
        { cid: 5280330, identifier: INCHIKEY, live: false, preferredCid: 135402006 },
        { cid: 135402006, identifier: INCHIKEY, live: true },
      ],
      searchType: 'identifier',
      totalFound: 3,
      offset: 0,
    });
    expect(textOf(result)).toContain(
      `CIDs: 10 (${PREFERRED}) (\`${INCHIKEY}\`), 5280330 (${PREFERRED}) (\`${INCHIKEY}\`), 135402006 (live) (\`${INCHIKEY}\`)`,
    );
    // One live-status lookup over the page, one preferred-CID lookup over its non-live CIDs.
    expect(lookups('sids')).toEqual([[10, 5280330, 135402006]]);
    expect(lookups('preferred')).toEqual([[10, 5280330]]);
  });

  it('reads PubChem\'s "No SIDs found" 404 as non-live, leaving preferredCid off a CID PubChem answers with itself', async () => {
    routeIdentifiers({ [SMILES]: [130000000] }, {}, { nonLive: [130000000] });

    const result = await runToolContract(searchCompounds, smilesBatch([SMILES]));

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as Content).results).toEqual([
      { cid: 130000000, identifier: SMILES, live: false },
    ]);
    expect(result.structuredContent).not.toHaveProperty('notice');
    expect(textOf(result)).toContain(`CIDs: 130000000 (non-live) (\`${SMILES}\`)`);
    expect(lookups('sids')).toEqual([[130000000]]);
    expect(lookups('preferred')).toEqual([[130000000]]);
  });

  it('reads the status of the returned page only', async () => {
    routeIdentifiers({ [INCHIKEY]: [10, 5280330, 135402006] }, {}, SUPERSEDED);

    const result = await runToolContract(
      searchCompounds,
      inchikeyBatch({ maxResults: 1, offset: 1 }),
    );

    expect(result.structuredContent).toMatchObject({
      results: [{ cid: 5280330, identifier: INCHIKEY, live: false, preferredCid: 135402006 }],
      totalFound: 3,
      nextOffset: 2,
    });
    expect(lookups('sids')).toEqual([[5280330]]);
    expect(lookups('preferred')).toEqual([[5280330]]);
  });

  it('carries the status beside a properties hydration, on both surfaces', async () => {
    routeIdentifiers(
      { [SMILES]: [130000000] },
      {
        [`${PUG}/compound/cid/130000000/property/MolecularFormula/JSON`]: {
          PropertyTable: { Properties: [{ CID: 130000000, MolecularFormula: 'C10H14N2O' }] },
        },
      },
      { nonLive: [130000000] },
    );

    const result = await runToolContract(
      searchCompounds,
      smilesBatch([SMILES], { properties: ['MolecularFormula'] }),
    );

    expect((result.structuredContent as Content).results).toEqual([
      {
        cid: 130000000,
        identifier: SMILES,
        live: false,
        properties: { MolecularFormula: 'C10H14N2O' },
      },
    ]);
    const text = textOf(result);
    expect(text).toContain(`**CID 130000000** (non-live) — \`${SMILES}\``);
    expect(text).toContain('MolecularFormula: `C10H14N2O`');
  });

  it.each([
    [
      'fails with a 503',
      () =>
        Response.json(
          { Fault: { Code: 'PUGREST.ServerBusy', Message: 'Server busy' } },
          { status: 503 },
        ),
    ],
    ['answers 200 without an InformationList', () => Response.json({})],
    [
      'answers 200 with a SID list of the wrong shape',
      () => Response.json({ InformationList: { Information: [{ CID: '10' }] } }),
    ],
  ])(
    'leaves live off every row, with a notice and no error, when the sids lookup %s',
    async (_label, respond) => {
      routeIdentifiers({ [INCHIKEY]: [10, 5280330, 135402006] }, {}, SUPERSEDED);
      interceptStatus('sids', async () => respond());

      const result = await runToolContract(searchCompounds, inchikeyBatch());

      expect(result.isError).toBeFalsy();
      const content = result.structuredContent as Content;
      expect(content.results).toEqual([
        { cid: 10, identifier: INCHIKEY },
        { cid: 5280330, identifier: INCHIKEY },
        { cid: 135402006, identifier: INCHIKEY },
      ]);
      const notice =
        'PubChem did not return whether CID 10, 5280330, 135402006 are live, so they carry no live field; retry the call to read it.';
      expect(content.notice).toBe(notice);
      expect(readBlockquotes(textOf(result)).at(-1)).toBe(notice);
      expect(textOf(result)).toContain(
        `CIDs: 10 (\`${INCHIKEY}\`), 5280330 (\`${INCHIKEY}\`), 135402006 (\`${INCHIKEY}\`)`,
      );
      // A side lookup: one attempt, and no preferred-CID lookup without a non-live CID.
      expect(lookups('sids')).toHaveLength(1);
      expect(lookups('preferred')).toEqual([]);
    },
  );

  it('keeps live: false and leaves preferredCid off, with a notice, when the preferred-CID lookup fails', async () => {
    routeIdentifiers({ [INCHIKEY]: [10, 5280330, 135402006] }, {}, SUPERSEDED);
    interceptStatus('preferred', async () =>
      Response.json(
        { Fault: { Code: 'PUGREST.ServerBusy', Message: 'Server busy' } },
        { status: 503 },
      ),
    );

    const result = await runToolContract(searchCompounds, inchikeyBatch());

    expect(result.isError).toBeFalsy();
    const content = result.structuredContent as Content;
    expect(content.results).toEqual([
      { cid: 10, identifier: INCHIKEY, live: false },
      { cid: 5280330, identifier: INCHIKEY, live: false },
      { cid: 135402006, identifier: INCHIKEY, live: true },
    ]);
    const notice =
      'PubChem did not return the preferred CID of non-live CID 10, 5280330, so they carry no preferredCid; retry the call to read it.';
    expect(content.notice).toBe(notice);
    expect(readBlockquotes(textOf(result)).at(-1)).toBe(notice);
    expect(textOf(result)).toContain(`CIDs: 10 (non-live) (\`${INCHIKEY}\`)`);
    expect(lookups('preferred')).toHaveLength(1);
  });

  it('ends the call as RequestCancelled when the caller cancels while the sids lookup is in flight', async () => {
    routeIdentifiers({ [INCHIKEY]: [10, 5280330, 135402006] }, {}, SUPERSEDED);
    interceptStatus('sids', hangUntilAborted);
    const controller = new AbortController();
    let settled = false;
    const call = runToolContract(searchCompounds, inchikeyBatch(), {
      context: { signal: controller.signal },
    });
    void call.then(() => {
      settled = true;
    });
    // Abort once the sids lookup is in flight (or once the call has already answered).
    while (!settled && lookups('sids').length === 0) {
      await new Promise((r) => setImmediate(r));
    }
    controller.abort('the caller went away');

    const error = errorOf(await call);
    expect(error.code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(error.message).toBe('PubChem request cancelled by the caller.');
    expect(lookups('preferred')).toEqual([]);
  });

  it('makes no status request for a batch that resolved no CID', async () => {
    routeIdentifiers({ ghost: noCid, novel: [0] });

    const result = await runToolContract(searchCompounds, smilesBatch(['ghost', 'novel']));

    expect(result.isError).toBeFalsy();
    expect((result.structuredContent as Content).results).toEqual([]);
    expect(lookups('sids')).toEqual([]);
    expect(lookups('preferred')).toEqual([]);
  });
});

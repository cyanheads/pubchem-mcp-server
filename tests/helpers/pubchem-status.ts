/**
 * @fileoverview A fake of PubChem's two compound-status lookups (#105) for tests that run the
 * real PubChemClient against a stubbed `fetch`: `/compound/cid/{cids}/sids` and
 * `/compound/cid/{cids}/cids?cids_type=preferred`, GET or POST, answered the way PUG REST answered
 * them live (2026-12-03).
 * @module tests/helpers/pubchem-status
 */

/** The statuses a test names. Every CID it does not name non-live is live. */
export interface Statuses {
  /** CIDs PubChem lists with no SID: no live substance links to them any more. */
  nonLive?: readonly number[];
  /** The CID PubChem prefers in place of a non-live CID; any other CID answers itself. */
  preferred?: Readonly<Record<number, number>>;
}

/** The CIDs of a batched request on `operation`: in the path for a GET, the `cid` form field for
 * a POST; undefined for any other request. */
export function batchCids(
  url: URL,
  init: RequestInit | undefined,
  operation: 'sids' | 'cids',
): number[] | undefined {
  const get = new RegExp(`^/rest/pug/compound/cid/([\\d,]+)/${operation}/JSON$`).exec(url.pathname);
  if (get) return get[1]!.split(',').map(Number);
  if (url.pathname !== `/rest/pug/compound/cid/${operation}/JSON`) return;
  return (new URLSearchParams(String(init?.body)).get('cid') ?? '').split(',').map(Number);
}

/** The CIDs of a status lookup of `kind` — a sids request, or a preferred-CID request — or
 * undefined for any other request. */
export function statusLookupCids(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  kind: 'sids' | 'preferred',
): number[] | undefined {
  const url = new URL(String(input));
  if (url.origin !== 'https://pubchem.ncbi.nlm.nih.gov') return;
  if (kind === 'sids') return batchCids(url, init, 'sids');
  return url.searchParams.get('cids_type') === 'preferred'
    ? batchCids(url, init, 'cids')
    : undefined;
}

/** True for a status lookup: a sids request, or a preferred-CID request. */
export function isStatusLookup(input: Parameters<typeof fetch>[0], init?: RequestInit): boolean {
  return (
    statusLookupCids(input, init, 'sids') !== undefined ||
    statusLookupCids(input, init, 'preferred') !== undefined
  );
}

/** The CIDs each status lookup of `kind` among `calls` (a fetch mock's calls) carried, in
 * request order. */
export function statusRequests(
  calls: ReadonlyArray<Parameters<typeof fetch>>,
  kind: 'sids' | 'preferred',
): number[][] {
  return calls.flatMap(([input, init]) => {
    const cids = statusLookupCids(input, init, kind);
    return cids ? [cids] : [];
  });
}

/** PubChem's answer to a status lookup, or undefined for any other request. A sids batch lists a
 * live CID with its SIDs and a non-live one with none, and a batch of only non-live CIDs draws
 * PubChem's 404; a preferred-CID batch answers one CID per CID sent, in order. */
export function answerStatus(
  input: Parameters<typeof fetch>[0],
  init: RequestInit | undefined,
  { nonLive = [], preferred = {} }: Statuses = {},
): Response | undefined {
  const sids = statusLookupCids(input, init, 'sids');
  if (sids) {
    if (sids.every((cid) => nonLive.includes(cid))) {
      return Response.json(
        {
          Fault: { Code: 'PUGREST.NotFound', Message: 'No SIDs found for the given CID(s)' },
        },
        { status: 404 },
      );
    }
    return Response.json({
      InformationList: {
        Information: sids.map((CID) => (nonLive.includes(CID) ? { CID } : { CID, SID: [CID] })),
      },
    });
  }
  const forPreferred = statusLookupCids(input, init, 'preferred');
  if (forPreferred) {
    return Response.json({
      IdentifierList: { CID: forPreferred.map((cid) => preferred[cid] ?? cid) },
    });
  }
  return;
}

/** A fetch fake that answers status lookups as {@link answerStatus} does and rejects any other
 * request, so a request a test did not script fails loudly. */
export function statusFetch(statuses: Statuses = {}): typeof fetch {
  return async (input, init) =>
    answerStatus(input, init, statuses) ??
    Promise.reject(new Error(`unmocked fetch: ${String(input)}`));
}

/**
 * @fileoverview PubChemClient.getLiveStatus and getPreferredCids (#105), and readCompoundStatus,
 * which chains them: whether each CID is live, from one `compound/cid/{cids}/sids` lookup, and the
 * CID PubChem prefers in place of each non-live one, from one `cids_type=preferred` lookup. Both
 * are best-effort side lookups (8 s, no retry) that send up to 50 CIDs in the path and POST more.
 * Bodies follow PUG REST's live answers (2026-12-03): sids lists each CID in input order, a
 * non-live CID with no SID, and answers a batch of only non-live CIDs with 404 "No SIDs found";
 * preferred answers one CID per CID sent, in order, repeats kept. `fetch` is stubbed with an
 * implementation that honors `init.signal` the way the platform fetch does.
 * @module tests/services/pubchem/pubchem-client-liveness
 */
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readCompoundStatus, statusNotices } from '@/services/pubchem/compound-status.js';
import { PubChemClient } from '@/services/pubchem/pubchem-client.js';
import {
  hangUntilAborted,
  settle,
  stallAfterHeaders,
  track,
} from '../../helpers/fake-timer-fetch.js';
import { statusFetch, statusLookupCids, statusRequests } from '../../helpers/pubchem-status.js';

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset();
  fetchMock.mockRejectedValue(new Error('unmocked fetch'));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const PUG = 'https://pubchem.ncbi.nlm.nih.gov/rest/pug';

const NO_SIDS = {
  Fault: { Code: 'PUGREST.NotFound', Message: 'No SIDs found for the given CID(s)' },
};

function respond(body: unknown, status = 200): Response {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** The one request made: its URL, method, and `cid` form field. */
function onlyRequest(): { url: string; method: string; cidField: string | null } {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [input, init] = fetchMock.mock.calls[0]!;
  return {
    url: String(input),
    method: init?.method ?? 'GET',
    cidField: init?.body === undefined ? null : new URLSearchParams(String(init.body)).get('cid'),
  };
}

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i + 1);

async function failure(call: Promise<unknown>): Promise<McpError> {
  const error = await settle(call).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(McpError);
  return error as McpError;
}

describe('PubChemClient.getLiveStatus (#105)', () => {
  it('reads a CID listed with SIDs as live and one listed without as non-live, from one GET', async () => {
    fetchMock.mockResolvedValueOnce(
      respond({
        InformationList: {
          Information: [{ CID: 10 }, { CID: 2244, SID: [4594, 7847177] }, { CID: 130000000 }],
        },
      }),
    );

    const live = await settle(new PubChemClient().getLiveStatus([10, 2244, 130000000]));

    expect(live).toEqual(
      new Map([
        [10, false],
        [2244, true],
        [130000000, false],
      ]),
    );
    expect(onlyRequest()).toEqual({
      url: `${PUG}/compound/cid/10,2244,130000000/sids/JSON`,
      method: 'GET',
      cidField: null,
    });
  });

  it.each([
    [50, 'GET', `${PUG}/compound/cid/${range(50).join(',')}/sids/JSON`, null],
    [51, 'POST', `${PUG}/compound/cid/sids/JSON`, range(51).join(',')],
  ])('sends %i CIDs as a %s', async (count, method, url, cidField) => {
    fetchMock.mockImplementationOnce(statusFetch());

    const live = await settle(new PubChemClient().getLiveStatus(range(count)));

    expect(onlyRequest()).toEqual({ url, method, cidField });
    expect(live.size).toBe(count);
    expect([...live.values()].every(Boolean)).toBe(true);
  });

  it('sends each CID once, and nothing for no CIDs', async () => {
    fetchMock.mockImplementationOnce(statusFetch());
    const client = new PubChemClient();

    await expect(settle(client.getLiveStatus([]))).resolves.toEqual(new Map());
    expect(fetchMock).not.toHaveBeenCalled();

    await settle(client.getLiveStatus([2244, 2244, 702]));
    expect(onlyRequest().url).toBe(`${PUG}/compound/cid/2244,702/sids/JSON`);
  });

  it('reads PubChem’s 404 "No SIDs found" as every CID sent non-live', async () => {
    fetchMock.mockResolvedValueOnce(respond(NO_SIDS, 404));

    await expect(settle(new PubChemClient().getLiveStatus([10, 130000000]))).resolves.toEqual(
      new Map([
        [10, false],
        [130000000, false],
      ]),
    );
  });

  it('leaves a CID the answer does not list without an entry, and ignores one it did not send', async () => {
    fetchMock.mockResolvedValueOnce(
      respond({
        InformationList: {
          Information: [
            { CID: 2244, SID: [1] },
            { CID: 9, SID: [2] },
          ],
        },
      }),
    );

    await expect(settle(new PubChemClient().getLiveStatus([2244, 702]))).resolves.toEqual(
      new Map([[2244, true]]),
    );
  });

  it('fails any other 404 as NotFound, never as non-live', async () => {
    fetchMock.mockResolvedValueOnce(
      respond({ Fault: { Code: 'PUGREST.NotFound', Message: 'No CID found' } }, 404),
    );

    const error = await failure(new PubChemClient().getLiveStatus([10]));

    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
  });

  it.each([
    ['a body that is not JSON', '<html>busy</html>'],
    ['no InformationList', {}],
    ['a fault envelope sent with HTTP 200', NO_SIDS],
    ['a CID that is not a number', { InformationList: { Information: [{ CID: '10' }] } }],
    [
      'a SID list that is not an array',
      { InformationList: { Information: [{ CID: 10, SID: 4 }] } },
    ],
  ])('fails a 200 holding %s as unreadable, after one request', async (_l, body) => {
    fetchMock.mockResolvedValue(respond(body));

    const error = await failure(new PubChemClient().getLiveStatus([10]));

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fails a 503 after one request: a side lookup is not retried', async () => {
    fetchMock.mockResolvedValue(respond('busy', 503));

    const error = await failure(new PubChemClient().getLiveStatus([10]));

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('ends a hung lookup 8 s after it is sent, as a Timeout, unretried', async () => {
    fetchMock.mockImplementation(hangUntilAborted);

    const call = track(new PubChemClient().getLiveStatus([10], new AbortController().signal));
    await vi.advanceTimersByTimeAsync(7_990);
    expect(call.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(20);

    expect((call.error as McpError).code).toBe(JsonRpcErrorCode.Timeout);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends a lookup whose body stalls after its headers 8 s after it is sent, as a Timeout, unretried', async () => {
    fetchMock.mockImplementation(stallAfterHeaders);

    const call = track(new PubChemClient().getLiveStatus([10], new AbortController().signal));
    await vi.advanceTimersByTimeAsync(7_990);
    expect(call.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(20);

    expect((call.error as McpError).code).toBe(JsonRpcErrorCode.Timeout);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('PubChemClient.getPreferredCids (#105)', () => {
  it('maps each CID PubChem answers with another CID, positionally, from one GET', async () => {
    fetchMock.mockResolvedValueOnce(
      respond({ IdentifierList: { CID: [135402006, 130000000, 2244, 135398658] } }),
    );

    const preferred = await settle(
      new PubChemClient().getPreferredCids([10, 130000000, 2244, 5280354]),
    );

    // A live CID, and a non-live one PubChem names no replacement for, answer with themselves.
    expect(preferred).toEqual(
      new Map([
        [10, 135402006],
        [5280354, 135398658],
      ]),
    );
    expect(onlyRequest()).toEqual({
      url: `${PUG}/compound/cid/10,130000000,2244,5280354/cids/JSON?cids_type=preferred`,
      method: 'GET',
      cidField: null,
    });
  });

  it('keeps a preferred CID PubChem repeats for two CIDs', async () => {
    fetchMock.mockResolvedValueOnce(respond({ IdentifierList: { CID: [135402006, 135402006] } }));

    await expect(settle(new PubChemClient().getPreferredCids([10, 5280330]))).resolves.toEqual(
      new Map([
        [10, 135402006],
        [5280330, 135402006],
      ]),
    );
  });

  it.each([
    [50, 'GET', `${PUG}/compound/cid/${range(50).join(',')}/cids/JSON?cids_type=preferred`, null],
    [51, 'POST', `${PUG}/compound/cid/cids/JSON?cids_type=preferred`, range(51).join(',')],
  ])('sends %i CIDs as a %s', async (count, method, url, cidField) => {
    fetchMock.mockImplementationOnce(statusFetch({ preferred: { 51: 999 } }));

    const preferred = await settle(new PubChemClient().getPreferredCids(range(count)));

    expect(onlyRequest()).toEqual({ url, method, cidField });
    expect(preferred).toEqual(count === 51 ? new Map([[51, 999]]) : new Map());
  });

  it.each([
    ['fewer CIDs than were sent', { IdentifierList: { CID: [135402006] } }],
    ['more CIDs than were sent', { IdentifierList: { CID: [135402006, 1, 2] } }],
    ['CID 0', { IdentifierList: { CID: [0, 130000000] } }],
    ['a CID that is not an integer', { IdentifierList: { CID: ['135402006', 130000000] } }],
    ['no IdentifierList', {}],
  ])('fails an answer holding %s as unreadable, after one request', async (_l, body) => {
    fetchMock.mockResolvedValue(respond(body));

    const error = await failure(new PubChemClient().getPreferredCids([10, 130000000]));

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fails a 503 after one request', async () => {
    fetchMock.mockResolvedValue(respond('busy', 503));

    const error = await failure(new PubChemClient().getPreferredCids([10]));

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('ends a hung lookup 8 s after it is sent, as a Timeout, unretried', async () => {
    fetchMock.mockImplementation(hangUntilAborted);

    const call = track(new PubChemClient().getPreferredCids([10], new AbortController().signal));
    await vi.advanceTimersByTimeAsync(7_990);
    expect(call.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(20);

    expect((call.error as McpError).code).toBe(JsonRpcErrorCode.Timeout);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('ends a lookup whose body stalls after its headers 8 s after it is sent, as a Timeout, unretried', async () => {
    fetchMock.mockImplementation(stallAfterHeaders);

    const call = track(new PubChemClient().getPreferredCids([10], new AbortController().signal));
    await vi.advanceTimersByTimeAsync(7_990);
    expect(call.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(20);

    expect((call.error as McpError).code).toBe(JsonRpcErrorCode.Timeout);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('readCompoundStatus over the real client (#105)', () => {
  const lookups = (kind: 'sids' | 'preferred') => statusRequests(fetchMock.mock.calls, kind);

  it('reads two non-live CIDs from the sids 404, then the one PubChem names a replacement for', async () => {
    fetchMock.mockImplementation(
      statusFetch({ nonLive: [10, 130000000], preferred: { 10: 135402006 } }),
    );

    const read = await settle(
      readCompoundStatus(new PubChemClient(), [10, 130000000], new AbortController().signal),
    );

    expect(read).toEqual({
      statuses: new Map([
        [10, { live: false, preferredCid: 135402006 }],
        [130000000, { live: false }],
      ]),
      statusUnread: [],
      preferredUnread: [],
    });
    expect(lookups('sids')).toEqual([[10, 130000000]]);
    expect(lookups('preferred')).toEqual([[10, 130000000]]);
  });

  it('asks for no preferred CID when every CID is live, and makes no request for no CIDs', async () => {
    fetchMock.mockImplementation(statusFetch());
    const client = new PubChemClient();

    const read = await settle(readCompoundStatus(client, [2244, 702], undefined));
    expect(read.statuses).toEqual(
      new Map([
        [2244, { live: true }],
        [702, { live: true }],
      ]),
    );
    expect(lookups('preferred')).toEqual([]);

    fetchMock.mockClear();
    await expect(settle(readCompoundStatus(client, [], undefined))).resolves.toEqual({
      statuses: new Map(),
      statusUnread: [],
      preferredUnread: [],
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('leaves every status unread 8 s after a stalled sids lookup, with one request', async () => {
    fetchMock.mockImplementation(hangUntilAborted);

    const call = track(
      readCompoundStatus(new PubChemClient(), [10, 2244], new AbortController().signal),
    );
    await vi.advanceTimersByTimeAsync(7_990);
    expect(call.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(20);

    expect(call.value).toEqual({
      statuses: new Map(),
      statusUnread: [10, 2244],
      preferredUnread: [],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(statusNotices(call.value!)).toEqual([
      'PubChem did not return whether CID 10, 2244 are live, so they carry no live field; retry the call to read it.',
    ]);
  });

  it('leaves every status unread 8 s after a sids lookup whose body stalls after its headers', async () => {
    fetchMock.mockImplementation(stallAfterHeaders);

    const call = track(
      readCompoundStatus(new PubChemClient(), [10, 2244], new AbortController().signal),
    );
    await vi.advanceTimersByTimeAsync(7_990);
    expect(call.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(20);

    expect(call.value).toEqual({
      statuses: new Map(),
      statusUnread: [10, 2244],
      preferredUnread: [],
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps live: false and leaves the preferred CID unread after a stalled preferred lookup', async () => {
    const answer = statusFetch({ nonLive: [10] });
    fetchMock.mockImplementation((input, init) =>
      statusLookupCids(input, init, 'preferred')
        ? hangUntilAborted(input, init)
        : answer(input, init),
    );

    const call = track(
      readCompoundStatus(new PubChemClient(), [10, 2244], new AbortController().signal),
    );
    await vi.advanceTimersByTimeAsync(7_990);
    expect(call.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(call.value).toEqual({
      statuses: new Map([
        [10, { live: false }],
        [2244, { live: true }],
      ]),
      statusUnread: [],
      preferredUnread: [10],
    });
    expect(lookups('preferred')).toEqual([[10]]);
    expect(statusNotices(call.value!)).toEqual([
      'PubChem did not return the preferred CID of non-live CID 10, so it carries no preferredCid; retry the call to read it.',
    ]);
  });

  it.each(['sids', 'preferred'] as const)(
    'rejects a caller cancellation during the %s lookup as RequestCancelled',
    async (kind) => {
      const answer = statusFetch({ nonLive: [10] });
      fetchMock.mockImplementation((input, init) =>
        statusLookupCids(input, init, kind) ? hangUntilAborted(input, init) : answer(input, init),
      );
      const controller = new AbortController();

      const call = track(readCompoundStatus(new PubChemClient(), [10], controller.signal));
      await vi.advanceTimersByTimeAsync(500);
      expect(lookups(kind)).toHaveLength(1);
      controller.abort('caller went away');
      await vi.advanceTimersByTimeAsync(0);

      expect((call.error as McpError).code).toBe(JsonRpcErrorCode.RequestCancelled);
    },
  );
});

describe('the client’s compound-status cache (#105)', () => {
  const lookups = (kind: 'sids' | 'preferred') => statusRequests(fetchMock.mock.calls, kind);
  const HOUR_MS = 60 * 60_000;

  it('sends a later read only the CIDs it has not read in the last hour', async () => {
    fetchMock.mockImplementation(
      statusFetch({ nonLive: [10, 130000000], preferred: { 10: 135402006 } }),
    );
    const client = new PubChemClient();

    await settle(readCompoundStatus(client, [10, 2244], undefined));
    const read = await settle(readCompoundStatus(client, [10, 2244, 130000000], undefined));

    expect(read.statuses).toEqual(
      new Map([
        [10, { live: false, preferredCid: 135402006 }],
        [2244, { live: true }],
        [130000000, { live: false }],
      ]),
    );
    expect(lookups('sids')).toEqual([[10, 2244], [130000000]]);
    expect(lookups('preferred')).toEqual([[10], [130000000]]);

    fetchMock.mockClear();
    await settle(readCompoundStatus(client, [10, 2244, 130000000], undefined));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reads a CID again once an hour has passed since it was read', async () => {
    fetchMock.mockImplementation(statusFetch({ nonLive: [10], preferred: { 10: 135402006 } }));
    const client = new PubChemClient();

    await settle(readCompoundStatus(client, [10, 2244], undefined));
    vi.advanceTimersByTime(HOUR_MS);
    await settle(readCompoundStatus(client, [10, 2244], undefined));

    expect(lookups('sids')).toEqual([
      [10, 2244],
      [10, 2244],
    ]);
    expect(lookups('preferred')).toEqual([[10], [10]]);
  });

  it('keeps nothing from a lookup that failed, or a CID the answer left out', async () => {
    fetchMock
      .mockResolvedValueOnce(respond('busy', 503))
      .mockResolvedValueOnce(
        respond({ InformationList: { Information: [{ CID: 2244, SID: [1] }] } }),
      )
      .mockImplementation(statusFetch());
    const client = new PubChemClient();

    expect((await settle(readCompoundStatus(client, [10], undefined))).statusUnread).toEqual([10]);
    expect((await settle(readCompoundStatus(client, [10, 2244], undefined))).statusUnread).toEqual([
      10,
    ]);
    const read = await settle(readCompoundStatus(client, [10, 2244], undefined));

    expect(read.statusUnread).toEqual([]);
    expect(lookups('sids')).toEqual([[10], [10, 2244], [10]]);
  });

  it('keeps no preferred CID from a preferred lookup that failed', async () => {
    const answer = statusFetch({ nonLive: [10], preferred: { 10: 135402006 } });
    fetchMock.mockImplementation((input, init) =>
      statusLookupCids(input, init, 'preferred') && lookups('preferred').length === 1
        ? Promise.resolve(respond('busy', 503))
        : answer(input, init),
    );
    const client = new PubChemClient();

    expect((await settle(readCompoundStatus(client, [10], undefined))).preferredUnread).toEqual([
      10,
    ]);
    const read = await settle(readCompoundStatus(client, [10], undefined));

    expect(read.statuses.get(10)).toEqual({ live: false, preferredCid: 135402006 });
    expect(lookups('sids')).toEqual([[10]]);
    expect(lookups('preferred')).toEqual([[10], [10]]);
  });
});

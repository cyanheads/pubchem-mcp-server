/**
 * @fileoverview PubChemClient.getParentCid and the reader over it (#128): the CID PubChem gives as a
 * compound's parent, from PUG View's `?heading=Parent+Compound`, one best-effort side lookup (8 s, no
 * retry) per compound that has several covalent units or a net charge. Bodies are PUG View's live
 * answers (2026-12-14): a record whose one entry reads "CID 4091 (Metformin)", or "CID 179068158"
 * alone for a parent with no title, and a 404 "No data found" for a compound with no parent.
 * @module tests/services/pubchem/parent-compound
 */
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parentNotices, readParents } from '@/services/pubchem/parent-compound.js';
import { PubChemClient } from '@/services/pubchem/pubchem-client.js';
import {
  hangUntilAborted,
  settle,
  stallAfterHeaders,
  track,
} from '../../helpers/fake-timer-fetch.js';
import { readJsonFixture } from '../../helpers/fixtures.js';
import {
  answerParent,
  NO_PARENT,
  parentLookupCid,
  parentRecord,
  parentRequests,
} from '../../helpers/pubchem-parent.js';
import { answerStatus } from '../../helpers/pubchem-status.js';

const CAPTURED = readJsonFixture<Record<string, unknown>>('pug-view-parent-compound.json');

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

/** A fetch that answers parent lookups from `parents` and rejects any other request. */
const parentFetch =
  (parents: Record<number, string> = {}): typeof fetch =>
  async (input) =>
    answerParent(input, parents) ?? Promise.reject(new Error(`unmocked fetch: ${String(input)}`));

async function failure(call: Promise<unknown>): Promise<McpError> {
  const error = await settle(call).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(McpError);
  return error as McpError;
}

const lookedUp = () => parentRequests(fetchMock.mock.calls);

describe('PubChemClient.getParentCid (#128)', () => {
  it.each([
    [14219, 4091, 'a salt'],
    [3434975, 2244, 'an ion of one covalent unit'],
    [120659339, 120659340, 'a parent whose title holds brackets, digits, and parentheses'],
    [179068157, 179068158, 'a parent PubChem names by its CID alone'],
  ])('reads CID %i’s parent as %i from PubChem’s answer for %s', async (cid, parent) => {
    fetchMock.mockResolvedValueOnce(Response.json(CAPTURED[cid]));

    await expect(settle(new PubChemClient().getParentCid(cid))).resolves.toBe(parent);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(
      `https://pubchem.ncbi.nlm.nih.gov/rest/pug_view/data/compound/${cid}/JSON?heading=Parent+Compound`,
    );
  });

  it.each([
    ['No data found', 'a compound with no parent'],
    ['No record found', 'a CID PubChem has no record of'],
  ])('reads PubChem’s 404 "%s" as no parent: %s', async (Message) => {
    fetchMock.mockResolvedValueOnce(
      Response.json({ Fault: { Code: 'PUGVIEW.NotFound', Message } }, { status: 404 }),
    );

    await expect(settle(new PubChemClient().getParentCid(5234))).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reads a compound named as its own parent as having none', async () => {
    fetchMock.mockResolvedValueOnce(Response.json(parentRecord(14219, 'CID 14219 (Metformin)')));

    await expect(settle(new PubChemClient().getParentCid(14219))).resolves.toBeNull();
  });

  it('fails any other 404 as NotFound, never as no parent', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>Not Found</html>', { status: 404 }));

    const error = await failure(new PubChemClient().getParentCid(14219));

    expect(error.code).toBe(JsonRpcErrorCode.NotFound);
  });

  const otherHeading = parentRecord(14219, 'CID 4091 (Metformin)');
  otherHeading.Record.Section[0]!.Section[0]!.TOCHeading = 'Component Compounds';

  it.each([
    ['a body that is not JSON', '<html>busy</html>'],
    ['no record', '{}'],
    ['a fault envelope sent with HTTP 200', JSON.stringify(NO_PARENT)],
    ['a CID under another heading alone', JSON.stringify(otherHeading)],
    ['an entry with no CID', JSON.stringify(parentRecord(14219, 'Metformin'))],
    [
      'a CID inside the title alone',
      JSON.stringify(parentRecord(14219, 'Metformin (see CID 4091)')),
    ],
    ['CID 0', JSON.stringify(parentRecord(14219, 'CID 0 (Metformin)'))],
    ['a number past the largest CID', JSON.stringify(parentRecord(14219, 'CID 99999999999'))],
    ['a number that runs into letters', JSON.stringify(parentRecord(14219, 'CID 4091b'))],
  ])('fails a 200 holding %s as unreadable, after one request', async (_label, body) => {
    fetchMock.mockImplementation(async () => new Response(body, { status: 200 }));

    const error = await failure(new PubChemClient().getParentCid(14219));

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fails a 503 after one request: a side lookup is not retried', async () => {
    fetchMock.mockImplementation(async () => new Response('busy', { status: 503 }));

    const error = await failure(new PubChemClient().getParentCid(14219));

    expect(error.code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['a lookup PubChem never answers', hangUntilAborted],
    ['a lookup whose body stalls after its headers', stallAfterHeaders],
  ])('ends %s 8 s after it is sent, as a Timeout, unretried', async (_label, answer) => {
    fetchMock.mockImplementation(answer);

    const call = track(new PubChemClient().getParentCid(14219, new AbortController().signal));
    await vi.advanceTimersByTimeAsync(7_990);
    expect(call.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(20);

    expect((call.error as McpError).code).toBe(JsonRpcErrorCode.Timeout);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('parent lookups waiting for the client’s rate limit (#128)', () => {
  const PARENT_CIDS = [101, 102, 103, 104, 105, 106, 107, 108, 109, 110];

  /** Answers a live-status read as live, and every parent lookup as no parent. */
  const statusAndParents: typeof fetch = async (input, init) =>
    answerStatus(input, init) ??
    answerParent(input) ??
    Promise.reject(new Error(`unmocked fetch: ${String(input)}`));

  it('lets another call’s request go ahead of the lookups still waiting', async () => {
    fetchMock.mockImplementation(statusAndParents);
    const client = new PubChemClient();

    const parents = PARENT_CIDS.map((cid) => client.getParentCid(cid));
    await vi.advanceTimersByTimeAsync(0);
    expect(lookedUp()).toEqual([101, 102, 103, 104, 105]);
    const status = client.getLiveStatus([2244]);

    await expect(settle(Promise.all(parents))).resolves.toEqual(PARENT_CIDS.map(() => null));
    await expect(settle(status)).resolves.toEqual(new Map([[2244, true]]));
    expect(fetchMock.mock.calls.map(([input]) => parentLookupCid(input) ?? 'status')).toEqual([
      101,
      102,
      103,
      104,
      105,
      'status',
      106,
      107,
      108,
      109,
      110,
    ]);
  });

  it('reads a lookup that got no slot within its 8 s as unread, sending no request for it', async () => {
    // Sixty requests at five a second hold every slot for the first twelve seconds.
    fetchMock.mockImplementation(async () => Response.json(NO_PARENT, { status: 404 }));
    const client = new PubChemClient();
    const others = Array.from({ length: 60 }, (_, i) => client.getDescription(i + 1));

    const read = track(
      readParents(
        client,
        [{ CID: 14219, CovalentUnitCount: 2, Charge: 0 }],
        new AbortController().signal,
      ),
    );
    await vi.advanceTimersByTimeAsync(8_010);

    expect(read.value).toEqual({ parents: new Map(), notLookedUp: [], unread: [14219] });
    await settle(Promise.all(others));
    expect(lookedUp()).toEqual([]);
  });

  it('drops a cancelled lookup from the wait, and no other request with it', async () => {
    fetchMock.mockImplementation(statusAndParents);
    const client = new PubChemClient();
    const withdrawn = new AbortController();

    const parents = PARENT_CIDS.map((cid) =>
      client.getParentCid(cid, cid === 107 ? withdrawn.signal : undefined).catch(() => 'cancelled'),
    );
    const status = client.getLiveStatus([2244]);
    await vi.advanceTimersByTimeAsync(0);
    withdrawn.abort();

    await expect(settle(Promise.all(parents))).resolves.toEqual(
      PARENT_CIDS.map((cid) => (cid === 107 ? 'cancelled' : null)),
    );
    await expect(settle(status)).resolves.toEqual(new Map([[2244, true]]));
    expect(lookedUp()).toEqual([101, 102, 103, 104, 105, 106, 108, 109, 110]);
  });
});

describe('the client’s parent cache (#128)', () => {
  const HOUR_MS = 60 * 60_000;

  it('answers a parent, and PubChem’s "No data found", from the read of the last hour', async () => {
    fetchMock.mockImplementation(parentFetch({ 14219: 'CID 4091 (Metformin)' }));
    const client = new PubChemClient();

    for (let i = 0; i < 2; i++) {
      await expect(settle(client.getParentCid(14219))).resolves.toBe(4091);
      await expect(settle(client.getParentCid(5234))).resolves.toBeNull();
    }
    expect(lookedUp()).toEqual([14219, 5234]);

    vi.advanceTimersByTime(HOUR_MS);
    await settle(client.getParentCid(14219));
    await settle(client.getParentCid(5234));
    expect(lookedUp()).toEqual([14219, 5234, 14219, 5234]);
  });

  it.each([
    ['a 503', () => new Response('busy', { status: 503 })],
    ['an answer with no readable CID', () => Response.json(parentRecord(14219, 'Metformin'))],
    ['an unrecognized 404', () => new Response('Not Found', { status: 404 })],
  ])('keeps nothing from %s', async (_label, answer) => {
    fetchMock
      .mockImplementationOnce(async () => answer())
      .mockImplementation(parentFetch({ 14219: 'CID 4091 (Metformin)' }));
    const client = new PubChemClient();

    await failure(client.getParentCid(14219));
    await expect(settle(client.getParentCid(14219))).resolves.toBe(4091);

    expect(lookedUp()).toEqual([14219, 14219]);
  });

  it('answers one caller’s read when another caller reading the same CID cancels', async () => {
    // PubChem answers each request 400 ms after it is sent, unless its signal aborts first.
    fetchMock.mockImplementation((input, init) =>
      Promise.race([
        hangUntilAborted(input, init),
        new Promise<Response>((resolve) =>
          setTimeout(() => resolve(answerParent(input, { 14219: 'CID 4091' })!), 400),
        ),
      ]),
    );
    const client = new PubChemClient();
    const leaving = new AbortController();

    const cancelled = track(client.getParentCid(14219, leaving.signal));
    const waiting = track(client.getParentCid(14219, new AbortController().signal));
    await vi.advanceTimersByTimeAsync(100);
    leaving.abort('caller went away');
    await vi.advanceTimersByTimeAsync(1_000);

    expect((cancelled.error as McpError).code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(waiting.value).toBe(4091);
  });
});

describe('readParents over the real client (#128)', () => {
  /** A property row as PubChem returns it for the two values the reader reads. */
  const row = (CID: number, CovalentUnitCount: number, Charge: number) => ({
    CID,
    CovalentUnitCount,
    Charge,
  });
  const salts = (count: number) => Array.from({ length: count }, (_, i) => row(1001 + i, 2, 0));

  it('looks up each compound with several covalent units or a net charge, and no other', async () => {
    fetchMock.mockImplementation(
      parentFetch({ 14219: 'CID 4091 (Metformin)', 3434975: 'CID 2244 (Aspirin)' }),
    );

    const read = await settle(
      readParents(
        new PubChemClient(),
        [
          row(14219, 2, 0), // metformin hydrochloride
          row(3434975, 1, -1), // acetylsalicylate
          row(305, 1, 1), // choline, an ion with no parent
          row(5234, 2, 0), // sodium chloride
          row(5257127, 1, 0), // alpha-glycine: a zwitterion, whose parent is the neutral form
          row(2244, 1, 0), // aspirin
        ],
        undefined,
      ),
    );

    expect(lookedUp()).toEqual([14219, 3434975, 305, 5234]);
    expect(read).toEqual({
      parents: new Map([
        [14219, 4091],
        [3434975, 2244],
      ]),
      notLookedUp: [],
      unread: [],
    });
    expect(parentNotices(read)).toEqual([]);
  });

  it.each([
    ['CovalentUnitCount', { CID: 14219, Charge: 0 }],
    ['Charge', { CID: 14219, CovalentUnitCount: 1 }],
  ])('looks up a compound PubChem sends no %s for: it cannot be ruled out', async (_l, sparse) => {
    fetchMock.mockImplementation(parentFetch({ 14219: 'CID 4091 (Metformin)' }));

    const read = await settle(readParents(new PubChemClient(), [sparse], undefined));

    expect(read.parents).toEqual(new Map([[14219, 4091]]));
  });

  it('makes no request for no rows, and one for a CID sent twice', async () => {
    fetchMock.mockImplementation(parentFetch({ 14219: 'CID 4091 (Metformin)' }));
    const client = new PubChemClient();

    await expect(settle(readParents(client, [], undefined))).resolves.toEqual({
      parents: new Map(),
      notLookedUp: [],
      unread: [],
    });
    expect(fetchMock).not.toHaveBeenCalled();

    await settle(readParents(client, [row(14219, 2, 0), row(14219, 2, 0)], undefined));
    expect(lookedUp()).toEqual([14219]);
  });

  it.each([
    [10, [], []],
    [11, [1011], ['CID 1011 carries no parentCid because it was not looked up']],
    [12, [1011, 1012], ['CID 1011, 1012 carry no parentCid because they were not looked up']],
  ])('of %i candidates looks up the first 10 and names the rest', async (count, rest, notices) => {
    fetchMock.mockImplementation(parentFetch());

    // A compound that is no candidate takes no place among the ten.
    const read = await settle(
      readParents(new PubChemClient(), [row(2244, 1, 0), ...salts(count)], undefined),
    );

    expect(lookedUp()).toEqual([1001, 1002, 1003, 1004, 1005, 1006, 1007, 1008, 1009, 1010]);
    expect(read.notLookedUp).toEqual(rest);
    expect(parentNotices(read)).toEqual(
      notices.map(
        (named) =>
          `The parent compound was looked up for the first 10 of ${count} compounds in this call with several covalent units or a net charge (limit: 10 per call). ${named}; request ${rest.length === 1 ? 'that CID' : 'those CIDs'} in a follow-up call.`,
      ),
    );
  });

  it('names a failed lookup, keeping the parents of the others', async () => {
    const answer = parentFetch({ 3434975: 'CID 2244 (Aspirin)' });
    fetchMock.mockImplementation((input, init) =>
      parentLookupCid(input) === 3434975 ? answer(input, init) : hangUntilAborted(input, init),
    );

    const call = track(
      readParents(
        new PubChemClient(),
        [row(14219, 2, 0), row(3434975, 1, -1), row(176871, 2, 0)],
        new AbortController().signal,
      ),
    );
    await vi.advanceTimersByTimeAsync(7_990);
    expect(call.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(20);

    expect(call.value).toEqual({
      parents: new Map([[3434975, 2244]]),
      notLookedUp: [],
      unread: [14219, 176871],
    });
    expect(parentNotices(call.value!)).toEqual([
      'PubChem did not return whether CID 14219, 176871 have a parent compound, so they carry no parentCid; retry the call to read it.',
    ]);
    expect(parentNotices({ parents: new Map(), notLookedUp: [], unread: [14219] })).toEqual([
      'PubChem did not return whether CID 14219 has a parent compound, so it carries no parentCid; retry the call to read it.',
    ]);
  });

  it('rejects a caller cancellation as RequestCancelled, never as an unread parent', async () => {
    fetchMock.mockImplementation(hangUntilAborted);
    const controller = new AbortController();

    const call = track(readParents(new PubChemClient(), salts(10), controller.signal));
    await vi.advanceTimersByTimeAsync(500);
    controller.abort('caller went away');
    await vi.advanceTimersByTimeAsync(0);

    expect((call.error as McpError).code).toBe(JsonRpcErrorCode.RequestCancelled);
    // Five of the ten were sent in the first second; the ones still queued never are.
    await vi.runAllTimersAsync();
    expect(lookedUp()).toEqual([1001, 1002, 1003, 1004, 1005]);
  });
});

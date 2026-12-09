/**
 * @fileoverview The assay-type lists behind `pubchem_search_assays`' `assayType` filter (#113),
 * through the real PubChemClient with `fetch` stubbed at the global, so the rate limiter, retry,
 * and body read all run. Each type's AID list is downloaded once and kept, sorted, for every
 * call: a warm call reads no list, a second type adds only its own download, and two cold calls
 * share one. The shared download runs on no caller's signal — one caller cancelling, or running
 * out its call's budget, ends only that caller's wait — and a failed download is never kept.
 * @module tests/services/pubchem/pubchem-client-assay-types
 */
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PubChemClient } from '@/services/pubchem/pubchem-client.js';

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockRejectedValue(new Error('unmocked fetch'));
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const PUG = 'https://pubchem.ncbi.nlm.nih.gov/rest/pug';
const typeUrl = (type: string) => `${PUG}/assay/type/${type}/aids/JSON`;
const aidList = (aids: number[]) => Response.json({ IdentifierList: { AID: aids } });

/** Answers each type's list request from `lists`; any other request fails the test. */
function serveLists(lists: Record<string, number[]>): void {
  fetchMock.mockImplementation(async (input) => {
    const type = Object.keys(lists).find((t) => String(input) === typeUrl(t));
    if (type === undefined) throw new Error(`unexpected request ${String(input)}`);
    return aidList(lists[type] ?? []);
  });
}

/** Requests made for one type's list. */
const listReads = (type: string) =>
  fetchMock.mock.calls.filter(([input]) => String(input) === typeUrl(type)).length;

/** Rejects the way the platform fetch does once `signal` aborts: with its reason. */
function rejectOnAbort(signal: AbortSignal | null | undefined, reject: (e: unknown) => void): void {
  if (!signal) return;
  const fail = () => reject(signal.reason);
  if (signal.aborted) fail();
  else signal.addEventListener('abort', fail, { once: true });
}

/** A list download held open until the test answers it, ending early only when its own request
 * signal aborts. `signal` is that request's signal, once sent. */
function heldDownload(): {
  answer: (response: Response) => void;
  signal: () => AbortSignal | undefined;
} {
  let answer: ((response: Response) => void) | undefined;
  let signal: AbortSignal | undefined;
  fetchMock.mockImplementation(
    (_input, init) =>
      new Promise<Response>((resolve, reject) => {
        answer = resolve;
        signal = init?.signal ?? undefined;
        rejectOnAbort(init?.signal, reject);
      }),
  );
  return {
    answer: (response) => {
      if (!answer) throw new Error('no download in flight');
      answer(response);
    },
    signal: () => signal,
  };
}

/** Observes a promise without awaiting it. */
function track<T>(promise: Promise<T>): { settled: boolean; value?: T; error?: unknown } {
  const state: { settled: boolean; value?: T; error?: unknown } = { settled: false };
  promise.then(
    (value) => Object.assign(state, { settled: true, value }),
    (error: unknown) => Object.assign(state, { settled: true, error }),
  );
  return state;
}

/** The target's assays, in PubChem's order. */
const TARGET = [77, 3, 9, 40, 12, 8, 907, 1, 1000];

describe('PubChemClient.filterAssaysByType (#113)', () => {
  it('keeps the target AIDs any selected type lists, in the target order, each once, one read per type', async () => {
    // PubChem sends a type's list unsorted; doseresponse is a subset of confirmatory.
    serveLists({
      confirmatory: [907, 12, 500, 3, 40],
      doseresponse: [40, 3],
      screening: [77, 8],
    });

    const kept = await new PubChemClient().filterAssaysByType(TARGET, [
      'confirmatory',
      'doseresponse',
      'screening',
    ]);

    // 3 and 907 are the confirmatory list's smallest and largest AIDs; 1 and 1000 lie outside it.
    expect(kept).toEqual([77, 3, 40, 12, 8, 907]);
    expect(fetchMock.mock.calls.map(([input]) => String(input)).sort()).toEqual(
      [typeUrl('confirmatory'), typeUrl('doseresponse'), typeUrl('screening')].sort(),
    );
  });

  it('keeps nothing when no selected type lists any target AID', async () => {
    serveLists({ summary: [2, 4, 6] });

    expect(await new PubChemClient().filterAssaysByType(TARGET, ['summary'])).toEqual([]);
  });

  it('reads no list on a warm call', async () => {
    serveLists({ confirmatory: [3, 40] });
    const client = new PubChemClient();

    const cold = await client.filterAssaysByType(TARGET, ['confirmatory']);
    const warm = await client.filterAssaysByType([40, 41], ['confirmatory']);

    expect(cold).toEqual([3, 40]);
    expect(warm).toEqual([40]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps each type apart: A, then A and B, then B alone reads A once and B once', async () => {
    serveLists({ confirmatory: [3, 40], screening: [77] });
    const client = new PubChemClient();

    expect(await client.filterAssaysByType(TARGET, ['confirmatory'])).toEqual([3, 40]);
    expect([listReads('confirmatory'), listReads('screening')]).toEqual([1, 0]);

    expect(await client.filterAssaysByType(TARGET, ['confirmatory', 'screening'])).toEqual([
      77, 3, 40,
    ]);
    expect([listReads('confirmatory'), listReads('screening')]).toEqual([1, 1]);

    expect(await client.filterAssaysByType(TARGET, ['screening'])).toEqual([77]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('shares one download between two cold calls', async () => {
    const download = heldDownload();
    const client = new PubChemClient();

    const first = client.filterAssaysByType(TARGET, ['confirmatory']);
    const second = client.filterAssaysByType([40, 8], ['confirmatory']);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    download.answer(aidList([40, 3]));

    expect(await first).toEqual([3, 40]);
    expect(await second).toEqual([40]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('ends only the cancelling caller’s wait: the download runs on, answers the other caller, and is kept', async () => {
    const download = heldDownload();
    const client = new PubChemClient();
    const leaving = new AbortController();
    const staying = new AbortController();

    const cancelled = track(client.filterAssaysByType(TARGET, ['confirmatory'], leaving.signal));
    const waiting = track(client.filterAssaysByType(TARGET, ['confirmatory'], staying.signal));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    leaving.abort();
    await vi.waitFor(() => expect(cancelled.settled).toBe(true));
    expect(cancelled.error).toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(download.signal()?.aborted).toBe(false);
    expect(waiting.settled).toBe(false);

    download.answer(aidList([3, 40]));
    await vi.waitFor(() => expect(waiting.settled).toBe(true));
    expect(waiting.value).toEqual([3, 40]);

    expect(await client.filterAssaysByType([3], ['confirmatory'])).toEqual([3]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('starts no download for a caller already cancelled', async () => {
    serveLists({ confirmatory: [3] });
    const client = new PubChemClient();
    const gone = new AbortController();
    gone.abort();

    await expect(
      client.filterAssaysByType(TARGET, ['confirmatory'], gone.signal),
    ).rejects.toMatchObject({ code: JsonRpcErrorCode.RequestCancelled });
    expect(fetchMock).not.toHaveBeenCalled();

    expect(await client.filterAssaysByType(TARGET, ['confirmatory'])).toEqual([3]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('keeps no failed download: both joined callers fail, and the next call downloads again', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(async () =>
      Response.json(
        { Fault: { Code: 'PUGREST.ServerBusy', Message: 'Too many requests' } },
        { status: 500 },
      ),
    );
    const client = new PubChemClient();

    const first = track(client.filterAssaysByType(TARGET, ['confirmatory']));
    const second = track(client.filterAssaysByType(TARGET, ['confirmatory']));
    // One retry after 1 s, then the download fails.
    await vi.runAllTimersAsync();

    expect(first.error).toMatchObject({ code: JsonRpcErrorCode.ServiceUnavailable });
    expect(second.error).toBe(first.error);
    expect(listReads('confirmatory')).toBe(2);

    serveLists({ confirmatory: [3, 40] });
    expect(await client.filterAssaysByType(TARGET, ['confirmatory'])).toEqual([3, 40]);
    expect(listReads('confirmatory')).toBe(3);
    expect(await client.filterAssaysByType(TARGET, ['confirmatory'])).toEqual([3, 40]);
    expect(listReads('confirmatory')).toBe(3);
  });

  it('ends a caller’s wait as a Timeout when its call’s budget, spent partly on the target lookup, runs out, while the download runs on', async () => {
    vi.useFakeTimers();
    const call = new AbortController();
    let downloadSignal: AbortSignal | undefined;
    fetchMock.mockImplementation((input, init) => {
      if (String(input) === `${PUG}/assay/target/genesymbol/EGFR/aids/JSON`) {
        // The call's first request starts its 50 s budget; PubChem takes 25 s to answer it.
        return new Promise((resolve) => setTimeout(() => resolve(aidList(TARGET)), 25_000));
      }
      downloadSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => rejectOnAbort(init?.signal, reject));
    });
    const client = new PubChemClient();

    const result = track(
      client
        .searchAssaysByTarget('genesymbol', 'EGFR', call.signal)
        .then((aids) => client.filterAssaysByType(aids, ['confirmatory'], call.signal)),
    );
    await vi.advanceTimersByTimeAsync(49_990);
    expect(listReads('confirmatory')).toBe(1);
    expect(result.settled).toBe(false);

    await vi.advanceTimersByTimeAsync(20);
    expect(result.settled).toBe(true);
    expect(result.error).toMatchObject({ code: JsonRpcErrorCode.Timeout });
    // The download's own attempt, sent 25 s into the call, has 5 s of its 30 s left.
    expect(downloadSignal?.aborted).toBe(false);
  });
});

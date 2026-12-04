/**
 * @fileoverview PubChemClient.getAssayStatus (#106): an assay's record status and title from PUG
 * View (`bioassay/{aid}` `heading=Status`), read as a best-effort side lookup. PUG REST answers a
 * revoked AID and one never issued alike (404 "No live AIDs in the supplied AID list"); PUG View
 * still holds a revoked record, its status, and its title (`RecordTitle`), and answers an AID it
 * has no record of with 404. Bodies are the live answers for AIDs 369 (revoked) and 1000 (live).
 * `fetch` is stubbed with an implementation that honors `init.signal` the way the platform fetch
 * does.
 * @module tests/services/pubchem/pubchem-client-assay-status
 */
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PubChemClient } from '@/services/pubchem/pubchem-client.js';
import { unlessFailed } from '@/services/pubchem/unless-failed.js';
import {
  hangUntilAborted,
  settle,
  stallAfterHeaders,
  track,
} from '../../helpers/fake-timer-fetch.js';
import { readFixture } from '../../helpers/fixtures.js';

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

const STATUS_369 = readFixture('pug-view-bioassay-status-369.json');
const STATUS_1000 = readFixture('pug-view-bioassay-status-1000.json');

/** PUG View's live answer for an AID it has no record of (AIDs 2, 99999999, 2147483647). */
const NO_RECORD = JSON.stringify({
  Fault: {
    Code: 'PUGVIEW.NotFound',
    Message: 'Fail to get version.revision, make sure your AID is valid in PubChem',
  },
});

function respond(body: string, status = 200): Response {
  return new Response(body, { status, headers: { 'Content-Type': 'application/json' } });
}

const requestedUrls = () => fetchMock.mock.calls.map(([input]) => String(input));

const TITLE_369 = 'Literature data for small-molecule inhibitors of Avian Sarcoma Virus Src.';
const TITLE_LINE_369 = `"RecordTitle": "${TITLE_369}",`;

describe('PubChemClient.getAssayStatus (#106)', () => {
  it('reads AID 369’s record status, "Revoked", and its title from one PUG View Status request', async () => {
    fetchMock.mockResolvedValueOnce(respond(STATUS_369));

    await expect(settle(new PubChemClient().getAssayStatus(369))).resolves.toStrictEqual({
      status: 'Revoked',
      name: TITLE_369,
    });
    expect(requestedUrls()).toEqual([
      'https://pubchem.ncbi.nlm.nih.gov/rest/pug_view/data/bioassay/369/JSON?heading=Status',
    ]);
  });

  it('reads AID 1000’s record status, "Live", and its title', async () => {
    fetchMock.mockResolvedValueOnce(respond(STATUS_1000));

    await expect(settle(new PubChemClient().getAssayStatus(1000))).resolves.toStrictEqual({
      status: 'Live',
      name: 'Screening for Inhibitors of the Mevalonate Pathway in Streptococcus Pneumoniae - MK Secondary Assay',
    });
  });

  it('carries a status as PubChem writes it, not mapped onto a known set', async () => {
    // PUG View's own heading description names "on hold" beside live and revoked.
    fetchMock.mockResolvedValueOnce(respond(STATUS_369.replace('"Revoked"', '"On Hold"')));

    await expect(settle(new PubChemClient().getAssayStatus(369))).resolves.toStrictEqual({
      status: 'On Hold',
      name: TITLE_369,
    });
  });

  it.each([
    ['no RecordTitle', ''],
    ['an empty RecordTitle', '"RecordTitle": "",'],
    ['a whitespace-only RecordTitle', '"RecordTitle": " \\t ",'],
    ['a RecordTitle that is not a string', '"RecordTitle": 369,'],
  ])('leaves the name absent for %s, keeping the status', async (_l, titleLine) => {
    expect(STATUS_369).toContain(TITLE_LINE_369);
    fetchMock.mockResolvedValueOnce(respond(STATUS_369.replace(TITLE_LINE_369, titleLine)));

    await expect(settle(new PubChemClient().getAssayStatus(369))).resolves.toStrictEqual({
      status: 'Revoked',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('carries a title as PubChem writes it, edge whitespace and markup characters included', async () => {
    const title = '  *Src* inhibitors <b>|</b> [x](y) ';
    fetchMock.mockResolvedValueOnce(
      respond(STATUS_369.replace(TITLE_LINE_369, `"RecordTitle": ${JSON.stringify(title)},`)),
    );

    await expect(settle(new PubChemClient().getAssayStatus(369))).resolves.toStrictEqual({
      status: 'Revoked',
      name: title,
    });
  });

  it('answers null for an AID PubChem has no record of (PUG View 404), after one request', async () => {
    fetchMock.mockResolvedValueOnce(respond(NO_RECORD, 404));

    await expect(settle(new PubChemClient().getAssayStatus(2))).resolves.toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('fails a 503 after one request: a side lookup is not retried', async () => {
    fetchMock.mockResolvedValue(respond('busy', 503));

    const error = await settle(new PubChemClient().getAssayStatus(369)).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(McpError);
    expect((error as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    // The title stays in the body: a title alone is no status.
    ['no Status section', STATUS_369.replace('"TOCHeading": "Status"', '"TOCHeading": "Other"')],
    ['a Status section with no string', STATUS_369.replace('"String": "Revoked"', '"String": ""')],
    ['a body that is not JSON', '<html>busy</html>'],
  ])(
    'fails a 200 holding %s as unreadable, never as no record, after one request',
    async (_l, body) => {
      fetchMock.mockResolvedValue(respond(body));

      const error = await settle(new PubChemClient().getAssayStatus(369)).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(McpError);
      expect((error as McpError).code).toBe(JsonRpcErrorCode.ServiceUnavailable);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it('ends a hung status read 8 s after it is sent, as a Timeout, unretried', async () => {
    fetchMock.mockImplementation(hangUntilAborted);

    const call = track(new PubChemClient().getAssayStatus(369, new AbortController().signal));
    await vi.advanceTimersByTimeAsync(7_990);
    expect(call.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(20);

    expect(call.error).toBeInstanceOf(McpError);
    expect((call.error as McpError).code).toBe(JsonRpcErrorCode.Timeout);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends a status read whose body stalls after its headers 8 s after it is sent, as a Timeout, unretried', async () => {
    fetchMock.mockImplementation(stallAfterHeaders);

    const call = track(new PubChemClient().getAssayStatus(369, new AbortController().signal));
    await vi.advanceTimersByTimeAsync(7_990);
    expect(call.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(20);

    expect((call.error as McpError).code).toBe(JsonRpcErrorCode.Timeout);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a hung status read inside what the call budget has left when that is under 8 s', async () => {
    // The summary's first attempt hangs to its 30 s cap; the retry, sent at 31 s, answers 404 at
    // 46 s, leaving the status read 4 s of the call's 50 s budget.
    let summaries = 0;
    fetchMock.mockImplementation((input, init) => {
      if (new URL(String(input)).pathname.startsWith('/rest/pug/assay/')) {
        summaries += 1;
        if (summaries === 1) return hangUntilAborted(input, init);
        return new Promise<Response>((resolve) =>
          setTimeout(
            () =>
              resolve(
                respond(
                  JSON.stringify({
                    Fault: {
                      Code: 'PUGREST.NotFound',
                      Message: 'No live AIDs in the supplied AID list',
                    },
                  }),
                  404,
                ),
              ),
            15_000,
          ),
        );
      }
      return hangUntilAborted(input, init);
    });
    const client = new PubChemClient();
    const signal = new AbortController().signal;

    const call = track(
      client.getEntitySummary('assay', 369, signal).then(() => client.getAssayStatus(369, signal)),
    );
    await vi.advanceTimersByTimeAsync(49_990);
    expect(call.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(20);

    // Settled inside the budget, under an MCP client's 60 s timeout.
    expect((call.error as McpError).code).toBe(JsonRpcErrorCode.Timeout);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects a caller cancellation mid-read as RequestCancelled, never as no record', async () => {
    fetchMock.mockImplementation(hangUntilAborted);
    const controller = new AbortController();

    const call = track(new PubChemClient().getAssayStatus(369, controller.signal));
    await vi.advanceTimersByTimeAsync(100);
    controller.abort('caller went away');
    await vi.advanceTimersByTimeAsync(0);

    expect((call.error as McpError).code).toBe(JsonRpcErrorCode.RequestCancelled);
  });

  it('sends no request once the caller has cancelled', async () => {
    const controller = new AbortController();
    controller.abort('caller went away');

    const error = await new PubChemClient()
      .getAssayStatus(369, controller.signal)
      .catch((e: unknown) => e);

    expect((error as McpError).code).toBe(JsonRpcErrorCode.RequestCancelled);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('getAssayStatus under unlessFailed: three outcomes a caller can tell apart (#106)', () => {
  it('a status → the record; no record → null; a failed read → undefined', async () => {
    const client = new PubChemClient();

    fetchMock.mockResolvedValueOnce(respond(STATUS_369));
    await expect(settle(unlessFailed(client.getAssayStatus(369)))).resolves.toStrictEqual({
      status: 'Revoked',
      name: TITLE_369,
    });

    fetchMock.mockResolvedValueOnce(respond(NO_RECORD, 404));
    await expect(settle(unlessFailed(client.getAssayStatus(2)))).resolves.toBeNull();

    fetchMock.mockResolvedValueOnce(respond('busy', 503));
    await expect(settle(unlessFailed(client.getAssayStatus(5)))).resolves.toBeUndefined();
  });

  it('still ends the call on a cancellation', async () => {
    fetchMock.mockImplementation(hangUntilAborted);
    const controller = new AbortController();

    const call = track(unlessFailed(new PubChemClient().getAssayStatus(369, controller.signal)));
    await vi.advanceTimersByTimeAsync(100);
    controller.abort('caller went away');
    await vi.advanceTimersByTimeAsync(0);

    expect((call.error as McpError).code).toBe(JsonRpcErrorCode.RequestCancelled);
  });

  it('a read whose body stalls after its headers → undefined, 8 s after it is sent', async () => {
    fetchMock.mockImplementation(stallAfterHeaders);

    const call = track(
      unlessFailed(new PubChemClient().getAssayStatus(369, new AbortController().signal)),
    );
    await vi.advanceTimersByTimeAsync(7_990);
    expect(call.settled).toBe(false);
    await vi.advanceTimersByTimeAsync(20);

    expect(call).toEqual({ settled: true, value: undefined });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

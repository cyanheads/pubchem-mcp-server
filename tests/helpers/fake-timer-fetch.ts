/**
 * @fileoverview Helpers for client tests that run under fake timers against a stubbed `fetch`:
 * a fetch PubChem never answers, one whose body stalls after its headers, and drivers that
 * settle a call whose rate-limit spacing waits on fake time.
 * @module tests/helpers/fake-timer-fetch
 */
import { expect, vi } from 'vitest';

/** Rejects the way the platform fetch does once `signal` aborts: with its reason. */
function rejectOnAbort(signal: AbortSignal | null | undefined, reject: (e: unknown) => void): void {
  if (!signal) return;
  const fail = () => reject(signal.reason);
  if (signal.aborted) fail();
  else signal.addEventListener('abort', fail, { once: true });
}

/** A fetch PubChem never answers: settles only when its signal aborts. */
export const hangUntilAborted: typeof fetch = (_input, init) =>
  new Promise<Response>((_resolve, reject) => rejectOnAbort(init?.signal, reject));

/** A fetch PubChem answers with a 200 and its headers, then one chunk of the body, then nothing:
 * the body errors with the signal's reason once the signal aborts, as the platform fetch's does,
 * and never ends otherwise. */
export const stallAfterHeaders: typeof fetch = (_input, init) => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"'));
      rejectOnAbort(init?.signal, (reason) => controller.error(reason));
    },
  });
  return Promise.resolve(
    new Response(body, { status: 200, headers: { 'Content-Type': 'application/json' } }),
  );
};

/** Observes a promise without awaiting it, so fake timers can be driven in between. */
export function track<T>(promise: Promise<T>): { settled: boolean; value?: T; error?: unknown } {
  const state: { settled: boolean; value?: T; error?: unknown } = { settled: false };
  promise.then(
    (value) => Object.assign(state, { settled: true, value }),
    (error: unknown) => Object.assign(state, { settled: true, error }),
  );
  return state;
}

/** Runs a call to completion with every timer (rate-limit spacing) fired on fake time. */
export async function settle<T>(call: Promise<T>): Promise<T> {
  const state = track(call);
  await vi.runAllTimersAsync();
  expect(state.settled).toBe(true);
  return call;
}

/**
 * @fileoverview PubChem API client with rate limiting, retry, and response parsing.
 * Wraps both PUG REST and PUG View APIs behind a shared rate limiter.
 * @module services/pubchem/pubchem-client
 */

import { hash } from 'node:crypto';
import {
  JsonRpcErrorCode,
  McpError,
  notFound,
  requestCancelled,
  serviceUnavailable,
  timeout,
  validationError,
} from '@cyanheads/mcp-ts-core/errors';
import {
  defaultIsTransient,
  fetchWithTimeout,
  logger,
  requestContextService,
  withRetry,
} from '@cyanheads/mcp-ts-core/utils';
import { patentCooccurrenceEntries } from './patent-cooccurrence.js';
import {
  identifierLabel,
  rollUpTargets,
  type TargetIdentifier,
  targetStatement,
} from './target-rollup.js';
import { TtlCache } from './ttl-cache.js';
import type {
  ActivityValue,
  AidListResponse,
  AssayListType,
  AssayRecordStatus,
  AssaySummary,
  AssaySummaryTableResponse,
  AssayTargetActivity,
  BioactivityRow,
  CidListPage,
  CidListResponse,
  CompoundClassification,
  ConformerListResponse,
  GeneSummaryResponse,
  GHSClassification,
  GHSSourceClassification,
  HeadingXrefType,
  InteractionEntry,
  InteractionKind,
  InteractionKindFetch,
  InteractionKindPage,
  InteractionsResult,
  LinkDbResponse,
  ListKeyResponse,
  MassType,
  PropertyTableResponse,
  ProteinSummaryResponse,
  PugViewInformation,
  PugViewResponse,
  PugViewSection,
  SafetyLookup,
  SdqResponse,
  SidListResponse,
  StoredCidListResponse,
  SynonymResponse,
  TargetGroup,
  XrefResponse,
} from './types.js';
import { ASSAY_LIST_TYPES, LISTKEY_SIZE_CAP, MAX_CID, PROPERTY_NAME_MAP } from './types.js';

const isNotFound = (error: unknown): boolean =>
  error instanceof McpError && error.code === JsonRpcErrorCode.NotFound;

const isBadRequest = (error: unknown): boolean =>
  error instanceof McpError && error.data?.status === 400;

/** The upstream fault `fetchResponse` attaches to an HTTP failure whose body states one. */
const faultOf = (error: unknown): string | undefined => {
  const fault = error instanceof McpError ? error.data?.fault : undefined;
  return typeof fault === 'string' ? fault : undefined;
};

/** A ValidationError tagged `reason` for a request PubChem refused because of the caller's
 * query, carrying PubChem's fault when the body stated one. `hint` is for a reason whose
 * recovery depends on the query form; without it the tool's declared recovery applies. */
function queryRejected(
  error: unknown,
  message: string,
  reason: 'identifier_rejected' | 'search_query_rejected' | 'target_query_rejected',
  hint?: string,
): McpError {
  const fault = faultOf(error);
  return validationError(
    message,
    { reason, ...(fault && { fault }), ...(hint && { recovery: { hint } }) },
    { cause: error },
  );
}

/** PubChem's answer when a fast search cannot run on the query itself: a malformed SMILES or
 * formula, a SMILES with a "*" wildcard atom, a CID with no record. Every re-send of a
 * faulting request has faulted again, and no valid query has drawn it — a slow search gets
 * 504 `PUGREST.Timeout`, a search with no hits 404 `PUGREST.NotFound`. So `fetchResponse`
 * spends no retry on it, and the search methods, which know the query form, turn it into a
 * typed `search_query_rejected`. */
const SEARCH_REJECTED_FAULT = 'PUGREST.ServerError: Search status indicates failure';

/** Re-throws a fast search PubChem could not run on the query as `search_query_rejected`, with
 * a hint for the query form the caller sent: the rejected-query fault above, or an HTTP 400 —
 * PubChem's front end answers a formula carrying a line break, another C0 control other than
 * tab and NUL, or DEL with one, before PUG REST sees it. Every other failure passes through
 * unchanged. */
function mapRejectedSearch<T>(search: Promise<T>, message: string, hint: string): Promise<T> {
  return search.catch((error: unknown) => {
    if (!isBadRequest(error) && faultOf(error) !== SEARCH_REJECTED_FAULT) throw error;
    throw queryRejected(error, message, 'search_query_rejected', hint);
  });
}

/** PubChem's 404 fault for an AID with no live assay. The same endpoints answer a real assay
 * with no CIDs of the requested kind with 404 "No CIDs found for the given AID(s)". */
const NO_LIVE_AIDS_FAULT = 'No live AIDs in the supplied AID list';

/** CID 0 is PubChem's "no such structure" placeholder, never a compound: a SMILES lookup for a
 * structure that parses but is not in the database answers 200 with `CID: [0]`. Dropped
 * wherever a CID list is read, so no route can report it as a match. */
const realCids = (cids: number[]): number[] => cids.filter((cid) => cid > 0);

/** Distinguishes the two outcomes PUG View hides behind a single HTTP 404.
 *
 * `heading=`-filtered PUG View requests answer both "this CID has no record" and "this CID's
 * record has no data under that heading" with 404 `PUGVIEW.NotFound`. The only discriminator
 * is the fault message: "No record found" for a nonexistent CID, "No data found" for a real
 * compound the heading doesn't cover. `fetchResponse` parses that message onto `data.fault`,
 * so no extra request is needed to tell them apart.
 *
 * Defaults to false when the message is missing or unrecognized: claiming a compound has no
 * data understates what is known, while wrongly claiming a CID does not exist sends the caller
 * chasing a correct identifier. */
const isMissingRecord = (error: unknown): boolean =>
  isNotFound(error) && (faultOf(error)?.includes('No record found') ?? false);

/** What a caller's cancellation surfaces as. `RequestCancelled` is never retried and the
 * framework logs it at `info`; raising it here keeps a withdrawn call from reading as a
 * timeout, and from matching the not-found checks that turn a 404 into "no data". */
const cancellation = (reason: unknown): McpError =>
  requestCancelled('PubChem request cancelled by the caller.', undefined, { cause: reason });

// ── Rate Limiter ─────────────────────────────────────────────────────

/** Sliding-window rate limiter. Queues requests exceeding maxPerSecond, first come first served,
 * except that a request that yields waits until no other is queued. */
class RateLimiter {
  private readonly timestamps: number[] = [];
  private readonly max: number;
  private readonly queue: Array<() => void> = [];
  private readonly yielding: Array<() => void> = [];
  private draining = false;

  constructor(maxPerSecond: number) {
    this.max = maxPerSecond;
  }

  /** Waits for a slot. A caller that cancels while queued leaves the queue without taking one. */
  acquire(signal?: AbortSignal, yields = false): Promise<void> {
    const queue = yields ? this.yielding : this.queue;
    return new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(cancellation(signal.reason));
        return;
      }
      const grant = () => {
        signal?.removeEventListener('abort', withdraw);
        resolve();
      };
      const withdraw = () => {
        queue.splice(queue.indexOf(grant), 1);
        reject(cancellation(signal?.reason));
      };
      signal?.addEventListener('abort', withdraw, { once: true });
      queue.push(grant);
      if (!this.draining) void this.drain();
    });
  }

  private async drain(): Promise<void> {
    this.draining = true;
    while (this.queue.length + this.yielding.length > 0) {
      const now = Date.now();
      const cutoff = now - 1000;
      while (this.timestamps[0] != null && this.timestamps[0] <= cutoff) {
        this.timestamps.shift();
      }
      if (this.timestamps.length < this.max) {
        this.timestamps.push(Date.now());
        (this.queue.shift() ?? this.yielding.shift())?.();
      } else {
        const oldest = this.timestamps[0] ?? Date.now();
        const wait = oldest + 1000 - Date.now();
        await new Promise<void>((r) => setTimeout(r, Math.max(10, wait)));
      }
    }
    this.draining = false;
  }
}

// ── Helpers ──────────────────────────────────────────────────────────

/** A request's options, with the caller's cancellation signal required at every call site —
 * `undefined` only where no caller signal exists. `sideLookup` marks a best-effort request
 * beside the call's main one: it runs under {@link SIDE_LOOKUP_MS} instead of the call's whole
 * budget, with no retry. `yields` marks one of many such requests, which waits for the rate limit
 * behind every request, of any call, that is not marked. */
type FetchInit = Omit<RequestInit, 'signal'> & {
  signal: AbortSignal | undefined;
  /** Leave this much of the call budget for requests that depend on the batch. */
  reserveMs?: number;
  sideLookup?: true;
  yields?: true;
};

/** Waits `ms`, or rejects with the cancellation as soon as `signal` aborts. */
const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancellation(signal.reason));
      return;
    }
    const cancel = () => {
      clearTimeout(timer);
      reject(cancellation(signal?.reason));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel);
      resolve();
    }, ms);
    signal?.addEventListener('abort', cancel, { once: true });
  });

/** One wall-clock budget per tool call or resource read, shared by every PubChem request the
 * call makes, in sequence or in parallel — each one's rate-limit wait, attempts' headers and
 * bodies, and retry backoff. It sits below the 60 s default request timeout of MCP SDK clients,
 * so a slow or hung upstream reaches the caller as this server's `Timeout`, not the client's. */
const CALL_BUDGET_MS = 50_000;
const REQUESTS_PER_SECOND = 5;

/** When each call's budget runs out, keyed by the call's cancellation signal — the one object
 * every request of a call already carries, and a new one per call. The call's first request
 * starts the clock; the entry goes with the signal. */
const callDeadlines = new WeakMap<AbortSignal, number>();

/** Milliseconds left of the budget of the call `signal` belongs to. A request with no caller
 * signal is a call of its own. */
function callBudgetLeft(signal: AbortSignal | undefined): number {
  if (!signal) return CALL_BUDGET_MS;
  let deadline = callDeadlines.get(signal);
  if (deadline === undefined) {
    deadline = Date.now() + CALL_BUDGET_MS;
    callDeadlines.set(signal, deadline);
  }
  return deadline - Date.now();
}

/** Ceiling on one attempt; the retry gets whatever the call's budget has left. */
const ATTEMPT_TIMEOUT_MS = 30_000;

/** Ceiling on a side lookup, rate-limit wait included, inside whatever the call's budget has
 * left. The lookup only labels the call's main answer, which may be ready long before it, so a
 * hung lookup holds the call this long at most, and is not retried. */
const SIDE_LOOKUP_MS = 8_000;

/** How long a compound status PubChem returned stays read (#105), and a parent compound with it. A
 * CID turns non-live only when its last live substance is withdrawn, and its parent follows from its
 * structure, so an hour-old answer is current, while a search and the details and resource reads
 * that follow it in one session share one read rather than each spending a request of the rate
 * limit. */
const STATUS_TTL_MS = 60 * 60_000;

/** Bound on the CIDs whose status or parent the client keeps, per lookup, at about 100 bytes
 * each. */
const STATUS_CACHE_MAX = 10_000;

/** How long an assay type's AID list stays read (#113). New assays join a list as PubChem
 * deposits them, so a day-old list can miss the newest few; the confirmatory list runs to
 * several MB, which no call should download twice in a day. */
const ASSAY_TYPE_LIST_TTL_MS = 24 * 60 * 60_000;

/** Waits, as one caller, for work several calls share and none of their signals runs: this wait
 * ends with the caller's cancellation the moment `signal` aborts, or as a `Timeout` when the
 * call's budget runs out first, and either way the shared work runs on for the callers still
 * waiting. `start` is not called for a caller already cancelled or out of budget. */
function awaitShared<T>(start: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal?.aborted) return Promise.reject(cancellation(signal.reason));
  const budgetLeftMs = callBudgetLeft(signal);
  const timedOut = () =>
    timeout('PubChem did not respond in time; the request timed out. Retry shortly.');
  if (budgetLeftMs <= 0) return Promise.reject(timedOut());
  const shared = start();
  return new Promise<T>((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    };
    const cancel = () => {
      stop();
      reject(cancellation(signal?.reason));
    };
    const timer = setTimeout(() => {
      stop();
      reject(timedOut());
    }, budgetLeftMs);
    signal?.addEventListener('abort', cancel, { once: true });
    shared.then(
      (value) => {
        stop();
        resolve(value);
      },
      (error: unknown) => {
        stop();
        reject(error);
      },
    );
  });
}

/** Whether ascending `list` holds `value`, found by halving. */
function includesSorted(list: Int32Array, value: number): boolean {
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    // mid < hi <= list.length, so the read is in range.
    if ((list[mid] as number) < value) lo = mid + 1;
    else hi = mid;
  }
  return list[lo] === value;
}

/** Every non-2xx status. `fetchWithTimeout` logs a status it is not told to expect at `error`,
 * without the route; this client logs the request's final outcome itself, with the URL. */
const HTTP_ERROR_STATUSES = Array.from({ length: 200 }, (_, i) => 400 + i);

/** Bytes of a non-2xx body kept to parse PubChem's fault from. Fault envelopes run a few
 * hundred bytes; an HTML error page past this is cut, never read whole. */
const ERROR_BODY_LIMIT = 2_048;

/** A non-2xx response as `fetchWithTimeout` reports it. */
const isHttpFailure = (error: unknown): error is McpError =>
  error instanceof McpError && error.data?.errorSource === 'FetchHttpError';

/** The message of an HTTP failure. PubChem sends its fault code as the status text ("400
 * PUGREST.BadRequest"), so a parsed fault, which leads with that code, replaces the status text
 * rather than repeating it. `attempts` names an exhausted retry in the head, where it reads as
 * part of the sentence whatever punctuation the fault ends with. */
function httpFailureMessage(
  status: number,
  statusText: string | undefined,
  fault: string | undefined,
  attempts?: number,
): string {
  const text = !fault && statusText ? ` ${statusText}` : '';
  const head = `PubChem returned HTTP ${status}${text}${attempts ? ` after ${attempts} attempts` : ''}`;
  return fault ? `${head}: ${fault}` : `${head}.`;
}

/** Rebuilds a non-2xx into this client's error: the status fields, the fault PubChem stated in
 * its envelope (`Code: Message`) on `data.fault` and in the message, which is all some clients
 * show, and neither the captured body nor the request URL — `data` reaches the client as
 * `structuredContent.error.data`, and a PubChem URL carries the caller's own query. A body
 * with no parseable fault, such as the HTML page PubChem throttles with, leaves `fault` unset. */
function pubChemHttpError(error: McpError): McpError {
  const data = error.data ?? {};
  const status = Number(data.status);
  const statusText = typeof data.statusText === 'string' ? data.statusText : '';
  const body = typeof data.body === 'string' ? data.body : '';
  const fault = parseFaultMessage(body);
  return new McpError(error.code, httpFailureMessage(status, statusText, fault), {
    status,
    statusText: statusText || undefined,
    statusCode: status,
    ...(data.retryAfter !== undefined && { retryAfter: data.retryAfter }),
    ...(data.retryable !== undefined && { retryable: data.retryable }),
    ...(fault && { fault }),
  });
}

/** An HTTP failure as the caller sees it once its retry is spent. `withRetry` appends
 * "(failed after N attempts)" after this client's own full stop, a second sentence, so the
 * message is rebuilt with the attempts in its head; data and cause carry over. Any other HTTP
 * failure passes through unchanged. */
function exhaustedHttpFailure(
  error: McpError,
  status: number,
  fault: string | undefined,
): McpError {
  const attempts = error.data?.retryAttempts;
  if (typeof attempts !== 'number') return error;
  const statusText = typeof error.data?.statusText === 'string' ? error.data.statusText : undefined;
  return new McpError(
    error.code,
    httpFailureMessage(status, statusText, fault, attempts),
    error.data,
    { cause: error },
  );
}

/** `errorSource` of a 2xx whose body could not be read: not JSON where JSON was asked for, or
 * cut off mid-stream. Raised as a transient `ServiceUnavailable` inside the attempt, so the
 * retry covers the body read as well as the exchange. */
const UNREADABLE_BODY = 'PubChemUnreadableBody';

/** A body read's failure as the attempt throws it. A body read the request's own clocks or the
 * caller ended keeps the framework's classification. Anything else is the body itself failing,
 * which is PubChem's side, never the caller's: a `SyntaxError` from `JSON.parse`, or a stream
 * that broke off mid-read, which the framework reports as a network error
 * (`FetchNetworkErrorWrapper`) whether the connection dropped or the stream aborted on its own. */
function bodyReadFailure(error: unknown): unknown {
  if (error instanceof McpError && error.data?.errorSource !== 'FetchNetworkErrorWrapper') {
    return error;
  }
  return serviceUnavailable(
    `PubChem response body could not be read: ${error instanceof Error ? error.message : String(error)}`,
    { errorSource: UNREADABLE_BODY },
    error instanceof Error ? { cause: error } : undefined,
  );
}

/** Rebuilds a failure that carries no HTTP status — a timeout, a network error, an abort the
 * caller did not make, or a body that could not be read — into what the caller sees: one fixed
 * message per kind, with the request's host, path, and query left to the server log. The
 * framework names the URL's origin in these messages, and the runtime's own text can quote the
 * host. Any clock can end a request — the call's {@link CALL_BUDGET_MS} budget, running out
 * mid-request or already spent, or one attempt's timer — and all read the same. The code and
 * the retry count carry over; the original stays on `cause`, which never reaches the wire. */
function requestFailure(error: unknown): unknown {
  if (!(error instanceof McpError)) return error;
  const data =
    typeof error.data?.retryAttempts === 'number'
      ? { retryAttempts: error.data.retryAttempts }
      : undefined;
  if (error.code === JsonRpcErrorCode.Timeout) {
    return timeout('PubChem did not respond in time; the request timed out. Retry shortly.', data, {
      cause: error,
    });
  }
  if (error.data?.errorSource === 'FetchNetworkErrorWrapper') {
    // The framework reports `fetch` rejecting with an AbortError that no signal the request
    // carries raised as a network error too: the runtime or the connection ended it. A caller's
    // own cancellation never reaches here — fetchResponse rethrows it first — and a body that
    // broke off mid-read, abort or not, arrives as an unreadable body.
    const message =
      error.data.originalErrorName === 'AbortError'
        ? 'PubChem ended the request before answering. Retry shortly.'
        : 'PubChem could not be reached (network error). Retry shortly.';
    return new McpError(error.code, message, data, { cause: error });
  }
  if (error.data?.errorSource === UNREADABLE_BODY) {
    return serviceUnavailable(
      'PubChem sent a response that could not be read. Retry shortly.',
      data,
      { cause: error },
    );
  }
  return error;
}

/** The framework's transient set, narrowed to this client's policy: an HTTP failure retries
 * only on 5xx, and never when PubChem has rejected the search query itself, which faults
 * identically on every re-send. Network errors and per-attempt timeouts stay transient. */
function isRetryable(error: unknown): boolean {
  const status = error instanceof McpError ? error.data?.status : undefined;
  if (typeof status === 'number' && (status < 500 || faultOf(error) === SEARCH_REJECTED_FAULT)) {
    return false;
  }
  return defaultIsTransient(error);
}

/** Reason on an SDQ answer that is not SDQ data — a refusal, which a retry does not clear. */
const SDQ_UNAVAILABLE = 'sdq_unavailable';

/** Reason on a link_db answer that is not co-occurrence data, which a retry does not clear. */
const LINK_DB_UNAVAILABLE = 'link_db_unavailable';

/** Records a failed PubChem request, with its URL, in the server's own log. The error the
 * caller receives deliberately omits the URL, so this line is the only place an operator can
 * see which route failed. The module `logger` writes server-side only — `ctx.log` would also
 * forward the line to the client as `notifications/message`. */
function logFailedRequest(
  level: 'debug' | 'warning',
  url: string,
  method: string,
  detail: { status: number; fault?: string } | { error: string },
): void {
  const summary = 'status' in detail ? `HTTP ${detail.status}` : detail.error;
  logger[level](
    `PubChem request failed: ${summary}`,
    requestContextService.createRequestContext({
      operation: 'PubChemClient.fetch',
      additionalContext: { url, method, ...detail },
    }),
  );
}

/** Keys a property row by this server's property names: PubChem answers a request for
 * IsomericSMILES under "SMILES" and one for CanonicalSMILES under "ConnectivitySMILES"
 * ({@link PROPERTY_NAME_MAP}). */
function normalizePropertyNames<T extends Record<string, unknown>>(row: T): T {
  const result = {} as Record<string, unknown>;
  for (const [key, value] of Object.entries(row)) {
    result[PROPERTY_NAME_MAP.get(key) ?? key] = value;
  }
  return result as T;
}

function parseFaultMessage(text: string): string | undefined {
  // JSON fault response (most endpoints)
  try {
    const data = JSON.parse(text) as { Fault?: { Code?: string; Message?: string } };
    if (data.Fault?.Message) {
      return `${data.Fault.Code ?? 'Error'}: ${data.Fault.Message}`;
    }
  } catch {
    /* not JSON — try plain-text format below */
  }

  // Plain-text fault response (image endpoint): "Status: 400\nCode: X\nMessage: Y"
  const code = text.match(/^Code:\s*(.+)$/m)?.[1];
  const message = text.match(/^Message:\s*(.+)$/m)?.[1];
  if (code && message) return `${code}: ${message}`;

  return;
}

// ── PUG View Parsing ─────────────────────────────────────────────────

/** The exact PUG View `TOCHeading` each heading-backed xref type is read from. */
const XREF_HEADINGS: Record<HeadingXrefType, string> = {
  CAS: 'CAS',
  EC: 'European Community (EC) Number',
};

/** Recursively search PUG View sections for a heading */
function findSection(sections: PugViewSection[], heading: string): PugViewSection | undefined {
  for (const section of sections) {
    if (section.TOCHeading === heading) return section;
    if (section.Section) {
      const found = findSection(section.Section, heading);
      if (found) return found;
    }
  }
  return;
}

/** The CID a PUG View "Parent Compound" entry opens with: "CID 4091 (Metformin)", or "CID 179068158"
 * alone when that compound has no title. The title is free text and can hold numbers of its own, so
 * only the start is read. Undefined when the text opens with no CID. */
function leadingCid(text: string): number | undefined {
  const cid = Number(/^CID (\d+)\b/.exec(text.trim())?.[1]);
  return cid >= 1 && cid <= MAX_CID ? cid : undefined;
}

/** Extract all text strings from a PUG View section and its children */
function extractStrings(section: PugViewSection): string[] {
  const strings: string[] = [];
  if (section.Information) {
    for (const info of section.Information) {
      if (info.Value.StringWithMarkup) {
        for (const swm of info.Value.StringWithMarkup) {
          if (swm.String) strings.push(swm.String);
        }
      }
    }
  }
  if (section.Section) {
    for (const sub of section.Section) {
      strings.push(...extractStrings(sub));
    }
  }
  return strings;
}

/** A human ATC level-5 code ("N02BA01"). ATCvet codes carry a leading "Q" and never match. */
const ATC_LEVEL5 = /^[A-Z]\d{2}[A-Z]{2}\d{2}$/;

/** One WHO ATC hierarchy string at any level: "<code> - <name>" ("N02 - Analgesics"). */
const ATC_ENTRY = /^([A-Z][0-9A-Z]*) - (.+)$/;

/** Source whose code lists name other drugs' ATC codes beside the compound's own. */
const ESSENTIAL_MEDICINES_SOURCE = 'WHO Model Lists of Essential Medicines';

type AtcCode = CompoundClassification['atcCodes'][number];

/** Parse PUG View's `ATC Code` section into human ATC codes with their hierarchy.
 *
 * Each `Information` entry is one deposit, so entries are read one at a time rather than
 * flattened: a WHO ATC Classification entry is five "<code> - <name>" strings from anatomical
 * group down to substance, and only within one entry do those strings describe the same code.
 * The section also holds bare codes (NORMAN Suspect List Exchange deposits one, listed first),
 * ATCvet blocks whose `Q…` codes never match the human pattern, and WHO Model List of Essential
 * Medicines code lists ("C05AA09; H02AB02; L01AA01"), which can name another drug's code and so
 * never contribute one — a list of a single code is ruled out by its source, not its shape.
 *
 * Codes keep first-appearance order. A hierarchy entry fills a bare code's place, so the
 * bare-listed primary code still gets its description and levels; a code PubChem lists only
 * bare comes back with `description: ""` and `levels: []`. */
function parseAtcCodes(section: PugViewSection, sources: Map<number, string>): AtcCode[] {
  const byCode = new Map<string, AtcCode>();
  for (const info of section.Information ?? []) {
    const strings = (info.Value.StringWithMarkup ?? []).flatMap((swm) =>
      swm.String ? [swm.String.trim()] : [],
    );
    const entries = strings.flatMap((s) => {
      const match = s.match(ATC_ENTRY);
      return match?.[1] && match[2] ? [{ code: match[1], description: match[2].trim() }] : [];
    });
    for (const leaf of entries) {
      if (!ATC_LEVEL5.test(leaf.code) || byCode.get(leaf.code)?.description) continue;
      const levels = entries.filter(
        (e) => e.code.length < leaf.code.length && leaf.code.startsWith(e.code),
      );
      byCode.set(leaf.code, { ...leaf, levels });
    }
    const source = info.ReferenceNumber != null ? sources.get(info.ReferenceNumber) : undefined;
    if (source === ESSENTIAL_MEDICINES_SOURCE) continue;
    for (const code of strings) {
      if (ATC_LEVEL5.test(code) && !byCode.has(code)) {
        byCode.set(code, { code, description: '', levels: [] });
      }
    }
  }
  return [...byCode.values()];
}

/** Parse PUG View's `MeSH Pharmacological Classification` section into MeSH classes.
 *
 * Each `Information` entry is one class: the MeSH heading in `Name`, its scope note as the
 * value. Entries keep PubChem's order. A named entry without a value string gets
 * `description: ""`; one without a name is skipped, since the name is what identifies the
 * class. */
function parseMeshClasses(section: PugViewSection): CompoundClassification['meshClasses'] {
  return (section.Information ?? []).flatMap((info) => {
    const name = info.Name?.trim();
    if (!name) return [];
    const notes = (info.Value.StringWithMarkup ?? []).flatMap((swm) =>
      swm.String ? [swm.String] : [],
    );
    return [{ name, description: notes.join('\n') }];
  });
}

/** Extract description strings paired with their PUG View ReferenceNumber so we can attribute sources. */
function extractDescriptionItems(
  section: PugViewSection,
): Array<{ refNum?: number; text: string }> {
  const items: Array<{ refNum?: number; text: string }> = [];
  if (section.Information) {
    for (const info of section.Information) {
      if (!info.Value.StringWithMarkup) continue;
      for (const swm of info.Value.StringWithMarkup) {
        if (!swm.String) continue;
        items.push(
          info.ReferenceNumber != null
            ? { refNum: info.ReferenceNumber, text: swm.String }
            : { text: swm.String },
        );
      }
    }
  }
  if (section.Section) {
    for (const sub of section.Section) {
      items.push(...extractDescriptionItems(sub));
    }
  }
  return items;
}

/** ReferenceNumber → SourceName for a PUG View record, so its entries can carry attribution. */
function referenceSources(data: PugViewResponse): Map<number, string> {
  return new Map((data.Record.Reference ?? []).map((ref) => [ref.ReferenceNumber, ref.SourceName]));
}

/** Filter to first occurrence of each non-empty key. Empty keys are dropped. */
function dedupByKey<T>(items: T[], keyFn: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const key = keyFn(item);
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const descriptionKey = (item: { text: string }) =>
  item.text.toLowerCase().replace(/\s+/g, ' ').trim();

/** Extract GHS info items from a PUG View section */
function extractGHSInfo(section: PugViewSection): PugViewInformation[] {
  const infos: PugViewInformation[] = [];
  if (section.Information) infos.push(...section.Information);
  if (section.Section) {
    for (const sub of section.Section) {
      infos.push(...extractGHSInfo(sub));
    }
  }
  return infos;
}

/** Parse "H225: Highly flammable..." into { code, statement }.
 *
 * Two upstream annotations sit between the code and the separator, and neither may fail the
 * parse: the depositor-agreement percentage ("H319 (100%): Causes serious eye irritation
 * [Warning …]") and the asterisk marker some depositors append ("H370 **: Causes damage to
 * organs"). Requiring the separator to follow the code immediately discarded every annotated
 * statement, which on records that deposit only the annotated form left the compound with no
 * hazard statements at all.
 *
 * The code itself may carry a subcategory suffix — H350i (by inhalation), H360D/H360FD,
 * H361f/H361fd — naming a narrower classification than its base code, and on some records it
 * is the only form deposited. Allowing up to two trailing letters keeps those as their own
 * entries instead of dropping the statement; a suffixed code is deliberately distinct from
 * its base, so both survive the later dedup-by-code.
 *
 * The annotation group consumes exactly one annotation per iteration, with its leading
 * whitespace attached and the trailing whitespace taken once after the loop. Writing it as
 * `(?:(?:\([^)]*\)|\*+)\s*)*` instead nests `\*+` inside a `*` loop, so a code followed by a
 * run of asterisks and no separator makes the engine try every partition of that run — the
 * same statements match either way, but only this form matches them in linear time.
 *
 * The agreement percentage is returned verbatim ("37.7%", "> 99.9%") as `agreement`: on an
 * ECHA C&L block it is the share of notifying companies that assigned the code, which is what
 * separates a consensus hazard from a minority one. */
function parseCodedStatement(
  text: string,
): { code: string; statement: string; agreement?: string } | undefined {
  const match = text.match(
    /^([HP]\d{3}[A-Za-z]{0,2}(?:\+[HP]\d{3}[A-Za-z]{0,2})*)((?:\s*(?:\([^)]*\)|\*))*)\s*[:\-–]\s*(.+)/,
  );
  if (match?.[1] && match[3]) {
    const agreement = match[2]?.match(/\(([^)]*%)\)/)?.[1]?.trim();
    const parsed = { code: match[1], statement: match[3].trim() };
    return agreement ? { ...parsed, agreement } : parsed;
  }
  const codeOnly = text.match(/^([HP]\d{3}[A-Za-z]{0,2}(?:\+[HP]\d{3}[A-Za-z]{0,2})*)$/);
  if (codeOnly?.[1]) return { code: codeOnly[1], statement: '' };
  return;
}

/** Standard GHS precautionary statement text by P-code. A combined code ("P305+P351+P338") has
 * an entry only where its text differs from its components' texts in order; {@link decodePCode}
 * assembles the rest. Decoding a standardized code to its official text is a lookup, not
 * fabrication — the same static-table decode already applied to pictogram codes.
 * Primary reference: UN GHS Rev. 10 Annex 3 (2023) — the revision PubChem's GHS depositors
 * follow — transcribed verbatim (British-English "vapours", consistent with the H-code text).
 * Codes carrying a free-fill "…" the label author must supply (P501 disposal method, P411
 * temperature, P320/P321 first-aid reference) and codes deleted in Rev. 10 (P201, P202, and the
 * P310–P315 family superseded by P316–P319) are omitted — they fall back to "" and are reported
 * as `decoded: false`. The one placeholder resolved rather than omitted is P264, rendered with
 * its near-universal "hands" body-part fill ("Wash hands thoroughly after handling.") in place
 * of the bare "Wash [and …] …" template — a decode a reader can act on.
 *
 * Codes are added only against Rev. 10 itself. PubChem's own P-code reference
 * (pubchem.ncbi.nlm.nih.gov/ghs) is NOT a usable source despite being the upstream: it is
 * transcribed from an older revision and disagrees with Rev. 10 across this very block —
 * P210 "hot surface", P234 "original container", P240 "Ground/bond …", P242 "Use only
 * non-sparking tools", P243 "…against static discharge" are all pre-Rev.-10 forms.
 *
 * Placeholders get one of three treatments, so read the existing entries before adding a code.
 * Resolved: P264 alone, filled to its near-universal "hands" body-part. Verbatim: P280 and P352
 * keep the standard's own slash-list ("gloves/…/hearing protection/…") and decode true, because
 * the enumeration is itself the guidance. Omitted: codes whose blank only the label author can
 * fill (P501 disposal method, P411 temperature, P320/P321 first-aid reference).
 *
 * P241 is absent for a source reason, not a placeholder one — on shape alone it belongs with
 * the verbatim group. Its Rev. 10 text has not been read from a Rev. 10 source: UNECE serves
 * Annex 3 only as blocked PDFs, and every reachable transcription is older — the same lag that
 * disqualifies PubChem's page above, which disagrees with Rev. 10 on P210/P234/P240/P242/P243
 * in this very block. Adding it from a pre-Rev.-10 transcription would ship safety text this
 * table claims is Rev. 10 and is not. Add it verbatim, alongside P280, once Rev. 10 Annex 3
 * itself is in hand. */
const PRECAUTIONARY_STATEMENTS: Record<string, string> = {
  // General (P1xx)
  P101: 'If medical advice is needed, have product container or label at hand.',
  P102: 'Keep out of reach of children.',
  P103: 'Read carefully and follow all instructions.',
  // Prevention (P2xx) — P201/P202 deleted in Rev. 10 (see docstring), omitted → "".
  P203: 'Obtain, read and follow all safety instructions before use.',
  P210: 'Keep away from heat, hot surfaces, sparks, open flames and other ignition sources. No smoking.',
  P211: 'Do not spray on an open flame or other ignition source.',
  P220: 'Keep away from clothing and other combustible materials.',
  P222: 'Do not allow contact with air.',
  P223: 'Do not allow contact with water.',
  P232: 'Protect from moisture.',
  P233: 'Keep container tightly closed.',
  P234: 'Keep only in original packaging.',
  P235: 'Keep cool.',
  P240: 'Ground and bond container and receiving equipment.',
  P242: 'Use non-sparking tools.',
  P243: 'Take action to prevent static discharges.',
  P244: 'Keep valves and fittings free from oil and grease.',
  P251: 'Do not pierce or burn, even after use.',
  P260: 'Do not breathe dust/fume/gas/mist/vapours/spray.',
  P261: 'Avoid breathing dust/fume/gas/mist/vapours/spray.',
  P262: 'Do not get in eyes, on skin, or on clothing.',
  P263: 'Avoid contact during pregnancy and while nursing.',
  P264: 'Wash hands thoroughly after handling.',
  P265: 'Do not touch eyes.',
  P270: 'Do not eat, drink or smoke when using this product.',
  P271: 'Use only outdoors or with adequate ventilation.',
  P272: 'Contaminated work clothing should not be allowed out of the workplace.',
  P273: 'Avoid release to the environment.',
  P280: 'Wear protective gloves/protective clothing/eye protection/face protection/hearing protection/…',
  P282: 'Wear cold insulating gloves and either face shield or eye protection.',
  P283: 'Wear fire resistant or flame-retardant clothing.',
  P284: 'In case of inadequate ventilation wear respiratory protection.',
  // Response (P3xx)
  P301: 'IF SWALLOWED:',
  P302: 'IF ON SKIN:',
  P303: 'IF ON SKIN (or hair):',
  P304: 'IF INHALED:',
  P305: 'IF IN EYES:',
  P306: 'IF ON CLOTHING:',
  P308: 'IF exposed or concerned:',
  P316: 'Get emergency medical help immediately.',
  P317: 'Get medical help.',
  P318: 'IF exposed or concerned, get medical advice.',
  P319: 'Get medical help if you feel unwell.',
  // P320/P321 omitted — free-fill "(see … on this label)" first-aid reference, → "".
  P330: 'Rinse mouth.',
  P331: 'Do NOT induce vomiting.',
  P332: 'If skin irritation occurs:',
  P333: 'If skin irritation or rash occurs:',
  P334: 'Immerse in cool water [or wrap in wet bandages].',
  P335: 'Brush off loose particles from skin.',
  P337: 'If eye irritation persists:',
  P338: 'Remove contact lenses, if present and easy to do. Continue rinsing.',
  P340: 'Remove person to fresh air and keep comfortable for breathing.',
  P342: 'If experiencing respiratory symptoms:',
  P351: 'Rinse cautiously with water for several minutes.',
  P352: 'Wash with plenty of water/…',
  P353: 'Rinse affected areas with water [or shower].',
  P354: 'Immediately rinse with water for several minutes.',
  P360: 'Rinse immediately contaminated clothing and skin with plenty of water before removing clothes.',
  P361: 'Take off immediately all contaminated clothing.',
  'P361+P364': 'Take off immediately all contaminated clothing and wash it before reuse.',
  P362: 'Take off contaminated clothing.',
  'P362+P364': 'Take off contaminated clothing and wash it before reuse.',
  P363: 'Wash contaminated clothing before reuse.',
  P364: 'And wash it before reuse.',
  P370: 'In case of fire:',
  P372: 'Explosion risk.',
  P373: 'DO NOT fight fire when fire reaches explosives.',
  P375: 'Fight fire remotely due to the risk of explosion.',
  P376: 'Stop leak if safe to do so.',
  P377: 'Leaking gas fire: Do not extinguish, unless leak can be stopped safely.',
  P380: 'Evacuate area.',
  P381: 'In case of leakage, eliminate all ignition sources.',
  P390: 'Absorb spillage to prevent material damage.',
  P391: 'Collect spillage.',
  // Storage (P4xx)
  P402: 'Store in a dry place.',
  P403: 'Store in a well-ventilated place.',
  P404: 'Store in a closed container.',
  P405: 'Store locked up.',
  P407: 'Maintain air gap between stacks or pallets.',
  P410: 'Protect from sunlight.',
  P420: 'Store separately.',
  // Disposal (P5xx)
  P502: 'Refer to manufacturer or supplier for information on recovery or recycling.',
};

/** Matches one P-code — individual ("P261") or combined ("P305+P351+P338"). Greedy on the
 * `+` groups so a combined code is captured whole rather than as its first component. */
const P_CODE_PATTERN = /\bP\d{3}(?:\+P\d{3})*\b/g;

/** A P-code's standard text: its own table entry, else a combined code's component statements in
 * order, which is how Annex 3 §A3.2.5.2 assembles a combined statement. Undefined when any
 * component has no entry — a partial text would drop a condition or an action unannounced. */
function decodePCode(code: string): string | undefined {
  const entry = PRECAUTIONARY_STATEMENTS[code];
  if (entry !== undefined || !code.includes('+')) return entry;
  const parts = code.split('+').map((part) => PRECAUTIONARY_STATEMENTS[part]);
  return parts.includes(undefined) ? undefined : parts.join(' ');
}

/** Parse PubChem's precautionary code list — e.g. "P261, P264+P265, P405, and P501 (click each
 * P-code to see the statement)" — into precautionary statement entries.
 *
 * The list is scanned for P-code shapes rather than split on the delimiter and matched against
 * an anchored pattern. PubChem appends explanatory prose to the list, and an anchored per-token
 * test rejects whichever token the prose is glued to — in practice the final code, silently
 * dropping it from every record (most often P501, the disposal statement). Scanning makes the
 * parse independent of both the delimiter and the wording of the prose, so a change to either
 * costs no data. It also subsumes the terminal Oxford "and" without special-casing it.
 *
 * PubChem deposits precautionary statements as bare codes (no text), so each code is decoded to
 * its standard UN GHS statement by {@link decodePCode}. A code it has no text for (a free-fill
 * placeholder, a Rev. 10-deleted code, or a combined code holding either) yields
 * `statement: ''` with `decoded: false`, so a consumer can tell an undecoded code from a
 * genuinely empty statement. */
function parsePrecautionaryCodes(
  text: string,
): Array<{ code: string; statement: string; decoded: boolean }> {
  const entries: Array<{ code: string; statement: string; decoded: boolean }> = [];
  for (const [code] of text.matchAll(P_CODE_PATTERN)) {
    const statement = decodePCode(code);
    entries.push({ code, statement: statement ?? '', decoded: statement !== undefined });
  }
  return entries;
}

/** Map PubChem pictogram markup strings to human labels */
const PICTOGRAM_LABELS: Record<string, string> = {
  GHS01: 'Explosive',
  GHS02: 'Flammable',
  GHS03: 'Oxidizer',
  GHS04: 'Compressed Gas',
  GHS05: 'Corrosive',
  GHS06: 'Toxic',
  GHS07: 'Irritant',
  GHS08: 'Health Hazard',
  GHS09: 'Environmental Hazard',
};

function parsePictogram(text: string): string {
  for (const [code, label] of Object.entries(PICTOGRAM_LABELS)) {
    if (text.includes(code)) return label;
  }
  return text.replace(/.*\//, '').replace(/\..*/, '');
}

/** Severity order for the top-level signal word. A word outside GHS's two ranks below both,
 * and an absent one below that. */
function signalRank(word: string | undefined): number {
  if (!word) return -1;
  return { danger: 2, warning: 1 }[word.toLowerCase()] ?? 0;
}

/** ECHA's verdict that notifiers found the substance meets no GHS hazard criteria, deposited as
 * a hazard-statement string of its own followed by the line naming the notifier counts. */
const NOT_CLASSIFIED = /^not classified$/i;

/** The boilerplate ECHA appends to its verdict line, pointing at its own website. */
const ECHA_WEBSITE_POINTER = /\s*For more detailed information.*$/s;

type HazardStatement = { code: string; statement: string };
type PrecautionaryStatement = { code: string; statement: string; decoded: boolean };

/** Parse one source's run of GHS `Information` entries into its classification plus the
 * statements it contributes to the record-wide unions. */
function parseGhsBlock(
  entries: PugViewInformation[],
  reference: { SourceName: string; Name?: string } | undefined,
): {
  classification: GHSSourceClassification;
  hazardStatements: HazardStatement[];
  precautionaryStatements: PrecautionaryStatement[];
} {
  let signalWord: string | undefined;
  let summary: string | undefined;
  let verdict: string | undefined;
  let hasVerdict = false;
  const pictograms: string[] = [];
  const hazardStatements: HazardStatement[] = [];
  const hazardCodes: GHSSourceClassification['hazardCodes'] = [];
  const precautionaryStatements: PrecautionaryStatement[] = [];

  for (const info of entries) {
    const name = info.Name?.toLowerCase() ?? '';
    const strings = info.Value.StringWithMarkup?.flatMap((s) => (s.String ? [s.String] : [])) ?? [];

    if (name.includes('signal') && strings[0]) {
      signalWord ??= strings[0];
    } else if (name.includes('pictogram')) {
      const extras =
        info.Value.StringWithMarkup?.flatMap(
          (s) => s.Markup?.map((m) => m.Extra).filter((e): e is string => e != null) ?? [],
        ) ?? [];
      pictograms.push(...(extras.length > 0 ? extras : strings).map(parsePictogram));
    } else if (name.includes('hazard') && name.includes('statement')) {
      for (const s of strings) {
        if (NOT_CLASSIFIED.test(s.trim())) {
          hasVerdict = true;
          continue;
        }
        const parsed = parseCodedStatement(s);
        if (parsed) {
          hazardStatements.push({ code: parsed.code, statement: parsed.statement });
          hazardCodes.push(
            parsed.agreement
              ? { code: parsed.code, agreement: parsed.agreement }
              : { code: parsed.code },
          );
        } else if (hasVerdict) {
          verdict ??= s.replace(ECHA_WEBSITE_POINTER, '').trim();
        }
      }
    } else if (name.includes('precautionary') && name.includes('statement')) {
      // PubChem deposits precautionary statements as a single comma-separated code
      // list (codes only, no text) — not the "Pxxx: text" shape parseCodedStatement
      // expects. Split each list into individual code entries.
      for (const s of strings) {
        precautionaryStatements.push(...parsePrecautionaryCodes(s));
      }
    } else if (name.includes('notifications summary')) {
      summary ??= strings[0];
    }
  }

  const uniqueCodes = dedupByKey(hazardCodes, (h) => h.code);
  const notClassified = hasVerdict && uniqueCodes.length === 0;
  const notifications = notClassified ? (verdict ?? summary) : summary;
  return {
    classification: {
      ...(reference && { source: reference.SourceName }),
      ...(reference?.Name && { sourceRecord: reference.Name }),
      ...(signalWord && { signalWord }),
      pictograms: [...new Set(pictograms)],
      hazardCodes: uniqueCodes,
      ...(notClassified && { notClassified: true as const }),
      ...(notifications && { notifications }),
    },
    hazardStatements,
    precautionaryStatements,
  };
}

/** A gene or protein summary as one display name: the non-blank name parts joined by " - ",
 * then the organism in brackets. Undefined when every name part is blank. */
function summaryLabel(
  parts: Array<string | undefined>,
  taxonomy: string | undefined,
): string | undefined {
  const name = parts
    .map((p) => p?.trim())
    .filter(Boolean)
    .join(' - ');
  if (!name) return;
  return taxonomy?.trim() ? `${name} [${taxonomy.trim()}]` : name;
}

/** Identity key for bioactivity entry dedup within an AID. */
const activityKey = (v: { name?: string; value: number; unit?: string }) =>
  `${v.name ?? ''}|${v.value}|${v.unit ?? ''}`;

/** PubChem's activity outcomes, most decisive first. An outcome outside the list ranks after
 * them, a blank one last. */
const OUTCOME_PRECEDENCE = ['Active', 'Probe', 'Inconclusive', 'Inactive', 'Unspecified'];

const outcomeRank = (outcome: string): number => {
  const rank = OUTCOME_PRECEDENCE.indexOf(outcome);
  if (rank >= 0) return rank;
  return outcome.trim() ? OUTCOME_PRECEDENCE.length : OUTCOME_PRECEDENCE.length + 1;
};

/** The outcome a non-empty set of rows settles on: the most decisive of theirs, the first in
 * table order among equals. Active when any row is Active, as PubChem's own list of a compound's
 * active assays reads its rows. */
const settleOutcome = (outcomes: readonly string[]): string =>
  outcomes.reduce((settled, outcome) =>
    outcomeRank(outcome) < outcomeRank(settled) ? outcome : settled,
  );

/** One target of an AID while the table is read: the record or `otherTargets` entry it fills,
 * every row's outcome, and each distinct value with the outcomes of the rows that carry it. */
interface TargetRows {
  holder: BioactivityRow | AssayTargetActivity;
  outcomes: string[];
  values: Map<string, { entry: ActivityValue; outcomes: string[] }>;
}

/** Give a target the identifiers one of its rows names, keeping any it already has. PubChem lists
 * some targets on a Gene-ID-only row ahead of the row that pairs the Gene ID with an accession. */
function nameTarget(
  holder: TargetRows['holder'],
  accession: string | undefined,
  geneId: number | undefined,
): void {
  if ('aid' in holder) {
    if (accession) holder.targetAccession ??= accession;
    if (geneId) holder.targetGeneId ??= geneId;
  } else {
    if (accession) holder.accession ??= accession;
    if (geneId) holder.geneId ??= geneId;
  }
}

/**
 * Connected components of the accession ↔ Gene ID graph whose edges are the given pairs.
 * One protein's UniProt, RefSeq and GenBank accessions meet through its gene, and one
 * accession deposited against several strain or readthrough genes meets them through it.
 */
function groupTargetPairs(pairs: Iterable<readonly [string, number]>): TargetGroup[] {
  const adjacency = new Map<string, string[]>();
  const link = (from: string, to: string) => {
    const neighbors = adjacency.get(from);
    if (neighbors) neighbors.push(to);
    else adjacency.set(from, [to]);
  };
  for (const [accession, geneId] of pairs) {
    link(`a:${accession}`, `g:${geneId}`);
    link(`g:${geneId}`, `a:${accession}`);
  }

  const groups: TargetGroup[] = [];
  const seen = new Set<string>();
  for (const start of adjacency.keys()) {
    if (seen.has(start)) continue;
    const group: TargetGroup = { accessions: [], geneIds: [] };
    seen.add(start);
    const stack = [start];
    for (let node = stack.pop(); node !== undefined; node = stack.pop()) {
      if (node.startsWith('a:')) group.accessions.push(node.slice(2));
      else group.geneIds.push(Number(node.slice(2)));
      for (const next of adjacency.get(node) ?? []) {
        if (!seen.has(next)) {
          seen.add(next);
          stack.push(next);
        }
      }
    }
    groups.push(group);
  }
  return groups;
}

// ── Client ───────────────────────────────────────────────────────────

export class PubChemClient {
  private readonly pugBase = 'https://pubchem.ncbi.nlm.nih.gov/rest/pug';
  private readonly viewBase = 'https://pubchem.ncbi.nlm.nih.gov/rest/pug_view';
  private readonly sdqBase = 'https://pubchem.ncbi.nlm.nih.gov/sdq/sdqagent.cgi';
  private readonly linkDbBase = 'https://pubchem.ncbi.nlm.nih.gov/link_db/link_db_server.cgi';
  private readonly rateLimiter = new RateLimiter(REQUESTS_PER_SECOND);
  /** Repeated pages and overlapping batches can otherwise queue three requests per missed ion.
   * Keep only definitive misses for one budget's worth of slots, keyed by a fixed-size digest. */
  private readonly missingIonSpellings = new TtlCache<string, true>(
    CALL_BUDGET_MS,
    (CALL_BUDGET_MS / 1000) * REQUESTS_PER_SECOND,
  );
  /** Whether each CID is live, as {@link getLiveStatus} last read it. */
  private readonly liveCache = new TtlCache<number, boolean>(STATUS_TTL_MS, STATUS_CACHE_MAX);
  /** The CID PubChem answered for each CID, itself included, as {@link getPreferredCids} last
   * read it. */
  private readonly preferredCache = new TtlCache<number, number>(STATUS_TTL_MS, STATUS_CACHE_MAX);
  /** Each CID's parent compound, null for a CID with none, as {@link getParentCid} last read it. */
  private readonly parentCache = new TtlCache<number, number | null>(
    STATUS_TTL_MS,
    STATUS_CACHE_MAX,
  );
  /** Each assay type's AID list, sorted ascending, as {@link downloadTypeList} last read it. The
   * client is one per process, so every call shares these. */
  private readonly typeLists = new TtlCache<AssayListType, Int32Array>(
    ASSAY_TYPE_LIST_TTL_MS,
    ASSAY_LIST_TYPES.length,
  );
  /** The download in flight for each assay type, joined by every call that needs that list
   * before it lands; dropped when it settles, so a failed download is never kept. */
  private readonly typeListDownloads = new Map<AssayListType, Promise<Int32Array>>();

  // ── Core HTTP ────────────────────────────────────────────────────

  /** Shared HTTP core: one PubChem request, end to end, and its body read by `read`. Every
   * fetch variant runs on this one resilience contract, so the divergence that left
   * fetchBinary without retry or a clean timeout (#16) cannot recur.
   *
   * The request draws on its call's {@link CALL_BUDGET_MS} budget: whatever the call has left
   * bounds the rate-limit wait, each attempt's headers and body (capped at
   * {@link ATTEMPT_TIMEOUT_MS} per attempt), and the backoff, and expires as a `Timeout`; a call
   * with nothing left fails the request before it is sent. The body is read inside the attempt,
   * so a response that stalls after its headers is bounded too. One retry, after 1 s — or after
   * the `Retry-After` PubChem names, up to 30 s, when the budget still covers it — on a 5xx
   * (except a rejected search query), a network error (an abort the caller did not make
   * included), an attempt timeout, or a body that could not be read; any other non-2xx fails at
   * once, carrying PubChem's parsed fault on `data.fault` when the body states one. A failure
   * with no HTTP status reaches the caller as {@link requestFailure} rebuilds it, with nothing of
   * the request in it. A `sideLookup` request gets the lesser of the call's remaining budget and
   * {@link SIDE_LOOKUP_MS}, and no retry.
   *
   * `init.signal` is the caller's cancellation, and identifies the call whose budget the request
   * draws on. Once it aborts — queued for a slot, mid-fetch, mid-body, or in the backoff — the
   * request ends with `RequestCancelled`: no retry, and no failed-request log, since nothing
   * failed upstream. */
  private async fetchResponse<T>(
    url: string,
    { signal, sideLookup, yields, reserveMs = 0, ...init }: FetchInit,
    read: (response: Response) => Promise<T>,
  ): Promise<T> {
    const method = init.method ?? 'GET';
    const context = requestContextService.createRequestContext({
      operation: 'PubChemClient.fetch',
      additionalContext: { url, method },
    });
    try {
      const budgetLeftMs = callBudgetLeft(signal) - reserveMs;
      if (budgetLeftMs <= 0) {
        throw timeout(
          `The call spent its ${CALL_BUDGET_MS - reserveMs}ms budget before this request.`,
        );
      }
      return await withRetry(
        async (attempt) => {
          await this.rateLimiter.acquire(attempt.signal, yields);
          let response: Response;
          try {
            response = await fetchWithTimeout(
              url,
              Math.min(ATTEMPT_TIMEOUT_MS, attempt.remainingMs),
              context,
              {
                ...init,
                signal: attempt.signal,
                expectedStatuses: HTTP_ERROR_STATUSES,
                errorBodyLimit: ERROR_BODY_LIMIT,
              },
            );
          } catch (error) {
            throw isHttpFailure(error) ? pubChemHttpError(error) : error;
          }
          try {
            return await read(response);
          } catch (error) {
            throw bodyReadFailure(error);
          }
        },
        {
          operation: 'PubChem request',
          context,
          ...(signal && { signal }),
          deadlineMs: sideLookup ? Math.min(budgetLeftMs, SIDE_LOOKUP_MS) : budgetLeftMs,
          maxRetries: sideLookup ? 0 : 1,
          baseDelayMs: 1000,
          jitter: 0,
          isTransient: isRetryable,
        },
      );
    } catch (error) {
      // The caller withdrew the call: whatever shape the abort took on the way out, it is over.
      if (signal?.aborted) throw cancellation(signal.reason);

      const status = error instanceof McpError ? error.data?.status : undefined;
      if (error instanceof McpError && typeof status === 'number') {
        const fault = faultOf(error);
        // A 404 is routine — most callers read it as "no data" — so it logs below warning.
        logFailedRequest(status === 404 ? 'debug' : 'warning', url, method, {
          status,
          ...(fault && { fault }),
        });
        throw exhaustedHttpFailure(error, status, fault);
      }
      logFailedRequest('warning', url, method, {
        error: error instanceof Error ? error.message : String(error),
      });
      throw requestFailure(error);
    }
  }

  /** Parsed inside the attempt, so a body that is not JSON is retried and fails as
   * {@link requestFailure} reports an unreadable body. */
  private fetchJson<T>(url: string, init: FetchInit): Promise<T> {
    return this.fetchResponse(
      url,
      init,
      async (response) => JSON.parse(await response.text()) as T,
    );
  }

  /** A property request's rows, read inside the attempt like {@link fetchJson}. A 2xx whose JSON
   * holds no property table (a fault envelope sent with HTTP 200), or a row that is not an
   * object, fails as an unreadable body, so it is retried like one and reaches a side lookup's
   * caller as PubChem's failure. */
  private fetchPropertyRows(
    url: string,
    init: FetchInit,
  ): Promise<PropertyTableResponse['PropertyTable']['Properties']> {
    return this.fetchResponse(url, init, async (response) => {
      const data = JSON.parse(await response.text()) as Partial<PropertyTableResponse>;
      const rows: unknown = data.PropertyTable?.Properties;
      if (!Array.isArray(rows) || !rows.every((row) => typeof row === 'object' && row !== null)) {
        throw new Error('the response holds no property table');
      }
      return rows as PropertyTableResponse['PropertyTable']['Properties'];
    });
  }

  private fetchBinary(url: string, signal: AbortSignal | undefined): Promise<ArrayBuffer> {
    return this.fetchResponse(url, { signal }, (response) => response.arrayBuffer());
  }

  /** Fetch a text/plain body (e.g. an SDF record). Non-2xx is classified and thrown. */
  private fetchText(url: string, signal: AbortSignal | undefined): Promise<string> {
    return this.fetchResponse(url, { signal }, (response) => response.text());
  }

  // ── CID Resolution ──────────────────────────────────────────────

  /** Fetch CID list, with automatic ListKey polling for async searches.
   *
   * `maxRecords` carries a bounded search's cap into the ListKey retrieval. A search that
   * answers synchronously is already bounded by the `MaxRecords` on its own URL, but that
   * bound lives in the request, not the ListKey — so an async answer would otherwise return
   * the full match set and the caller would read PubChem's ceiling as a real count. Omitted
   * for identifier lookups, which are unbounded by design. */
  private async fetchCids(url: string, init: FetchInit, maxRecords?: number): Promise<number[]> {
    try {
      const data = await this.fetchJson<CidListResponse | ListKeyResponse>(url, init);
      if ('Waiting' in data) return this.pollListKey(data.Waiting.ListKey, maxRecords, init.signal);
      return realCids(data.IdentifierList.CID);
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
  }

  /** Poll a PubChem ListKey until results are ready.
   *
   * `listkey_count` asks PubChem to trim the page; the slice enforces the same bound
   * locally, so the caller's saturation test holds whether or not the parameter is honored.
   * A cancellation ends the wait before the next poll. */
  private async pollListKey(
    listKey: string,
    maxRecords: number | undefined,
    signal: AbortSignal | undefined,
    maxAttempts = 20,
  ): Promise<number[]> {
    const query = maxRecords === undefined ? '' : `?listkey_count=${maxRecords}`;
    const pollUrl = `${this.pugBase}/compound/listkey/${listKey}/cids/JSON${query}`;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      await sleep(1500, signal);
      try {
        const data = await this.fetchJson<CidListResponse | ListKeyResponse>(pollUrl, { signal });
        if ('Waiting' in data) continue;
        const cids = realCids(data.IdentifierList.CID);
        return maxRecords === undefined ? cids : cids.slice(0, maxRecords);
      } catch (error) {
        if (isNotFound(error)) return [];
        throw error;
      }
    }
    throw new Error('PubChem async search timed out after polling');
  }

  /** Resolve one caller-supplied identifier to its CIDs; [] when PubChem has no match.
   *
   * The identifier is the only variable in these requests, so an HTTP 400 is PubChem rejecting
   * that identifier — for SMILES or InChI, a string it cannot standardize into a structure,
   * including well-formed SMILES it cannot process such as a "*" wildcard atom and an InChI
   * whose case was changed. It is re-thrown as a
   * ValidationError tagged `identifier_rejected`, so a batch caller can set that one input
   * aside. Every other failure — 5xx, rate limit, timeout — keeps its own classification. */
  private async lookupIdentifier(url: string, init: FetchInit): Promise<number[]> {
    try {
      return await this.fetchCids(url, init);
    } catch (error) {
      if (!isBadRequest(error)) throw error;
      throw queryRejected(
        error,
        'PubChem could not interpret the identifier.',
        'identifier_rejected',
      );
    }
  }

  searchByName(name: string, signal?: AbortSignal): Promise<number[]> {
    return this.lookupIdentifier(
      `${this.pugBase}/compound/name/${encodeURIComponent(name)}/cids/JSON`,
      { signal },
    );
  }

  /** Return the evidence for a printed ion in the name lookup itself. A synonym alone
   * cannot distinguish a stoichiometric count from a charge (Ca₂+ also finds Ca+2). */
  async searchIonByName(name: string, signal: AbortSignal) {
    if (signal.aborted) throw cancellation(signal.reason);
    const key = hash('sha256', name);
    if (this.missingIonSpellings.get(key)) return [];
    const url = `${this.pugBase}/compound/name/${encodeURIComponent(name)}/property/MolecularFormula,Charge/JSON`;
    try {
      // Even if all spellings stall, the other CIDs still need their status and properties.
      const rows = await this.fetchPropertyRows(url, { signal, reserveMs: SIDE_LOOKUP_MS });
      return rows.flatMap(({ CID, MolecularFormula, Charge }) => {
        if (CID === 0) return [];
        if (
          !Number.isInteger(CID) ||
          CID < 1 ||
          typeof MolecularFormula !== 'string' ||
          !MolecularFormula ||
          typeof Charge !== 'number' ||
          !Number.isInteger(Charge)
        ) {
          throw serviceUnavailable(
            'PubChem omitted the CID, molecular formula or charge needed to identify an ion.',
          );
        }
        return [{ cid: CID, formula: MolecularFormula, charge: Charge }];
      });
    } catch (error) {
      if (isNotFound(error)) {
        if (faultOf(error)?.startsWith('PUGREST.NotFound:'))
          this.missingIonSpellings.set(key, true);
        return [];
      }
      if (!isBadRequest(error)) throw error;
      throw queryRejected(
        error,
        'PubChem could not interpret the identifier.',
        'identifier_rejected',
      );
    }
  }

  searchBySmiles(smiles: string, signal?: AbortSignal): Promise<number[]> {
    return this.lookupIdentifier(`${this.pugBase}/compound/smiles/cids/JSON`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ smiles }).toString(),
      signal,
    });
  }

  /** InChI is case-sensitive and carries `/`, so it is POSTed exactly as given — PubChem's
   * path form answers an InChI with HTTP 400 "Missing structure string". */
  searchByInchi(inchi: string, signal?: AbortSignal): Promise<number[]> {
    return this.lookupIdentifier(`${this.pugBase}/compound/inchi/cids/JSON`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ inchi }).toString(),
      signal,
    });
  }

  searchByInchiKey(inchikey: string, signal?: AbortSignal): Promise<number[]> {
    return this.lookupIdentifier(
      `${this.pugBase}/compound/inchikey/${encodeURIComponent(inchikey)}/cids/JSON`,
      { signal },
    );
  }

  /** Formula search, bounded server-side by `maxRecords`.
   *
   * `MaxRecords` is mandatory rather than optional because an unbounded fast search moves
   * PubChem's entire match set: a benzoic-acid substructure query returns 1,000,000 CIDs in
   * 16.3 MB, which is PubChem's own ceiling rather than a real count. Callers ask for the
   * window they will actually use.
   *
   * A response shorter than `maxRecords` is the complete match set; a response of exactly
   * `maxRecords` is saturated, and the true total is not recoverable — PubChem returns the
   * CID list alone, with no match count beside it. Callers that need to distinguish the two
   * compare the returned length against the cap they passed. */
  searchByFormula(
    formula: string,
    allowOther: boolean,
    maxRecords: number,
    signal?: AbortSignal,
  ): Promise<number[]> {
    const params = new URLSearchParams({ MaxRecords: String(maxRecords) });
    if (allowOther) params.set('AllowOtherElements', 'true');
    return mapRejectedSearch(
      this.fetchCids(
        `${this.pugBase}/compound/fastformula/${encodeURIComponent(formula)}/cids/JSON?${params}`,
        { signal },
        maxRecords,
      ),
      'PubChem could not run the formula search on this formula.',
      'Write the formula in Hill notation with valid element symbols and no line breaks or other control characters, for example "C6H12O6" or "CaH2O2".',
    );
  }

  /** Substructure, superstructure, and 2D-similarity search, bounded server-side by
   * `maxRecords`. Same cap contract as {@link searchByFormula}; a query PubChem cannot search
   * on throws `search_query_rejected` the same way. */
  searchByStructure(
    mode: 'substructure' | 'superstructure' | 'similarity',
    query: string,
    queryType: 'smiles' | 'cid',
    threshold: number | undefined,
    maxRecords: number,
    signal?: AbortSignal,
  ): Promise<number[]> {
    const endpoint =
      mode === 'similarity'
        ? 'fastsimilarity_2d'
        : mode === 'substructure'
          ? 'fastsubstructure'
          : 'fastsuperstructure';

    const params = new URLSearchParams({ MaxRecords: String(maxRecords) });
    if (mode === 'similarity') params.set('Threshold', String(threshold ?? 90));

    if (queryType === 'cid') {
      return mapRejectedSearch(
        this.fetchCids(
          `${this.pugBase}/compound/${endpoint}/cid/${query}/cids/JSON?${params}`,
          { signal },
          maxRecords,
        ),
        `PubChem could not run the ${mode} search on CID ${query}.`,
        `Confirm CID ${query} exists with pubchem_get_compound_details, or pass the structure as a SMILES query with queryType "smiles".`,
      );
    }

    // POST for SMILES to avoid encoding issues
    const url = `${this.pugBase}/compound/${endpoint}/smiles/cids/JSON?${params}`;
    return mapRejectedSearch(
      this.fetchCids(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ smiles: query }).toString(),
          signal,
        },
        maxRecords,
      ),
      `PubChem could not run the ${mode} search on this SMILES.`,
      'Check the SMILES syntax (balanced ring closures and parentheses, valid element symbols) and remove any "*" wildcard atoms, which PubChem structure search does not accept.',
    );
  }

  // ── Compound Data ───────────────────────────────────────────────

  /** One property row per CID PubChem has a record for, in one request. `sideLookup` runs the
   * request as a best-effort side lookup ({@link SIDE_LOOKUP_MS}, no retry) for a caller that
   * answers without it. */
  async getProperties(
    cids: number[],
    properties: string[],
    signal?: AbortSignal,
    lookup: { sideLookup?: true } = {},
  ): Promise<Array<Record<string, unknown> & { CID: number }>> {
    if (cids.length === 0 || properties.length === 0) return [];

    const [url, init] = this.cidBatchLookup(
      cids,
      `property/${properties.join(',')}`,
      '',
      signal,
      lookup,
    );
    const rows = await this.fetchPropertyRows(url, init);

    // PubChem returns different field names than the request names for some properties.
    // Normalize so consumers see the names they requested.
    return rows.map(normalizePropertyNames);
  }

  /** The `Fingerprint2D` of the compound a SMILES describes, from one best-effort side lookup
   * ({@link SIDE_LOOKUP_MS}, no retry), with the CID PubChem matched it to. PubChem answers a
   * structure it has no record of with CID 0 and no fingerprint, and publishes none for such a
   * structure elsewhere. POSTed, as {@link searchBySmiles} sends a SMILES. */
  async getSmilesFingerprint(
    smiles: string,
    signal?: AbortSignal,
  ): Promise<{ cid?: number; fingerprint?: string }> {
    const [row] = await this.fetchPropertyRows(
      `${this.pugBase}/compound/smiles/property/Fingerprint2D/JSON`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ smiles }).toString(),
        signal,
        sideLookup: true,
      },
    );
    return {
      ...(row && { cid: row.CID }),
      ...(typeof row?.Fingerprint2D === 'string' && { fingerprint: row.Fingerprint2D }),
    };
  }

  /** A request for `operation` over a batch of CIDs: the CIDs in the path up to 50, POSTed in the
   * body past that, clear of URL length limits. `query` follows the operation in either form.
   * `sideLookup` runs it as a best-effort side lookup ({@link SIDE_LOOKUP_MS}, no retry); without
   * it, it is a request of the call's own, on the call's budget with its retry. */
  private cidBatchLookup(
    cids: number[],
    operation: string,
    query: string,
    signal: AbortSignal | undefined,
    { sideLookup }: { sideLookup?: true } = {},
  ): [string, FetchInit] {
    const reach = { signal, ...(sideLookup && { sideLookup }) };
    if (cids.length <= 50) {
      return [`${this.pugBase}/compound/cid/${cids.join(',')}/${operation}/JSON${query}`, reach];
    }
    return [
      `${this.pugBase}/compound/cid/${operation}/JSON${query}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ cid: cids.join(',') }).toString(),
        ...reach,
      },
    ];
  }

  /** Whether each CID is live, from one side lookup over the batch (#105). PubChem marks a CID
   * non-live once no live substance links to it any more, and lists it with no SID; a batch of
   * only such CIDs draws a 404 "No SIDs found", so every CID in it reads as non-live. PubChem
   * answers a CID it has no record of the same way, so callers send only CIDs it has a record
   * of. A CID the answer leaves out gets no entry: its status is unknown. Throws when PubChem
   * fails the lookup or answers without a SID list. The body lists every SID of every live CID,
   * about 3 MB for 100 heavily deposited compounds, which PubChem sends compressed. A CID read
   * in the last {@link STATUS_TTL_MS} is answered from that read, and only the rest are sent: no
   * request when none are left. */
  async getLiveStatus(cids: number[], signal?: AbortSignal): Promise<Map<number, boolean>> {
    const status = new Map<number, boolean>();
    const batch: number[] = [];
    for (const cid of new Set(cids)) {
      const live = this.liveCache.get(cid);
      if (live === undefined) batch.push(cid);
      else status.set(cid, live);
    }
    if (batch.length === 0) return status;
    const [url, init] = this.cidBatchLookup(batch, 'sids', '', signal, { sideLookup: true });
    let rows: SidListResponse['InformationList']['Information'];
    try {
      rows = await this.fetchResponse(url, init, async (response) => {
        const data = JSON.parse(await response.text()) as Partial<SidListResponse>;
        const information: unknown = data.InformationList?.Information;
        if (
          !Array.isArray(information) ||
          !information.every(
            (row) =>
              typeof row === 'object' &&
              row !== null &&
              typeof row.CID === 'number' &&
              (row.SID === undefined || Array.isArray(row.SID)),
          )
        ) {
          throw new Error('the response holds no SID list');
        }
        return information as SidListResponse['InformationList']['Information'];
      });
    } catch (error) {
      if (!isNotFound(error) || !faultOf(error)?.includes('No SIDs found')) throw error;
      rows = batch.map((CID) => ({ CID }));
    }
    const sent = new Set(batch);
    for (const row of rows) {
      if (!sent.has(row.CID)) continue;
      const live = row.SID !== undefined && row.SID.length > 0;
      this.liveCache.set(row.CID, live);
      status.set(row.CID, live);
    }
    return status;
  }

  /** The CID PubChem prefers in place of each given CID, from one side lookup over the batch
   * (#105): an entry for each CID PubChem answers with another CID. PubChem answers one CID per
   * CID sent, in order and with repeats kept — a live CID, and a non-live one it names no
   * replacement for, with itself — so an answer of any other length cannot be matched to the
   * CIDs sent, and fails as unreadable. Throws when PubChem fails the lookup. A CID read in the
   * last {@link STATUS_TTL_MS} is answered from that read, and only the rest are sent: no request
   * when none are left. */
  async getPreferredCids(cids: number[], signal?: AbortSignal): Promise<Map<number, number>> {
    const answered = new Map<number, number>();
    const batch: number[] = [];
    for (const cid of new Set(cids)) {
      const answer = this.preferredCache.get(cid);
      if (answer === undefined) batch.push(cid);
      else answered.set(cid, answer);
    }
    if (batch.length > 0) {
      const [url, init] = this.cidBatchLookup(batch, 'cids', '?cids_type=preferred', signal, {
        sideLookup: true,
      });
      // Each CID sent with the CID PubChem answers for it, itself included.
      const pairs = await this.fetchResponse(url, init, async (response) => {
        const data = JSON.parse(await response.text()) as Partial<CidListResponse>;
        const answer: unknown = data.IdentifierList?.CID;
        if (
          !Array.isArray(answer) ||
          answer.length !== batch.length ||
          !answer.every((cid) => Number.isInteger(cid) && cid > 0)
        ) {
          throw new Error('the response holds no preferred CID for each CID sent');
        }
        return batch.map((cid, i): [number, number] => [cid, answer[i]]);
      });
      for (const [cid, answer] of pairs) {
        this.preferredCache.set(cid, answer);
        answered.set(cid, answer);
      }
    }
    return new Map([...answered].filter(([cid, answer]) => answer !== cid));
  }

  /** The CID PubChem gives as a compound's parent, from one side lookup on PUG View: for a salt,
   * mixture, or ion, the component PubChem treats as the important part of the molecule. PUG REST
   * has no batched route to it: `cids_type=parent` answered 404 for every CID tried (2026-12-14),
   * so a call sends one request per compound. They yield the rate limit to every other request:
   * otherwise one call's lookups would run out the time limit of another call's status read.
   *
   * Null when PubChem gives none: its 404 "No data found", a compound it names as its own parent,
   * and its 404 "No record found", for a CID it has no record of. Throws when PubChem fails the
   * lookup, any other 404 included, or answers 2xx with no CID to read, so a caller can tell a
   * parent it could not read from none. A CID read in the last {@link STATUS_TTL_MS} is answered
   * from that read, "none" included, with no request. */
  async getParentCid(cid: number, signal?: AbortSignal): Promise<number | null> {
    const read = this.parentCache.get(cid);
    if (read !== undefined) return read;
    let parent: number | null;
    try {
      parent = await this.fetchResponse(
        `${this.viewBase}/data/compound/${cid}/JSON?heading=Parent+Compound`,
        { signal, sideLookup: true, yields: true },
        async (response) => {
          const data = JSON.parse(await response.text()) as Partial<PugViewResponse>;
          const section = findSection(data.Record?.Section ?? [], 'Parent Compound');
          for (const text of section ? extractStrings(section) : []) {
            const named = leadingCid(text);
            if (named !== undefined) return named === cid ? null : named;
          }
          throw new Error('the response names no parent CID');
        },
      );
    } catch (error) {
      const noParent = isNotFound(error) && faultOf(error)?.includes('No data found');
      if (!noParent && !isMissingRecord(error)) throw error;
      parent = null;
    }
    this.parentCache.set(cid, parent);
    return parent;
  }

  /** Every synonym PubChem lists for each CID, from one request over the batch (#119), keyed by
   * the CID each entry of the answer names: an entry for each CID sent that has a synonym.
   * PubChem answers one entry per CID sent, a CID with no synonym or no record as its CID alone,
   * and a batch where no CID has a synonym with a 404 "No synonyms found", read as none for any.
   * Any other 404 fails, as does an answer holding no synonym list. A request of the call's own,
   * not a side lookup: it draws on the call's budget, with its retry. Each CID is sent once; no
   * CIDs, no request. */
  async getSynonyms(cids: number[], signal?: AbortSignal): Promise<Map<number, string[]>> {
    const synonyms = new Map<number, string[]>();
    const batch = [...new Set(cids)];
    if (batch.length === 0) return synonyms;
    const [url, init] = this.cidBatchLookup(batch, 'synonyms', '', signal);
    let rows: SynonymResponse['InformationList']['Information'];
    try {
      rows = await this.fetchResponse(url, init, async (response) => {
        const data = JSON.parse(await response.text()) as Partial<SynonymResponse>;
        const information: unknown = data.InformationList?.Information;
        if (
          !Array.isArray(information) ||
          !information.every(
            (row) =>
              typeof row === 'object' &&
              row !== null &&
              typeof row.CID === 'number' &&
              (row.Synonym === undefined ||
                (Array.isArray(row.Synonym) &&
                  row.Synonym.every((name: unknown) => typeof name === 'string'))),
          )
        ) {
          throw new Error('the response holds no synonym list');
        }
        return information as SynonymResponse['InformationList']['Information'];
      });
    } catch (error) {
      if (isNotFound(error) && faultOf(error)?.includes('No synonyms found for the given CID(s)')) {
        return synonyms;
      }
      throw error;
    }
    const sent = new Set(batch);
    for (const { CID, Synonym } of rows) {
      if (sent.has(CID) && Synonym !== undefined && Synonym.length > 0) synonyms.set(CID, Synonym);
    }
    return synonyms;
  }

  async getImage(
    cid: number,
    size: 'small' | 'large' = 'large',
    signal?: AbortSignal,
  ): Promise<ArrayBuffer> {
    const sizeParam = size === 'small' ? '?image_size=small' : '?image_size=large';
    try {
      return await this.fetchBinary(`${this.pugBase}/compound/cid/${cid}/PNG${sizeParam}`, signal);
    } catch (error) {
      // The image endpoint returns binary, so absence can't be a structured success like
      // the other per-CID tools — surface a typed not-found instead. The recovery hint comes
      // from the `cid_not_found` entry each calling definition declares.
      if (isNotFound(error)) {
        throw notFound(`No PubChem compound found for CID ${cid}.`, {
          cid,
          reason: 'cid_not_found',
        });
      }
      throw error;
    }
  }

  async getXrefs(
    cid: number,
    xrefType: string,
    signal?: AbortSignal,
  ): Promise<(string | number)[]> {
    try {
      const data = await this.fetchJson<XrefResponse>(
        `${this.pugBase}/compound/cid/${cid}/xrefs/${xrefType}/JSON`,
        { signal },
      );
      const info = data.InformationList.Information[0];
      if (!info) return [];
      const values = info[xrefType];
      if (!Array.isArray(values)) return [];
      const ids = values as (string | number)[];
      /** PubChem sorts numeric IDs as strings ("10027656" before "1003266"), so its order is
       * neither oldest nor newest. Numeric types are sorted before any caller windows them:
       * PubMed IDs descending, a recency proxy since PMIDs are assigned roughly in time order;
       * the rest ascending. String types (registry numbers, registry IDs, patents, depositor
       * names) keep PubChem's order. */
      if (ids.every((id): id is number => typeof id === 'number')) {
        ids.sort(xrefType === 'PubMedID' ? (a, b) => b - a : (a, b) => a - b);
      }
      /** SourceName holds one depositor name per substance record, in SID order, so a source that
       * deposited several records repeats. Each name is kept once, where it first appears, exactly
       * as served (edge whitespace included); the other types arrive without repeats. */
      if (xrefType === 'SourceName') return [...new Set(ids)];
      return ids;
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
  }

  // ── PUG View ────────────────────────────────────────────────────

  /** Read a compound's depositor-attested CAS or EC numbers from their PUG View heading.
   *
   * Each `Information` entry under the heading is one source record's deposit. Every distinct
   * value is kept with the number of source records that deposited it — a `ReferenceNumber`
   * counts once per value, an entry without one as a record of its own — ordered most-attested
   * first, ties in first-appearance order. One source can deposit several records, so the count
   * is records, not distinct source names. Records can disagree, so the list is not reduced to
   * one value.
   *
   * Only the section whose `TOCHeading` matches exactly is read, and only its own entries: a
   * neighbouring or nested heading ("Deprecated CAS", "Related CAS") is a different list. A 404
   * — a real compound without the heading, or a CID with no record — is an empty list. */
  async getHeadingXrefs(
    cid: number,
    type: HeadingXrefType,
    signal?: AbortSignal,
  ): Promise<Array<{ id: string; sourceCount: number }>> {
    const heading = XREF_HEADINGS[type];
    try {
      const data = await this.fetchJson<PugViewResponse>(
        `${this.viewBase}/data/compound/${cid}/JSON?${new URLSearchParams({ heading })}`,
        { signal },
      );
      const section = findSection(data.Record.Section ?? [], heading);
      const sources = new Map<string, Set<number | PugViewInformation>>();
      for (const info of section?.Information ?? []) {
        for (const swm of info.Value.StringWithMarkup ?? []) {
          // An entry without a String carries no value; skipped, as extractStrings does.
          const id = swm.String?.trim();
          if (!id) continue;
          const attesting = sources.get(id) ?? new Set();
          attesting.add(info.ReferenceNumber ?? info);
          sources.set(id, attesting);
        }
      }
      // Array.prototype.sort is stable, so equal counts keep the Map's first-appearance order.
      return [...sources]
        .map(([id, attesting]) => ({ id, sourceCount: attesting.size }))
        .sort((a, b) => b.sourceCount - a.sourceCount);
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
  }

  async getDescription(
    cid: number,
    signal?: AbortSignal,
  ): Promise<Array<{ source?: string; text: string }>> {
    try {
      const data = await this.fetchJson<PugViewResponse>(
        `${this.viewBase}/data/compound/${cid}/JSON?heading=Record+Description`,
        { signal },
      );

      const sections = data.Record.Section;
      if (!sections) return [];

      const descSection = findSection(sections, 'Record Description');
      if (!descSection) return [];

      const refToSource = referenceSources(data);
      const raw = extractDescriptionItems(descSection);
      const deduped = dedupByKey(raw, descriptionKey);
      return deduped.map((item) => {
        const source = item.refNum != null ? refToSource.get(item.refNum) : undefined;
        return source ? { source, text: item.text } : { text: item.text };
      });
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
  }

  /** Fetch a compound's GHS classification.
   *
   * Reports "this CID has no PubChem record" separately from "this compound has no deposited
   * GHS classification" — a nonexistent CID and a real compound without safety data are
   * different answers that call for different follow-up, and both used to surface as an
   * absent result.
   *
   * PubChem deposits one classification per source — EU harmonised, the ECHA C&L aggregate,
   * single-company ECHA notifications, NITE-CMC revisions — each a run of `Information` entries
   * sharing a `ReferenceNumber`. Each run is kept as its own classification, attributed through
   * that number rather than to `Record.Reference[0]`, which is not necessarily a GHS
   * contributor. The record-wide unions (pictograms, hazard and precautionary statements) are
   * kept alongside, and the record-wide signal word is the most severe any source assigns, so
   * it does not depend on the order PubChem lists the sources in. */
  async getSafetyData(cid: number, signal?: AbortSignal): Promise<SafetyLookup> {
    try {
      const data = await this.fetchJson<PugViewResponse>(
        `${this.viewBase}/data/compound/${cid}/JSON?heading=GHS+Classification`,
        { signal },
      );

      const sections = data.Record.Section;
      if (!sections) return { status: 'no_ghs_data' };

      const ghsSection = findSection(sections, 'GHS Classification');
      if (!ghsSection) return { status: 'no_ghs_data' };

      const blocks = new Map<number | undefined, PugViewInformation[]>();
      for (const info of extractGHSInfo(ghsSection)) {
        const block = blocks.get(info.ReferenceNumber);
        if (block) block.push(info);
        else blocks.set(info.ReferenceNumber, [info]);
      }
      const references = new Map(
        (data.Record.Reference ?? []).map((ref) => [ref.ReferenceNumber, ref]),
      );

      const result: GHSClassification = {
        classifications: [],
        pictograms: [],
        hazardStatements: [],
        precautionaryStatements: [],
      };
      for (const [refNum, entries] of blocks) {
        const parsed = parseGhsBlock(
          entries,
          refNum === undefined ? undefined : references.get(refNum),
        );
        const { classification } = parsed;
        result.pictograms.push(...classification.pictograms);
        result.hazardStatements.push(...parsed.hazardStatements);
        result.precautionaryStatements.push(...parsed.precautionaryStatements);
        // A run that deposits only notes or P-codes is not a classification of its own.
        if (
          classification.signalWord ||
          classification.pictograms.length > 0 ||
          classification.hazardCodes.length > 0 ||
          classification.notClassified
        ) {
          result.classifications.push(classification);
        }
      }

      // Deduplicate across depositors
      result.pictograms = [...new Set(result.pictograms)];
      result.hazardStatements = dedupByKey(result.hazardStatements, (h) => h.code);
      result.precautionaryStatements = dedupByKey(result.precautionaryStatements, (p) => p.code);

      for (const { signalWord: word } of result.classifications) {
        if (word && signalRank(word) > signalRank(result.signalWord)) result.signalWord = word;
      }
      const sources = [
        ...new Set(result.classifications.flatMap((c) => (c.source ? [c.source] : []))),
      ];
      if (sources.length > 0) result.source = sources.join('; ');

      if (result.signalWord || result.pictograms.length > 0 || result.hazardStatements.length > 0) {
        return { status: 'ok', ghs: result };
      }
      return result.classifications.some((c) => c.notClassified)
        ? { status: 'not_classified', ghs: result }
        : { status: 'no_ghs_data' };
    } catch (error) {
      if (isMissingRecord(error)) return { status: 'cid_not_found' };
      if (isNotFound(error)) return { status: 'no_ghs_data' };
      throw error;
    }
  }

  async getClassification(
    cid: number,
    signal?: AbortSignal,
  ): Promise<CompoundClassification | null> {
    try {
      const data = await this.fetchJson<PugViewResponse>(
        `${this.viewBase}/data/compound/${cid}/JSON?heading=Pharmacology+and+Biochemistry`,
        { signal },
      );

      const sections = data.Record.Section;
      if (!sections) return null;

      const result: CompoundClassification = {
        atcCodes: [],
        fdaClasses: [],
        fdaMechanisms: [],
        meshClasses: [],
      };

      // FDA Pharmacological Classification — PubChem emits two redundant shapes
      // (either alone covers all classes):
      //   individual: "<Type> [TAG] - <Name>"        (name after the dash)
      //   combined:   "<Name> [TAG]; <Name> [TAG]; …" (name before the tag)
      // Bucket EPC → fdaClasses, MoA → fdaMechanisms; CS/PE have no output field.
      const fdaSection = findSection(sections, 'FDA Pharmacological Classification');
      if (fdaSection) {
        for (const s of extractStrings(fdaSection)) {
          for (const entry of s.split(';')) {
            const trimmed = entry.trim();
            if (!trimmed) continue;
            const individual = trimmed.match(/^.+\[(\w+)\]\s*-\s*(.+)$/);
            const tagAtEnd = individual ? null : trimmed.match(/^(.+?)\s*\[(\w+)\]$/);
            const tag = individual?.[1] ?? tagAtEnd?.[2];
            const name = (individual?.[2] ?? tagAtEnd?.[1])?.trim();
            if (!tag || !name) continue;
            if (tag === 'EPC') result.fdaClasses.push(name);
            else if (tag === 'MoA') result.fdaMechanisms.push(name);
          }
        }
        result.fdaClasses = [...new Set(result.fdaClasses)];
        result.fdaMechanisms = [...new Set(result.fdaMechanisms)];
      }

      // MeSH Pharmacological Classification
      const meshSection = findSection(sections, 'MeSH Pharmacological Classification');
      if (meshSection) {
        result.meshClasses = parseMeshClasses(meshSection);
      }

      // ATC Code
      const atcSection = findSection(sections, 'ATC Code');
      if (atcSection) {
        result.atcCodes = parseAtcCodes(atcSection, referenceSources(data));
      }

      const hasData =
        result.fdaClasses.length > 0 ||
        result.fdaMechanisms.length > 0 ||
        result.meshClasses.length > 0 ||
        result.atcCodes.length > 0;
      return hasData ? result : null;
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  // ── Bioactivity ─────────────────────────────────────────────────

  async getAssaySummary(cid: number, signal?: AbortSignal): Promise<AssaySummary> {
    try {
      const data = await this.fetchJson<AssaySummaryTableResponse>(
        `${this.pugBase}/compound/cid/${cid}/assaysummary/JSON`,
        { signal },
      );
      return this.parseAssayTable(data);
    } catch (error) {
      if (isNotFound(error)) return { rows: [], targetGroups: [] };
      throw error;
    }
  }

  private parseAssayTable(data: AssaySummaryTableResponse): AssaySummary {
    const columns = data.Table.Columns.Column;
    const rows = data.Table.Row;

    // Build column index lookup — exact match
    const col = (name: string) => columns.indexOf(name);
    // Prefix match for columns with embedded units like "Activity Value [uM]"
    const colPrefix = (prefix: string) => columns.findIndex((c) => c.startsWith(prefix));

    const aidIdx = col('AID');
    const nameIdx = col('Assay Name');
    const outcomeIdx = col('Activity Outcome');
    const targetAccIdx = col('Target Accession');
    const geneIdIdx = col('Target GeneID');
    const actValueIdx = colPrefix('Activity Value');
    const actNameIdx = col('Activity Name');
    const assayTypeIdx = col('Assay Type');
    const pmidIdx = col('PubMed ID');

    // Extract unit from column name if present, e.g. "Activity Value [uM]" → "uM"
    const actValueUnit =
      actValueIdx >= 0 ? (columns[actValueIdx]?.match(/\[(.+)\]/)?.[1] ?? '') : '';

    const targetOf = (cell: (string | number | null)[]) => {
      const accession =
        targetAccIdx >= 0 && cell[targetAccIdx] ? String(cell[targetAccIdx]) : undefined;
      const rawGeneId = geneIdIdx >= 0 && cell[geneIdIdx] != null ? Number(cell[geneIdIdx]) : NaN;
      return { accession, geneId: rawGeneId > 0 ? rawGeneId : undefined };
    };

    // Every row naming both identifiers pairs them, whichever row of its AID it is.
    const targetPairs: Array<[string, number]> = [];
    for (const { Cell: cell } of rows) {
      const { accession, geneId } = targetOf(cell);
      if (accession && geneId) targetPairs.push([accession, geneId]);
    }
    const targetGroups = groupTargetPairs(targetPairs);
    const groupIndex = new Map<string, number>();
    for (const [i, group] of targetGroups.entries()) {
      for (const accession of group.accessions) groupIndex.set(`a:${accession}`, i);
      for (const geneId of group.geneIds) groupIndex.set(`g:${geneId}`, i);
    }
    // Rows of one AID name the same target when their identifiers fall in one group — a row
    // missing one identifier, or naming another of the protein's accessions — or are equal.
    const targetKey = (accession: string | undefined, geneId: number | undefined): string => {
      const node = accession ? `a:${accession}` : geneId ? `g:${geneId}` : '';
      const group = groupIndex.get(node);
      return group === undefined ? node : `group:${group}`;
    };

    // One record per AID. Its first target fills the record; each further target the AID's
    // rows name joins otherTargets, and each target takes the first accession and the first Gene
    // ID its rows name. A target's rows — one per substance tested and measurement — settle its
    // outcome once all are read, and every activity value stays with the target its row names,
    // tagged with its rows' outcome when that differs from the target's. The assay type and
    // PubMed IDs describe the AID, so every row contributes to them whichever target it names.
    const byAid = new Map<
      number,
      { row: BioactivityRow; targets: Map<string, TargetRows>; pmids: Set<number> }
    >();

    for (const { Cell: cell } of rows) {
      const aid = Number(cell[aidIdx]);
      if (!aid || Number.isNaN(aid)) continue;

      const { accession, geneId } = targetOf(cell);
      const outcome = String(cell[outcomeIdx] ?? '');
      const key = targetKey(accession, geneId);

      let assay = byAid.get(aid);
      if (!assay) {
        const row: BioactivityRow = {
          aid,
          assayName: String(cell[nameIdx] ?? ''),
          outcome,
          activityValues: [],
        };
        const first: TargetRows = { holder: row, outcomes: [], values: new Map() };
        assay = { row, targets: new Map([[key, first]]), pmids: new Set() };
        byAid.set(aid, assay);
      }
      let target = assay.targets.get(key);
      if (!target) {
        const other: AssayTargetActivity = { outcome, activityValues: [] };
        assay.row.otherTargets ??= [];
        assay.row.otherTargets.push(other);
        target = { holder: other, outcomes: [], values: new Map() };
        assay.targets.set(key, target);
      }
      nameTarget(target.holder, accession, geneId);
      target.outcomes.push(outcome);

      const assayType = assayTypeIdx >= 0 ? String(cell[assayTypeIdx] ?? '') : '';
      if (assayType.trim()) assay.row.assayType ??= assayType;
      // A blank cell coerces to 0 and fails the positivity check with any other non-ID.
      const pmid = pmidIdx >= 0 ? Number(cell[pmidIdx] ?? '') : 0;
      if (Number.isSafeInteger(pmid) && pmid > 0) assay.pmids.add(pmid);

      // Collect activity value if present — omit name/unit when genuinely unknown.
      // Empty cells in PubChem's table arrive as "" (not null); Number("") is 0, which
      // would otherwise produce a misleading "Value: 0 uM". Skip blanks before coercion.
      if (actValueIdx < 0) continue;
      const rawValue = cell[actValueIdx];
      if (rawValue == null || String(rawValue).trim().length === 0) continue;
      const value = Number(rawValue);
      if (!Number.isFinite(value)) continue;

      const entry: ActivityValue = { value };
      const rawName = actNameIdx >= 0 ? cell[actNameIdx] : null;
      if (rawName != null && String(rawName).trim().length > 0) {
        entry.name = String(rawName);
      }
      if (actValueUnit) entry.unit = actValueUnit;

      const entryKey = activityKey(entry);
      const seen = target.values.get(entryKey);
      if (seen) seen.outcomes.push(outcome);
      else target.values.set(entryKey, { entry, outcomes: [outcome] });
    }

    const records = [...byAid.values()].map(({ row, targets, pmids }) => {
      // A value two rows share is listed once, untagged when either row has the target's outcome.
      for (const { holder, outcomes, values } of targets.values()) {
        holder.outcome = settleOutcome(outcomes);
        holder.activityValues = [...values.values()].map(({ entry, outcomes: carried }) =>
          carried.includes(holder.outcome) ? entry : { ...entry, outcome: settleOutcome(carried) },
        );
      }
      // PMIDs highest first — a recency proxy, since PubMed assigns them roughly in time order.
      if (pmids.size > 0) row.pmids = [...pmids].sort((a, b) => b - a);
      return row;
    });
    return { rows: records, targetGroups };
  }

  // ── Assay Search ────────────────────────────────────────────────

  /** Every AID PubChem lists for a target; [] when it has none.
   *
   * The target type is a fixed enum, so an HTTP 400 is PubChem refusing the query itself — its
   * front end answers a path segment carrying a line break, another C0 control other than tab
   * and NUL, or DEL with one. It is re-thrown as a ValidationError tagged
   * `target_query_rejected`. NUL draws the front end's 404, and a tab, a C1 control, U+2028, or
   * U+2029 reaches PUG REST and comes back as its 404 — both a match-nothing — so no local
   * filter stands in for this mapping. */
  async searchAssaysByTarget(
    targetType: string,
    query: string,
    signal?: AbortSignal,
  ): Promise<number[]> {
    // PubChem API expects "accession" not "proteinaccession"
    const apiTargetType = targetType === 'proteinaccession' ? 'accession' : targetType;
    try {
      const data = await this.fetchJson<AidListResponse>(
        `${this.pugBase}/assay/target/${apiTargetType}/${encodeURIComponent(query)}/aids/JSON`,
        { signal },
      );
      return data.IdentifierList.AID;
    } catch (error) {
      if (isNotFound(error)) return [];
      if (isBadRequest(error)) {
        throw queryRejected(
          error,
          'PubChem could not interpret the target identifier.',
          'target_query_rejected',
        );
      }
      throw error;
    }
  }

  /** The AIDs of `aids` that PubChem lists under any of `types`, in their order in `aids` (#113).
   * Each type's list is read once and kept for {@link ASSAY_TYPE_LIST_TTL_MS} for every call; a
   * call that needs a list already downloading waits for that download under its own `signal` and
   * budget, and withdrawing leaves the download running for the calls still waiting. */
  async filterAssaysByType(
    aids: number[],
    types: readonly AssayListType[],
    signal?: AbortSignal,
  ): Promise<number[]> {
    const lists = await awaitShared(
      () => Promise.all(types.map((type) => this.typeList(type))),
      signal,
    );
    return aids.filter((aid) => lists.some((list) => includesSorted(list, aid)));
  }

  /** One assay type's sorted AID list: the kept copy, the download in flight, or a new download. */
  private typeList(type: AssayListType): Promise<Int32Array> {
    const kept = this.typeLists.get(type);
    if (kept) return Promise.resolve(kept);
    let download = this.typeListDownloads.get(type);
    if (!download) {
      download = this.downloadTypeList(type).finally(() => this.typeListDownloads.delete(type));
      this.typeListDownloads.set(type, download);
    }
    return download;
  }

  /** Reads every AID PubChem lists for an assay type and keeps it, sorted ascending. Runs as a
   * call of its own — no caller's signal, a budget of its own — since every call needing the list
   * waits on this one read. A body that holds no AID list fails as unreadable, and is retried. */
  private async downloadTypeList(type: AssayListType): Promise<Int32Array> {
    const list = await this.fetchResponse(
      `${this.pugBase}/assay/type/${type}/aids/JSON`,
      { signal: undefined },
      async (response) => {
        const aids: unknown = (JSON.parse(await response.text()) as Partial<AidListResponse>)
          .IdentifierList?.AID;
        if (!Array.isArray(aids) || !aids.every(Number.isInteger)) {
          throw new Error('the response holds no AID list');
        }
        // PubChem sends a type's list in no particular order; sorted, it is searched by halving.
        return Int32Array.from(aids).sort();
      },
    );
    this.typeLists.set(type, list);
    return list;
  }

  /** One page of a CID list PubChem stores behind a ListKey (`list_return=listkey`): `count`
   * CIDs from `offset`, in the list's own order, without moving the rest of it. Every search
   * that answers with a stored list pages through here. No page is requested at or past the
   * list's end, which PubChem answers with HTTP 500. A list PubChem stopped counting at
   * {@link LISTKEY_SIZE_CAP} comes back `capped`: more match, but only its first `Size` entries
   * can be paged. */
  private async readListKeyPage(
    list: StoredCidListResponse['IdentifierList'],
    offset: number,
    count: number,
    signal: AbortSignal | undefined,
  ): Promise<CidListPage> {
    const capped = list.Size >= LISTKEY_SIZE_CAP;
    if (offset >= list.Size) return { total: list.Size, cids: [], capped };
    const params = new URLSearchParams({
      listkey_start: String(offset),
      listkey_count: String(count),
    });
    const page = await this.fetchJson<CidListResponse>(
      `${this.pugBase}/compound/listkey/${list.ListKey}/cids/JSON?${params}`,
      { signal },
    );
    return { total: list.Size, cids: page.IdentifierList.CID, capped };
  }

  /** One page of the compounds an assay tested (or found active), paged from the list PubChem
   * stores for it (see {@link readListKeyPage}). A tested-CID list runs to 305,439 entries
   * (AID 2551).
   *
   * Returns null when PubChem has no live assay with that AID. An assay with no CIDs of the
   * requested kind is an empty page with total 0 — PubChem answers both with HTTP 404 and
   * only the fault message tells them apart. */
  async getAssayCidPage(
    aid: number,
    activeOnly: boolean,
    offset: number,
    count: number,
    signal?: AbortSignal,
  ): Promise<CidListPage | null> {
    const cidsType = activeOnly ? 'active' : 'all';
    let data: StoredCidListResponse;
    try {
      data = await this.fetchJson<StoredCidListResponse>(
        `${this.pugBase}/assay/aid/${aid}/cids/JSON?cids_type=${cidsType}&list_return=listkey`,
        { signal },
      );
    } catch (error) {
      if (!isNotFound(error)) throw error;
      if (faultOf(error)?.includes(NO_LIVE_AIDS_FAULT)) return null;
      return { total: 0, cids: [], capped: false };
    }
    return this.readListKeyPage(data.IdentifierList, offset, count, signal);
  }

  /** The record status PubChem lists for an assay — "Live", "Revoked", or another such as on
   * hold — as PubChem writes it, with the record's title, from one best-effort side lookup
   * ({@link SIDE_LOOKUP_MS}, no retry) on PUG View. PUG REST answers a revoked AID as it answers
   * one never issued, with 404 {@link NO_LIVE_AIDS_FAULT}; PUG View still holds the revoked
   * record, its status, and its title — for a revoked assay, the one description left of it.
   *
   * Null when PubChem has no record of the AID: PUG View's 404 (a real AID it holds no section
   * for answers 400). A 2xx with no status string fails as an unreadable body, like every other
   * failure, so a caller can tell a status it could not read from an AID never issued. A missing
   * or blank title leaves `name` absent. */
  async getAssayStatus(aid: number, signal?: AbortSignal): Promise<AssayRecordStatus | null> {
    try {
      return await this.fetchResponse(
        `${this.viewBase}/data/bioassay/${aid}/JSON?heading=Status`,
        { signal, sideLookup: true },
        async (response) => {
          const data = JSON.parse(await response.text()) as Partial<PugViewResponse>;
          const section = findSection(data.Record?.Section ?? [], 'Status');
          const status = section && extractStrings(section).find((s) => s.trim().length > 0);
          if (!status) throw new Error('the response holds no assay status');
          const name = data.Record?.RecordTitle;
          return typeof name === 'string' && name.trim().length > 0 ? { status, name } : { status };
        },
      );
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  /** One page of the compounds whose `massType` lies in the inclusive window `[min, max]`, from
   * PUG REST's mass-range search, paged from the list PubChem stores for it (see
   * {@link readListKeyPage}) in PubChem's order, which is not by distance from any mass. A
   * 0.001 Da window at 180.063 holds 1,182 CIDs; a few Da near 300 reach {@link LISTKEY_SIZE_CAP}.
   *
   * PubChem answers an empty window, a negative bound, and an inverted window alike, with HTTP
   * 404 "Search returned no hits", so callers validate the window first and any 404 reads as an
   * empty page. A search PubChem cannot finish in time — HTTP 504 `PUGREST.Timeout`, or the
   * call's budget running out while it runs, the shape a window hundreds of Da wide takes once
   * the retry waits out a second 504 — keeps its `Timeout` code and data, reads as one message
   * either way, and is tagged `mass_search_timeout`, whose recovery is a narrower window rather
   * than the plain retry a generic timeout suggests. */
  async getMassRangeCidPage(
    massType: MassType,
    min: number,
    max: number,
    offset: number,
    count: number,
    signal?: AbortSignal,
  ): Promise<CidListPage> {
    let data: StoredCidListResponse;
    try {
      data = await this.fetchJson<StoredCidListResponse>(
        `${this.pugBase}/compound/${massType}/range/${min}/${max}/cids/JSON?list_return=listkey`,
        { signal },
      );
    } catch (error) {
      if (isNotFound(error)) return { total: 0, cids: [], capped: false };
      if (error instanceof McpError && error.code === JsonRpcErrorCode.Timeout) {
        throw new McpError(
          error.code,
          'PubChem did not finish the mass search in time.',
          { ...error.data, reason: 'mass_search_timeout' },
          { cause: error },
        );
      }
      throw error;
    }
    return this.readListKeyPage(data.IdentifierList, offset, count, signal);
  }

  // ── Entity Summaries ────────────────────────────────────────────

  /** The records of one summary answer, `{ <kind>Summaries: { <kind>Summary: [...] } }`, read
   * inside the attempt like {@link fetchPropertyRows}: a 2xx holding no such list, or an assay
   * record naming no AID to match it by, fails as an unreadable body, never as "no record". */
  private fetchSummaryRecords(
    kind: 'Assay' | 'Gene' | 'Protein' | 'Taxonomy',
    path: string,
    signal: AbortSignal | undefined,
  ): Promise<Record<string, unknown>[]> {
    return this.fetchResponse(
      `${this.pugBase}${path}/summary/JSON`,
      { signal },
      async (response) => {
        const data = JSON.parse(await response.text()) as Record<
          string,
          Record<string, unknown> | undefined
        >;
        const records: unknown = data[`${kind}Summaries`]?.[`${kind}Summary`];
        if (
          !Array.isArray(records) ||
          !records.every(
            (record) =>
              typeof record === 'object' &&
              record !== null &&
              (kind !== 'Assay' || typeof record.AID === 'number'),
          )
        ) {
          throw new Error('the response holds no summary list');
        }
        return records;
      },
    );
  }

  /** The summary record of each AID PubChem has a live assay for, from one request over the batch
   * (#120), keyed by AID. PubChem leaves an AID with no live assay (revoked, or never issued) out
   * of a 200 without a marker, and answers a batch of only such AIDs with 404
   * {@link NO_LIVE_AIDS_FAULT}: either way that AID has no entry, and {@link getAssayStatus} tells
   * the two apart. Any other failure is the batch's, since it cannot be pinned to one AID. Each
   * AID is sent once; no AIDs, no request. A record's `Target` list comes in an order that varies
   * between identical requests. */
  async getAssaySummariesByAid(
    aids: number[],
    signal?: AbortSignal,
  ): Promise<Map<number, Record<string, unknown>>> {
    const sent = new Set(aids);
    if (sent.size === 0) return new Map();
    const path = `/assay/aid/${[...sent].join(',')}`;
    let records: Record<string, unknown>[];
    try {
      records = await this.fetchSummaryRecords('Assay', path, signal);
    } catch (error) {
      if (isNotFound(error) && faultOf(error)?.includes(NO_LIVE_AIDS_FAULT)) return new Map();
      throw error;
    }
    return new Map(
      records
        .map((record) => [record.AID as number, record] as const)
        .filter(([aid]) => sent.has(aid)),
    );
  }

  /** The summary record of one gene, protein, or taxon; null when PubChem has none. */
  async getEntitySummary(
    entityType: 'gene' | 'protein' | 'taxonomy',
    identifier: string | number,
    signal?: AbortSignal,
  ): Promise<Record<string, unknown> | null> {
    const [kind, route] = (
      {
        gene: ['Gene', 'gene/geneid'],
        protein: ['Protein', 'protein/accession'],
        taxonomy: ['Taxonomy', 'taxonomy/taxid'],
      } as const
    )[entityType];
    try {
      const path = `/${route}/${encodeURIComponent(String(identifier))}`;
      const [record] = await this.fetchSummaryRecords(kind, path, signal);
      return record ?? null;
    } catch (error) {
      if (isNotFound(error)) return null;
      // PubChem returns HTTP 400 (not 404) for nonexistent entity IDs in some endpoints
      if (isBadRequest(error)) return null;
      throw error;
    }
  }

  // ── Interactions ────────────────────────────────────────────────

  /** Fetch drug-drug, drug-food, chemical-target, and/or patent-cooccurrence interactions for a
   * compound. Drug-drug data lives in PubChem's SDQ `drugbankddi` external table; drug-food is
   * inline PUG View text; target entries are rolled up from the compound's assay summary, one
   * per molecular target; patent-cooccurrence entries are the compounds PubChem's Patent
   * Co-occurrence panel names beside it, read from the panel's link_db service. Each kind reads
   * a window of `maxEntries` entries starting at `offset` records into that kind's own stream;
   * absent data for a kind contributes an empty page rather than erroring, and a CID PubChem has
   * no record for marks the drug-food page `recordMissing`. A failed kind is reported in
   * `failedKinds` beside the kinds that answered; a cancellation fails the whole call. */
  async getInteractions(
    cid: number,
    kinds: InteractionKind[],
    maxEntries: number,
    offset: number,
    signal?: AbortSignal,
  ): Promise<InteractionsResult> {
    // Per-kind isolation: a failure in one source (upstream parse error, timeout, network)
    // must not discard the kinds that succeeded. Failures are reported, not thrown (#21).
    // Page state is recorded per kind from that kind's own result, so a failing kind leaves
    // the others' continuation signals untouched rather than zeroing them.
    const settled = await Promise.allSettled(
      kinds.map((kind) => this.getInteractionsForKind(cid, kind, maxEntries, offset, signal)),
    );
    // A cancelled kind is not a failed source — reporting it as one would hand a withdrawn
    // call a partial result.
    if (signal?.aborted) throw cancellation(signal.reason);
    const entries: InteractionEntry[] = [];
    const pages: InteractionKindPage[] = [];
    const failedKinds: InteractionsResult['failedKinds'] = [];
    kinds.forEach((kind, i) => {
      const result = settled[i];
      if (result?.status === 'fulfilled') {
        const {
          entries: kindEntries,
          totalRecords,
          recordsConsumed,
          namesUnavailable,
          recordMissing,
        } = result.value;
        entries.push(...kindEntries);
        pages.push({
          kind,
          returnedCount: kindEntries.length,
          totalRecords,
          recordsConsumed,
          ...(namesUnavailable && { namesUnavailable }),
          ...(recordMissing && { recordMissing }),
        });
      } else if (result?.status === 'rejected') {
        const reason = result.reason;
        const typed = reason instanceof McpError ? reason.data?.reason : undefined;
        failedKinds.push({
          kind,
          message: reason instanceof Error ? reason.message : String(reason),
          ...((typed === SDQ_UNAVAILABLE || typed === LINK_DB_UNAVAILABLE) && { reason: typed }),
          // fetchResponse wraps every transport failure in an McpError, so anything else is a
          // parse of a fully read body, which a re-send returns unchanged.
          retryable: reason instanceof McpError && defaultIsTransient(reason),
        });
      }
    });
    return { entries, pages, failedKinds };
  }

  private getInteractionsForKind(
    cid: number,
    kind: InteractionKind,
    maxEntries: number,
    offset: number,
    signal: AbortSignal | undefined,
  ): Promise<InteractionKindFetch> {
    switch (kind) {
      case 'drug-drug':
        return this.getDrugDrugInteractions(cid, maxEntries, offset, signal);
      case 'drug-food':
        return this.getDrugFoodInteractions(cid, maxEntries, offset, signal);
      case 'target':
        return this.getTargetInteractions(cid, maxEntries, offset, signal);
      case 'patent-cooccurrence':
        return this.getPatentCooccurrences(cid, maxEntries, offset, signal);
    }
  }

  private async getDrugDrugInteractions(
    cid: number,
    maxEntries: number,
    offset: number,
    signal: AbortSignal | undefined,
  ): Promise<InteractionKindFetch> {
    const { rows, totalCount } = await this.fetchSdq(
      'drugbankddi',
      cid,
      ['cid', 'name2', 'descr'],
      maxEntries,
      offset,
      signal,
    );
    const entries: InteractionEntry[] = [];
    for (const row of rows) {
      const text = typeof row.descr === 'string' ? row.descr : '';
      if (!text) continue;
      const entry: InteractionEntry = { kind: 'drug-drug', source: 'DrugBank', text };
      if (typeof row.name2 === 'string' && row.name2) entry.partner = row.name2;
      entries.push(entry);
    }
    return {
      entries,
      totalRecords: await this.resolveSdqTotal(
        'drugbankddi',
        cid,
        rows.length,
        totalCount,
        offset,
        signal,
      ),
      recordsConsumed: rows.length,
    };
  }

  /** One entry per molecular target the compound's assays name, rolled up from the assay summary
   * pubchem_get_bioactivity reads (see {@link rollUpTargets}). The page divides the ordered
   * targets, so a record is a target and records and entries are 1:1. The unit is the table's
   * own `Activity Value [uM]` column.
   *
   * The summary table carries no target names. The page's names come from at most two batched
   * lookups, one gene summary and one protein summary, run beside each other as side lookups
   * ({@link SIDE_LOOKUP_MS}, no retry), so a hung lookup never holds the call's other kinds for
   * the rest of its budget. They only label entries: a lookup that fails or runs out of time
   * leaves its entries the identifier alone and sets `namesUnavailable`, and an ID PubChem has
   * no summary for keeps its identifier without one. A cancellation still fails the call. */
  private async getTargetInteractions(
    cid: number,
    maxEntries: number,
    offset: number,
    signal: AbortSignal | undefined,
  ): Promise<InteractionKindFetch> {
    const targets = rollUpTargets(await this.getAssaySummary(cid, signal));
    const page = targets.slice(offset, offset + maxEntries);

    const geneIds = page.flatMap((t) =>
      t.identifier.kind === 'gene' ? [t.identifier.geneId] : [],
    );
    const accessions = page.flatMap((t) =>
      t.identifier.kind === 'accession' ? [t.identifier.accession] : [],
    );
    // Each failed request is already in the server log, with its URL, from fetchResponse.
    const [genes, proteins] = await Promise.allSettled([
      geneIds.length > 0 ? this.getGeneNames(geneIds, signal) : new Map<number, string>(),
      accessions.length > 0 ? this.getProteinNames(accessions, signal) : new Map<string, string>(),
    ]);
    if (signal?.aborted) throw cancellation(signal.reason);
    const nameOf = (id: TargetIdentifier): string | undefined => {
      if (id.kind === 'gene')
        return genes.status === 'fulfilled' ? genes.value.get(id.geneId) : undefined;
      return proteins.status === 'fulfilled' ? proteins.value.get(id.accession) : undefined;
    };

    const entries = page.map((t): InteractionEntry => {
      const id = identifierLabel(t.identifier);
      const group = t.groupGeneIdCount ? `group of ${t.groupGeneIdCount} Gene IDs` : undefined;
      const name = nameOf(t.identifier);
      const partner = name
        ? `${name} (${group ? `${id}, ${group}` : id})`
        : group
          ? `${id} (${group})`
          : id;
      return { kind: 'target', partner, source: 'PubChem BioAssay', text: targetStatement(t) };
    });
    const namesUnavailable = genes.status === 'rejected' || proteins.status === 'rejected';
    return {
      entries,
      totalRecords: targets.length,
      recordsConsumed: page.length,
      ...(namesUnavailable && { namesUnavailable: true as const }),
    };
  }

  /** Display names for Gene IDs, from one batched gene summary request: `EGFR - epidermal growth
   * factor receptor [Homo sapiens (human)]`. Keyed by the returned ID — PubChem drops IDs it has
   * no gene for and reorders the rest; a request it can match nothing in (404) is an empty map. */
  private async getGeneNames(
    geneIds: number[],
    signal: AbortSignal | undefined,
  ): Promise<Map<number, string>> {
    try {
      const data = await this.fetchJson<GeneSummaryResponse>(
        `${this.pugBase}/gene/geneid/${geneIds.join(',')}/summary/JSON`,
        { signal, sideLookup: true },
      );
      return new Map(
        data.GeneSummaries.GeneSummary.flatMap((g) => {
          const label = summaryLabel([g.Symbol, g.Name], g.Taxonomy);
          return label ? [[g.GeneID, label] as const] : [];
        }),
      );
    } catch (error) {
      if (isNotFound(error)) return new Map();
      throw error;
    }
  }

  /** Display names for protein accessions, from one batched protein summary request, with the
   * same keying and omissions as {@link getGeneNames}. */
  private async getProteinNames(
    accessions: string[],
    signal: AbortSignal | undefined,
  ): Promise<Map<string, string>> {
    try {
      const data = await this.fetchJson<ProteinSummaryResponse>(
        `${this.pugBase}/protein/accession/${accessions.map(encodeURIComponent).join(',')}/summary/JSON`,
        { signal, sideLookup: true },
      );
      return new Map(
        data.ProteinSummaries.ProteinSummary.flatMap((p) => {
          const label = summaryLabel([p.Name], p.Taxonomy);
          return label ? [[p.ProteinAccession, label] as const] : [];
        }),
      );
    } catch (error) {
      if (isNotFound(error)) return new Map();
      throw error;
    }
  }

  private async getDrugFoodInteractions(
    cid: number,
    maxEntries: number,
    offset: number,
    signal: AbortSignal | undefined,
  ): Promise<InteractionKindFetch> {
    const empty: InteractionKindFetch = { entries: [], totalRecords: 0, recordsConsumed: 0 };
    try {
      const data = await this.fetchJson<PugViewResponse>(
        `${this.viewBase}/data/compound/${cid}/JSON?heading=Drug-Food+Interactions`,
        { signal },
      );
      const sections = data.Record.Section;
      if (!sections) return empty;
      const section = findSection(sections, 'Drug-Food Interactions');
      if (!section) return empty;

      const refToSource = referenceSources(data);

      // PUG View returns the whole section inline, so the deduped item list is the complete
      // record stream and the page is a plain slice of it.
      const items = dedupByKey(extractDescriptionItems(section), descriptionKey);
      const page = items.slice(offset, offset + maxEntries);
      return {
        entries: page.map((item) => {
          const source = item.refNum != null ? refToSource.get(item.refNum) : undefined;
          return { kind: 'drug-food', source: source ?? 'PubChem', text: item.text };
        }),
        totalRecords: items.length,
        recordsConsumed: page.length,
      };
    } catch (error) {
      // The one interaction request whose 404 tells a CID with no record apart from a compound
      // without drug-food data (see isMissingRecord); both are an empty page.
      if (isMissingRecord(error)) return { ...empty, recordMissing: true };
      if (isNotFound(error)) return empty;
      throw error;
    }
  }

  /** Query a PubChem SDQ external table for a single CID, projecting only the columns the
   * caller maps. Projection keeps payloads small and excludes the free-text `citations` column
   * whose unescaped quotes make PubChem emit invalid JSON (#20).
   *
   * Uses SDQ's `select` projection rather than `download`: the `SDQOutputSet` envelope it
   * answers with carries `totalCount` — the records matching the query across all pages —
   * beside the requested window, which is the only way to tell a full page from the last one.
   * `start` is 1-based upstream; `offset` here is zero-based like every other paging input.
   *
   * Only a JSON body carrying `SDQOutputSet` is an SDQ answer; SDQ reports "no rows" inside
   * that envelope (`eNoHitsFound`, `totalCount` 0), never as an HTTP status. Anything else —
   * a non-2xx the retry policy does not treat as transient (404 included), an HTML page at 200
   * (the reCAPTCHA wall), JSON without the envelope — throws `sdq_unavailable`: the service is
   * not answering with data, and a retry does not change that. The error names the status,
   * never the page. A transient failure (5xx, rate limit, timeout) keeps its own class. A
   * rejected query is reported, never read as "no data": the `status.error` check covers it
   * inside a 2xx body, and a JSON-shaped body that fails to parse throws with a snippet. */
  private async fetchSdq(
    collection: string,
    cid: number,
    columns: string[],
    limit: number,
    offset: number,
    signal: AbortSignal | undefined,
  ): Promise<{ rows: Array<Record<string, unknown>>; totalCount: number }> {
    const query = JSON.stringify({
      select: columns,
      collection,
      where: { ands: [{ cid: String(cid) }] },
      start: offset + 1,
      limit,
    });
    const url = `${this.sdqBase}?infmt=json&outfmt=json&query=${encodeURIComponent(query)}`;

    // Rejections that bypass fetchResponse's failure logging, so they log here.
    const reject = (message: string, data: Record<string, unknown>): never => {
      logFailedRequest('warning', url, 'GET', { error: message });
      throw serviceUnavailable(message, data);
    };

    // A refusal: `sdq_unavailable`, not retryable, carrying no part of the body.
    const unavailable = (answered: string, status?: number): never =>
      reject(
        `PubChem's SDQ service answered ${answered} instead of SDQ data for collection "${collection}".`,
        {
          reason: SDQ_UNAVAILABLE,
          retryable: false,
          collection,
          cid,
          ...(status !== undefined && { status }),
        },
      );

    let body: string;
    try {
      body = await this.fetchText(url, signal);
    } catch (error) {
      const status = error instanceof McpError ? error.data?.status : undefined;
      if (typeof status === 'number' && !defaultIsTransient(error)) {
        return unavailable(`HTTP ${status}`, status);
      }
      throw error;
    }

    const trimmed = body.trimStart();
    if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) {
      return unavailable('with a non-JSON page');
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return reject(`PubChem SDQ returned unparseable JSON for collection "${collection}"`, {
        collection,
        cid,
        snippet: body.slice(0, 200),
      });
    }

    const output = (parsed as SdqResponse).SDQOutputSet;
    if (!Array.isArray(output)) return unavailable('with JSON carrying no SDQOutputSet');
    const set = output[0];
    if (!set) return { rows: [], totalCount: 0 };
    if (set.status?.error) {
      return reject(
        `PubChem SDQ rejected the query for collection "${collection}": ${set.status.error}`,
        { collection, cid, sdqError: set.status.error },
      );
    }
    return { rows: set.rows ?? [], totalCount: set.totalCount ?? 0 };
  }

  /** Resolve a kind's record total for the page just fetched.
   *
   * SDQ reports `totalCount` alongside every non-empty page, but a `start` past the last record
   * answers `totalCount` 0 — so an offset that overshoots would otherwise report "no records"
   * for a compound that has thousands. A one-row probe from the top recovers the real bound,
   * and only runs on that case. */
  private async resolveSdqTotal(
    collection: string,
    cid: number,
    rowsReturned: number,
    reportedTotal: number,
    offset: number,
    signal: AbortSignal | undefined,
  ): Promise<number> {
    if (rowsReturned > 0 || offset === 0) return reportedTotal;
    const { totalCount } = await this.fetchSdq(collection, cid, ['cid'], 1, 0, signal);
    return totalCount;
  }

  /** The compounds PubChem's Patent Co-occurrence panel names beside `cid` in patents, in the
   * panel's order, one entry per co-mentioned compound ({@link patentCooccurrenceEntries}).
   * link_db serves the panel's list whole — its top-ranked neighbors, not every compound
   * co-mentioned with this one — so a page is a slice of it, and `totalRecords` counts what it
   * served. */
  private async getPatentCooccurrences(
    cid: number,
    maxEntries: number,
    offset: number,
    signal: AbortSignal | undefined,
  ): Promise<InteractionKindFetch> {
    const links = await this.fetchPatentNeighbors(cid, signal);
    const page = links.slice(offset, offset + maxEntries);
    return {
      entries: patentCooccurrenceEntries(cid, page),
      totalRecords: links.length,
      recordsConsumed: page.length,
    };
  }

  /** The `LinkData` rows of link_db's `PatentChemicalChemical` panel for `cid`.
   *
   * Read as text and classified here, as {@link fetchSdq} is: `fetchJson` parses inside the
   * attempt, so a page that is not JSON would be retried as an unreadable body and reach the
   * caller as "Retry shortly". link_db answers "no links" with a `NotFound` fault at HTTP 200,
   * alike for a compound without patent co-occurrences and a CID PubChem has no record for: an
   * empty list. Any other answer that is not link data — a non-2xx the retry policy does not
   * treat as transient, a non-JSON page, JSON with neither `LinkDataSet` nor `Fault`, a fault
   * with another code — throws `link_db_unavailable`, not retryable, its message naming none of
   * the body; the fault code goes to the server log only. A transient failure (5xx, rate limit,
   * timeout, unreadable body) keeps its own class. */
  private async fetchPatentNeighbors(
    cid: number,
    signal: AbortSignal | undefined,
  ): Promise<unknown[]> {
    const url = `${this.linkDbBase}?format=JSON&type=PatentChemicalChemical&operation=GetAllLinks&id_1=${cid}`;

    // A rejection that bypasses fetchResponse's failure logging, so it logs here.
    const unavailable = (answered: string, detail: { status?: number; fault?: unknown } = {}) => {
      const message = `PubChem's patent co-occurrence service answered ${answered} instead of co-occurrence data.`;
      logFailedRequest('warning', url, 'GET', {
        error: 'fault' in detail ? `${message} Fault code: ${String(detail.fault)}` : message,
      });
      return serviceUnavailable(message, {
        reason: LINK_DB_UNAVAILABLE,
        retryable: false,
        cid,
        ...(detail.status !== undefined && { status: detail.status }),
      });
    };

    let body: string;
    try {
      body = await this.fetchText(url, signal);
    } catch (error) {
      const status = error instanceof McpError ? error.data?.status : undefined;
      if (typeof status === 'number' && !defaultIsTransient(error)) {
        throw unavailable(`HTTP ${status}`, { status });
      }
      throw error;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw unavailable('with a non-JSON page');
    }
    const answer = (typeof parsed === 'object' && parsed !== null ? parsed : {}) as LinkDbResponse;
    if (Array.isArray(answer.LinkDataSet?.LinkData)) return answer.LinkDataSet.LinkData;
    if (answer.Fault) {
      if (answer.Fault.Code === 'NotFound') return [];
      throw unavailable('with a fault', { fault: answer.Fault.Code });
    }
    throw unavailable('with JSON carrying neither link data nor a fault');
  }

  // ── 3D Structure ────────────────────────────────────────────────

  /** Fetch the default 3D conformer as raw V2000 SDF text. Null on a 404, which PubChem returns
   * with the same fault both when the compound has no computed 3D coordinates (large molecules,
   * mixtures, undefined salts) and when the CID has no record. */
  async getSdf3d(cid: number, signal?: AbortSignal): Promise<string | null> {
    try {
      return await this.fetchText(
        `${this.pugBase}/compound/cid/${cid}/record/SDF?record_type=3d`,
        signal,
      );
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  }

  /** List the conformer IDs PubChem has computed for a compound. Returns [] on not-found. */
  async getConformerIds(cid: number, signal?: AbortSignal): Promise<string[]> {
    try {
      const data = await this.fetchJson<ConformerListResponse>(
        `${this.pugBase}/compound/cid/${cid}/conformers/JSON`,
        { signal },
      );
      return data.InformationList.Information[0]?.ConformerID ?? [];
    } catch (error) {
      if (isNotFound(error)) return [];
      throw error;
    }
  }

  /** Fetch one conformer, by its ID, as raw V2000 SDF text. PubChem answers an ID it holds no
   * record for with 404 "No 3D records found for the given conformer(s)", both for an unused ID
   * of a compound that has conformers and for any ID of one that has none; that 404 throws a
   * typed not-found the calling tool's `conformer_not_found` entry describes. */
  async getConformerSdf(conformerId: string, signal?: AbortSignal): Promise<string> {
    try {
      return await this.fetchText(
        `${this.pugBase}/conformers/${encodeURIComponent(conformerId)}/SDF`,
        signal,
      );
    } catch (error) {
      if (isNotFound(error)) {
        throw notFound(`PubChem has no 3D record for conformer ${conformerId}.`, {
          conformerId,
          reason: 'conformer_not_found',
        });
      }
      throw error;
    }
  }
}

// ── Init/Accessor ────────────────────────────────────────────────────

let _client: PubChemClient | undefined;

export function initPubChemClient(): void {
  _client = new PubChemClient();
}

export function getPubChemClient(): PubChemClient {
  if (!_client)
    throw new Error('PubChemClient not initialized — call initPubChemClient() in setup()');
  return _client;
}

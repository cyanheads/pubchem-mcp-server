/**
 * @fileoverview Per-call caps on read-side workload inputs (ID batches and page sizes). A value
 * between the cap and the schema ceiling is served up to the cap instead of rejected; each clamp
 * is recorded so the tool can disclose it in its `cappedInputs` enrichment field, worded the same
 * way on every tool. Also the shared reader that accepts a lone CID or numeric-string CIDs on a
 * `cids` batch, and the reader for a numeric ID sent as a string of digits (CID, AID, Gene ID,
 * Taxonomy ID).
 * @module mcp-server/tools/definitions/input-caps
 */

import { z } from '@cyanheads/mcp-ts-core';
import { MAX_INT32 } from '@/services/pubchem/types.js';

/** Hard schema ceiling for every capped workload input; a larger value fails validation. */
export const INPUT_CEILING = 1000;

/** One input that asked for more than its per-call cap. */
export interface CappedInput {
  /** Input name as the caller sent it. */
  input: string;
  /** Value the caller asked for — a page size, or the number of IDs in a batch. */
  requested: number;
  /** Value the call served: the per-call cap. */
  served: number;
  /** ID batches only: how many IDs were returned in `unprocessed`. */
  unprocessed?: number;
}

/** The `cappedInputs` enrichment field every capped tool declares. */
export const cappedInputsField = z
  .array(
    z
      .object({
        input: z.string().describe('Input name, e.g. "maxResults" or "cids".'),
        requested: z
          .number()
          .describe('Value requested: the page size, or the number of IDs in the batch.'),
        served: z.number().describe('Value served: the per-call cap.'),
        unprocessed: z
          .number()
          .optional()
          .describe('ID batches only: IDs past the cap, listed in unprocessed in input order.'),
      })
      .describe('One input served at its per-call cap.'),
  )
  .optional()
  .describe(
    'Inputs that asked for more than their per-call cap, with the value requested and the value served. An ID batch lists the IDs past the cap in unprocessed. Omitted when every input was within its cap.',
  );

/** The one sentence every tool uses to disclose a clamp. */
export function describeCap({ input, requested, served, unprocessed }: CappedInput): string {
  const [verb, pronoun] = unprocessed === 1 ? ['is', 'it'] : ['are', 'them'];
  const rest =
    unprocessed === undefined
      ? ''
      : `; the remaining ${unprocessed} ${verb} listed in unprocessed, in input order — pass ${pronoun} in a follow-up call`;
  return `${input}: requested ${requested}, served ${served} (the per-call cap)${rest}.`;
}

/** `content[]` trailer line for `cappedInputs`; the framework calls it only when populated. */
export function renderCappedInputs(capped: CappedInput[] | undefined): string {
  return `**Per-call cap applied:** ${(capped ?? []).map(describeCap).join(' ')}`;
}

/** `content[]` line listing the `unprocessed` tail of a split ID batch. */
export function renderUnprocessed(items: readonly (string | number)[]): string {
  return `**Unprocessed (${items.length}, past the per-call cap):** ${items.join(', ')}`;
}

/** Serves a page size up to `cap`, recording the clamp in `capped` when it applies. */
export function capPageSize(
  input: string,
  requested: number,
  cap: number,
  capped: CappedInput[],
): number {
  if (requested <= cap) return requested;
  capped.push({ input, requested, served: cap });
  return cap;
}

/**
 * `z.preprocess` reader for a list of integer IDs (`cids`, `aid`). A lone ID becomes a
 * one-element list, and every element gets the same read: an integer stays as sent, and a string
 * becomes the integer it spells only when its trimmed text is that integer's decimal form
 * (`String(Number(t)) === t`, the grammar of the framework's string-to-number repair), so
 * `" 2519 "` reads as `2519` while `"1.0"`, `"01"`, `"-0"`, and `""` do not. Anything else passes
 * through unchanged for the field's own schema to reject as before. Reading elements here keeps
 * `["2519"]` from depending on an argument repair below the transform.
 */
export function readIdList(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(readId);
  const id = readId(value);
  return Number.isInteger(id) ? [id] : value;
}

/**
 * The integer `text` names when it is ASCII digits only and 1 to {@link MAX_INT32} — the range of
 * PubChem's numeric IDs and NCBI's Gene and Taxonomy IDs — else undefined. Leading zeros are read
 * (`"01000"` → 1000, unlike {@link readIdList}, which leaves `"01"` for the schema to refuse), and
 * nothing is trimmed (`" 1"` → undefined), so each caller decides whether to trim first. PUG REST
 * answers an ID of 0 or from 2^32 up as invalid (400), and one from 2^31 to 2^32 − 1 as absent
 * (404), so a caller that checks with this sends neither.
 */
export function readPositiveInt32(text: string): number | undefined {
  if (!/^\d+$/.test(text)) return;
  const n = Number(text);
  return n > 0 && n <= MAX_INT32 ? n : undefined;
}

/** One ID as {@link readIdList} reads it. */
function readId(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  const number = Number(trimmed);
  return Number.isInteger(number) && String(number) === trimmed ? number : value;
}

/** Splits an ID batch at `cap`: the first `cap` items are served, the rest are returned
 * unprocessed in input order, and the split is recorded in `capped` when it applies. */
export function splitBatch<T>(
  input: string,
  items: T[],
  cap: number,
  capped: CappedInput[],
): { served: T[]; unprocessed: T[] } {
  if (items.length <= cap) return { served: items, unprocessed: [] };
  const unprocessed = items.slice(cap);
  capped.push({ input, requested: items.length, served: cap, unprocessed: unprocessed.length });
  return { served: items.slice(0, cap), unprocessed };
}

/**
 * @fileoverview Resolve a printed name and retain the spellings behind a hit or miss.
 * @module mcp-server/tools/definitions/search-by-plain-name
 */

import type { PubChemClient } from '@/services/pubchem/pubchem-client.js';
import { plainSpelling } from './name-spelling.js';
import { printedIon } from './printed-ion.js';

/** A name records either the spelling that matched or those tried before the original. */
export interface IdentifierMatch {
  /** The element boundaries cannot be recovered without the caller's casing. */
  ambiguous?: true;
  /** Parenthesized charge spelling tried, or null if no distinct alternative applied. */
  chargeMiss?: string | null;
  cids: number[];
  lookedUpAs?: string;
  plainMiss?: string;
}

/**
 * PubChem indexes a few names only with the Latin letter it reads a Greek one as
 * (`DL α-terpineol`). Retry as written only on a miss, never after an upstream failure.
 * PubChem refuses a name with a line break at either end, so trim both spellings.
 */
export async function searchByPlainName(
  client: PubChemClient,
  identifier: string,
  signal: AbortSignal,
): Promise<IdentifierMatch> {
  const name = identifier.trim();
  const ion = printedIon(name);
  if (ion && 'ambiguous' in ion) return { cids: [], ambiguous: true };
  const plain = ion?.plain ?? plainSpelling(name);
  if (!ion && plain === name) return { cids: await client.searchByName(name, signal) };
  const lookup = async (spelling: string) =>
    ion
      ? (await client.searchIonByName(spelling, signal)).filter(ion.matches).map(({ cid }) => cid)
      : client.searchByName(spelling, signal);
  const cids = await lookup(plain);
  if (cids.length > 0) return plain === name ? { cids } : { cids, lookedUpAs: plain };
  // PubChem's CO₃2- names bicarbonate. CO₃(2-) names carbonate.
  if (ion?.parenthesized) {
    const matches = await lookup(ion.parenthesized);
    if (matches.length > 0) return { cids: matches, lookedUpAs: ion.parenthesized };
  }
  return {
    cids: plain === name ? cids : await lookup(name),
    plainMiss: plain,
    ...(ion && { chargeMiss: ion.parenthesized ?? null }),
  };
}

/**
 * @fileoverview The compound PubChem treats as the parent of a salt, mixture, or ion: which of a
 * call's compounds to ask about, and the best-effort side lookups that answer. Shared by
 * pubchem_get_compound_details and the pubchem://compound/{cid} resource. It only names the parent:
 * no call reads the parent's data in place of the compound's own.
 * @module services/pubchem/parent-compound
 */

import type { PubChemClient } from './pubchem-client.js';
import { unlessFailed } from './unless-failed.js';

/** Parent lookups per call. PUG View answers one CID per request, and they share the client's rate
 * limit with everything else the call reads. */
export const PARENT_LOOKUP_CAP = 10;

/** The properties {@link readParents} picks its candidates by. */
export const PARENT_CANDIDATE_PROPERTIES = ['CovalentUnitCount', 'Charge'] as const;

/** What the parent lookups of one call established. */
export interface ParentRead {
  /** Candidates past {@link PARENT_LOOKUP_CAP}, not looked up. */
  notLookedUp: number[];
  /** The parent of each CID PubChem gives one for. */
  parents: Map<number, number>;
  /** CIDs whose lookup PubChem failed. */
  unread: number[];
}

/**
 * Whether a compound is worth a parent lookup: it has several covalent units, or a net charge. A
 * compound of one unit and no charge is left out, which saves the request on most calls and leaves
 * out zwitterions, whose parent can be the lesser record (L-carnitine's is its protonated cation).
 * One PubChem sends neither value for cannot be ruled out, so it is looked up.
 */
const isCandidate = (row: Record<string, unknown>): boolean =>
  row.CovalentUnitCount !== 1 || row.Charge !== 0;

/**
 * Reads the parent compound of the first {@link PARENT_LOOKUP_CAP} candidates among `rows`, each the
 * {@link PARENT_CANDIDATE_PROPERTIES} of a compound PubChem has a record of. Each is a side lookup of
 * its own, so one PubChem fails leaves that CID unread and the others answered; the caller's
 * cancellation ends them all. The client answers a CID read in the last hour without a request, and
 * such a CID still counts toward the cap, so the same call names the same CIDs each time.
 */
export async function readParents(
  client: PubChemClient,
  rows: ReadonlyArray<Record<string, unknown> & { CID: number }>,
  signal: AbortSignal | undefined,
): Promise<ParentRead> {
  const candidates = [...new Set(rows.filter(isCandidate).map((row) => row.CID))];
  const read: ParentRead = {
    notLookedUp: candidates.slice(PARENT_LOOKUP_CAP),
    parents: new Map(),
    unread: [],
  };
  const answers = await Promise.all(
    candidates
      .slice(0, PARENT_LOOKUP_CAP)
      .map(async (cid) => [cid, await unlessFailed(client.getParentCid(cid, signal))] as const),
  );
  for (const [cid, parent] of answers) {
    if (parent === undefined) read.unread.push(cid);
    else if (parent !== null) read.parents.set(cid, parent);
  }
  return read;
}

/** Sentences for a call's notice naming each CID whose parent the read did not establish. */
export function parentNotices({ notLookedUp, unread }: ParentRead): string[] {
  const notices: string[] = [];
  if (unread.length > 0) {
    const one = unread.length === 1;
    notices.push(
      `PubChem did not return whether CID ${unread.join(', ')} ${one ? 'has' : 'have'} a parent compound, so ${one ? 'it carries' : 'they carry'} no parentCid; retry the call to read it.`,
    );
  }
  if (notLookedUp.length > 0) {
    const one = notLookedUp.length === 1;
    notices.push(
      `The parent compound was looked up for the first ${PARENT_LOOKUP_CAP} of ${PARENT_LOOKUP_CAP + notLookedUp.length} compounds in this call with several covalent units or a net charge (limit: ${PARENT_LOOKUP_CAP} per call). CID ${notLookedUp.join(', ')} ${one ? 'carries' : 'carry'} no parentCid because ${one ? 'it was' : 'they were'} not looked up; request ${one ? 'that CID' : 'those CIDs'} in a follow-up call.`,
    );
  }
  return notices;
}

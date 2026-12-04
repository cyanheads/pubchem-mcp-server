/**
 * @fileoverview Whether compounds are live in PubChem and, for those that are not, the CID
 * PubChem prefers in their place (#105). Shared by pubchem_get_compound_details,
 * pubchem_search_compounds, and the pubchem://compound/{cid} resource: two best-effort side
 * lookups that label a call's answer and never fail it.
 * @module services/pubchem/compound-status
 */

import type { PubChemClient } from './pubchem-client.js';
import { unlessFailed } from './unless-failed.js';

/** One compound's status as PubChem returned it. */
export interface CompoundStatus {
  /** False when PubChem marks the CID non-live: no live substance links to it any more. */
  live: boolean;
  /** For a non-live CID, the CID PubChem prefers in its place, when that is another CID. */
  preferredCid?: number;
}

/** What one status read established for a batch of CIDs. */
export interface StatusRead {
  /** Non-live CIDs whose preferred CID PubChem did not return: that lookup failed. */
  preferredUnread: number[];
  /** Each CID whose status PubChem returned. */
  statuses: Map<number, CompoundStatus>;
  /** CIDs whose status PubChem did not return: the lookup failed, or its answer left them out. */
  statusUnread: number[];
}

/**
 * Reads the status of `cids`, each a CID PubChem has a record of: one live-status lookup over the
 * batch, then one preferred-CID lookup over the CIDs it found non-live, only when there are any.
 * Each lookup is a best-effort side lookup, so a lookup PubChem fails leaves its part unread
 * rather than failing the caller's call; the caller's cancellation still ends it. No CIDs, no
 * request, and the client answers a CID whose status it read in the last hour without one.
 */
export async function readCompoundStatus(
  client: PubChemClient,
  cids: readonly number[],
  signal: AbortSignal | undefined,
): Promise<StatusRead> {
  const batch = [...new Set(cids)];
  const read: StatusRead = { preferredUnread: [], statuses: new Map(), statusUnread: [] };
  if (batch.length === 0) return read;

  const live = await unlessFailed(client.getLiveStatus(batch, signal));
  for (const cid of batch) {
    const isLive = live?.get(cid);
    if (isLive === undefined) read.statusUnread.push(cid);
    else read.statuses.set(cid, { live: isLive });
  }

  const nonLive = batch.filter((cid) => read.statuses.get(cid)?.live === false);
  if (nonLive.length === 0) return read;
  const preferred = await unlessFailed(client.getPreferredCids(nonLive, signal));
  if (!preferred) {
    read.preferredUnread = nonLive;
    return read;
  }
  for (const [cid, preferredCid] of preferred) {
    const status = read.statuses.get(cid);
    if (status) status.preferredCid = preferredCid;
  }
  return read;
}

/** A compound's status as a heading or result row states it: live, or non-live with the CID
 * PubChem prefers in its place when there is one. */
export function statusLabel(live: boolean, preferredCid: number | undefined): string {
  const state = live ? 'live' : 'non-live';
  return preferredCid === undefined
    ? state
    : `${state}; PubChem's preferred record is CID ${preferredCid}`;
}

/** Sentences for a call's notice naming what the read could not establish. */
export function statusNotices(read: StatusRead): string[] {
  const notices: string[] = [];
  if (read.statusUnread.length > 0) {
    const one = read.statusUnread.length === 1;
    notices.push(
      `PubChem did not return whether CID ${read.statusUnread.join(', ')} ${one ? 'is' : 'are'} live, so ${one ? 'it carries' : 'they carry'} no live field; retry the call to read it.`,
    );
  }
  if (read.preferredUnread.length > 0) {
    const one = read.preferredUnread.length === 1;
    notices.push(
      `PubChem did not return the preferred CID of non-live CID ${read.preferredUnread.join(', ')}, so ${one ? 'it carries' : 'they carry'} no preferredCid; retry the call to read it.`,
    );
  }
  return notices;
}

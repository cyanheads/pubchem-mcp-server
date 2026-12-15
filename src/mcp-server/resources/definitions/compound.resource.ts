/**
 * @fileoverview Resource — a compound's core physicochemical properties and status by CID.
 * @module mcp-server/resources/definitions/compound.resource
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { readCompoundStatus, statusNotices } from '@/services/pubchem/compound-status.js';
import { parentNotices, readParents } from '@/services/pubchem/parent-compound.js';
import { getPubChemClient } from '@/services/pubchem/pubchem-client.js';
import { DEFAULT_PROPERTIES, MAX_CID } from '@/services/pubchem/types.js';

export const compoundResource = resource('pubchem://compound/{cid}', {
  name: 'pubchem-compound',
  description:
    'Core physicochemical properties for a PubChem compound by CID, with its status: live is false when PubChem marks the CID non-live (no live substance links to it any more), and preferredCid then names the CID PubChem prefers in its place, when there is one. An absent live means PubChem did not return the status; notice then says so, as it does for a preferred CID PubChem did not return. For a salt, mixture, or ion (several covalent units, or a net charge), parentCid names the CID PubChem treats as its parent compound, a different record; it is absent when PubChem gives no parent, or did not return it, which notice says. No other compound is looked up. Use pubchem_get_compound_details to select properties or add descriptions, synonyms, drug-likeness, and classification.',
  mimeType: 'application/json',
  params: z.object({
    cid: z.coerce.number().int().min(1).max(MAX_CID).describe('PubChem Compound ID.'),
  }),
  errors: [
    {
      reason: 'cid_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'PubChem has no compound record for the requested CID',
      recovery: 'Verify the CID with pubchem_search_compounds before retrying.',
    },
  ],

  async handler(params, ctx) {
    const client = getPubChemClient();
    // CovalentUnitCount decides, with the default set's Charge, whether to look up a parent.
    const rows = await client.getProperties(
      [params.cid],
      [...DEFAULT_PROPERTIES, 'CovalentUnitCount'],
      ctx.signal,
    );
    const row = rows[0];
    /**
     * PubChem answers a CID it has no record for with HTTP 200 and a row holding the CID, plus a
     * zero for any patent or literature count requested. Every compound has a formula, which the
     * default set requests, so a row without one is a CID PubChem has no record for.
     */
    if (row?.MolecularFormula === undefined) {
      throw ctx.fail('cid_not_found', `No PubChem compound found for CID ${params.cid}.`, {
        cid: params.cid,
      });
    }
    const { CID: _CID, CovalentUnitCount: _CovalentUnitCount, ...properties } = row;
    // Best-effort side lookups (#105): a status or parent PubChem did not return is left out and
    // named.
    const [status, parentRead] = await Promise.all([
      readCompoundStatus(client, [params.cid], ctx.signal),
      readParents(client, [row], ctx.signal),
    ]);
    const parentCid = parentRead.parents.get(params.cid);
    const notices = [...statusNotices(status), ...parentNotices(parentRead)];
    return {
      cid: params.cid,
      ...status.statuses.get(params.cid),
      ...(parentCid !== undefined && { parentCid }),
      properties,
      ...(notices.length > 0 && { notice: notices.join(' ') }),
    };
  },
});

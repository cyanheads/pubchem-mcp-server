/**
 * @fileoverview Resource — bioassay activity profile for a compound by CID.
 * @module mcp-server/resources/definitions/compound-bioactivity.resource
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { getPubChemClient } from '@/services/pubchem/pubchem-client.js';
import { MAX_CID } from '@/services/pubchem/types.js';

/** Well-studied compounds have thousands of assays — the resource read returns a head slice. */
const MAX_RESULTS = 25;

export const compoundBioactivityResource = resource('pubchem://compound/{cid}/bioactivity', {
  name: 'pubchem-compound-bioactivity',
  description:
    'Bioassay activity profile for a PubChem compound by CID. Returns up to 25 assays, each with its assay type and the PubMed IDs it cites; use pubchem_get_bioactivity to filter by outcome, molecular target, AID, assay type, or activity name, rank by potency, raise the cap, and page through the rest with offset.',
  mimeType: 'application/json',
  params: z.object({
    cid: z.coerce.number().int().min(1).max(MAX_CID).describe('PubChem Compound ID.'),
  }),

  async handler(params, ctx) {
    const client = getPubChemClient();
    const { rows } = await client.getAssaySummary(params.cid, ctx.signal);
    const activeCount = rows.filter((r) => r.outcome === 'Active').length;
    return {
      cid: params.cid,
      totalAssays: rows.length,
      activeCount,
      results: rows.slice(0, MAX_RESULTS),
    };
  },
});

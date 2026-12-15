/**
 * @fileoverview Resource — summary for a PubChem BioAssay by AID.
 * @module mcp-server/resources/definitions/assay.resource
 */

import { resource, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { getPubChemClient } from '@/services/pubchem/pubchem-client.js';
import { MAX_INT32 } from '@/services/pubchem/types.js';
import { unlessFailed } from '@/services/pubchem/unless-failed.js';

export const assayResource = resource('pubchem://assay/{aid}', {
  name: 'pubchem-assay',
  description:
    "Summary for a PubChem BioAssay by AID — name, description, source, protocol, and substance counts. An AID with no live assay fails as aid_not_found; when PubChem still lists its record, such as a revoked assay, data.status carries the record status and data.name the record's title, when PubChem keeps one.",
  mimeType: 'application/json',
  params: z.object({
    aid: z.coerce.number().int().min(1).max(MAX_INT32).describe('PubChem Assay ID.'),
  }),
  errors: [
    {
      reason: 'aid_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'PubChem has no live assay for the requested AID',
      recovery: 'Find a valid AID for the target with pubchem_search_assays before retrying.',
    },
  ],

  async handler(params, ctx) {
    const client = getPubChemClient();
    const summary = (await client.getAssaySummariesByAid([params.aid], ctx.signal)).get(params.aid);
    if (!summary) {
      // PUG REST answers a revoked AID as it answers one never issued; PUG View still lists a
      // revoked record's status and title. One side lookup, on this path only.
      const record = await unlessFailed(client.getAssayStatus(params.aid, ctx.signal));
      if (record) {
        const { status, name } = record;
        throw ctx.fail(
          'aid_not_found',
          name === undefined
            ? `PubChem has no live assay with AID ${params.aid} (record status "${status}"). PubChem keeps no name for the record.`
            : `PubChem has no live assay with AID ${params.aid} (record status "${status}", record name "${name}").`,
          {
            aid: params.aid,
            status,
            ...(name !== undefined && { name }),
            recovery: {
              hint:
                name === undefined
                  ? 'The record names no target to search for; find assays for a biological target with pubchem_search_assays and read one of the AIDs it returns.'
                  : 'If the record name points to a biological target, search pubchem_search_assays for that target by gene symbol or protein name and read one of the AIDs it returns.',
            },
          },
        );
      }
      throw ctx.fail(
        'aid_not_found',
        record === null
          ? `No PubChem assay found for AID ${params.aid}.`
          : `PubChem has no live assay with AID ${params.aid}. Its record status could not be read, so the AID may be revoked rather than never issued.`,
        { aid: params.aid },
      );
    }
    return { aid: params.aid, summary };
  },
});

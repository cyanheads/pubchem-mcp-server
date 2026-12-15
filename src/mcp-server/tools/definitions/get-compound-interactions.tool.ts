/**
 * @fileoverview Get drug-food interactions, assay-summary molecular targets, patent co-occurring compounds, and (when SDQ answers) drug-drug interactions for a compound.
 * @module mcp-server/tools/definitions/get-compound-interactions
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { getPubChemClient } from '@/services/pubchem/pubchem-client.js';
import { POTENCY_MEASUREMENTS } from '@/services/pubchem/target-rollup.js';
import { INTERACTION_KINDS, type InteractionKind, MAX_CID } from '@/services/pubchem/types.js';
import {
  type CappedInput,
  capPageSize,
  cappedInputsField,
  INPUT_CEILING,
  renderCappedInputs,
} from './input-caps.js';
import { literalData, quoteData } from './untrusted-text.js';

/** Entries served per kind per page; a larger maxEntries is clamped to this. */
const MAX_ENTRIES_CAP = 50;

/** What one record of each kind is, as the paging line counts them. */
const RECORD_UNIT: Record<InteractionKind, string> = {
  'drug-drug': 'source record(s)',
  'drug-food': 'source record(s)',
  target: 'target(s)',
  'patent-cooccurrence': 'co-mentioned compound(s)',
};

export const getCompoundInteractions = tool('pubchem_get_compound_interactions', {
  title: 'Get Compound Interactions',
  description: `Get a compound's interaction data: drug-food interactions, the compounds named with it in patents (PubChem's Patent Co-occurrence panel over granted US, EP, JP, and KR patents, in PubChem's ranking: each compound's CID, the patents and patent families naming both, and up to 5 sample patents), and the molecular targets its bioassays name — one entry per target as kinds defines it, with its assay counts by outcome and its most potent active value among the potency measurements (${POTENCY_MEASUREMENTS.join(', ')}): Active targets with such a value first, most potent first, then the other Active targets, then the rest. Each entry carries its originating source. Results are paged per kind, with the record total and the next offset reported for each. Drug-food coverage is richest for approved drugs; target covers any compound PubChem has assay data for, and pubchem_get_bioactivity lists one target's assays when given the entry's GeneID or accession; patent-cooccurrence lists PubChem's top-ranked co-mentioned compounds rather than every one, and an entry's partnerCid feeds the per-CID tools. Drug-drug interactions (DrugBank) are unavailable while PubChem's SDQ service refuses automated requests: an explicit drug-drug request is reported in failedKinds while the other kinds still return.`,
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  input: z.object({
    cid: z
      .number()
      .int()
      .min(1)
      .max(MAX_CID)
      .describe('PubChem Compound ID. Resolve from name/SMILES with pubchem_search_compounds.'),
    kinds: z
      .array(z.enum(INTERACTION_KINDS))
      .min(1)
      .default(['drug-food'])
      .describe(
        'Interaction kinds to fetch. "drug-food" (dietary interactions, from PUG View), "target" (molecular targets from the compound\'s assay summary: one entry per Gene ID with the accessions the table pairs with it, and one per identifier it never pairs, so a Gene ID and an accession that no row pairs are separate entries even when they name the same protein), "patent-cooccurrence" (compounds named with it in patents, from PubChem\'s Patent Co-occurrence panel: the top-ranked ones PubChem serves, not every compound co-mentioned with it), "drug-drug" (interactions with other drugs, from PubChem\'s SDQ service, which refuses automated requests, so it is reported in failedKinds). Default: ["drug-food"].',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      // PubChem's record cursor is a signed 32-bit integer; a larger start makes the upstream
      // query fail outright, which would surface as a retryable kind failure that no retry can
      // clear. Rejecting it here names the bound instead.
      .max(2147483646)
      .default(0)
      .describe(
        "Zero-based start position within each requested kind, counted in records (molecular targets for target, co-mentioned compounds for patent-cooccurrence) rather than returned entries. The same offset applies to every kind in the call, and the kinds advance at different rates — when paging past the first page, request one kind per call and pass that kind's nextOffset. Default: 0.",
      ),
    maxEntries: z
      .number()
      .int()
      .min(1)
      .max(INPUT_CEILING)
      .default(10)
      .describe(
        `Max entries per kind per page. The per-call cap is ${MAX_ENTRIES_CAP}: a larger value (up to ${INPUT_CEILING}) reads a page of ${MAX_ENTRIES_CAP} per kind and is reported in cappedInputs. Well-studied drugs have a long tail of interactions; use offset to reach the ones past this page. Default: 10.`,
      ),
  }),
  // `maxEntries` is this tool's page size; the sibling search tools call the same
  // concept `maxResults`, and only one page-size input exists here.
  inputAliases: { maxResults: 'maxEntries' },
  output: z.object({
    cid: z.number().describe('PubChem Compound ID.'),
    entries: z
      .array(
        z
          .object({
            kind: z.enum(INTERACTION_KINDS).describe('Interaction category.'),
            partner: z
              .string()
              .optional()
              .describe(
                'Interacting compound as the source reports it. For a target: its gene or protein name and organism, then the identifier pubchem_get_bioactivity filters on (GeneID:N → targetGeneId, accession:X → targetAccession); the identifier alone when no name resolves. A target whose identifiers join several Gene IDs is named by the accession they share and says "group of N Gene IDs". For a co-mentioned compound (patent-cooccurrence): its name, then (CID:N); the name or CID:N alone when PubChem omits the other.',
              ),
            partnerCid: z
              .number()
              .optional()
              .describe(
                "The co-mentioned compound's CID, for pubchem_get_compound_details and the other per-CID tools. Set on patent-cooccurrence entries only.",
              ),
            source: z
              .string()
              .describe(
                'Originating source (e.g. "DrugBank", "PubChem BioAssay", "PubChem Patent Co-occurrence").',
              ),
            text: z
              .string()
              .describe(
                `The interaction statement. For a target: the assays naming it by outcome, then its most potent active value with that AID, in µM — the lowest value from an Active row among the potency measurements (${POTENCY_MEASUREMENTS.join(', ')}; names matched whole, in any case). A target whose Active rows carry none of these names its lowest active value outside the potency measurements instead (a rate constant, a plasma level, an unnamed value), and ranks after every target with a potency value. For a co-mentioned compound: how many patents and patent families name both compounds.`,
              ),
            patents: z
              .number()
              .optional()
              .describe(
                'Patents naming both compounds. Set on patent-cooccurrence entries only, when PubChem gives the count.',
              ),
            families: z
              .number()
              .optional()
              .describe(
                'Patent families naming both compounds; a family groups the filings of one invention across patent offices. Set on patent-cooccurrence entries only, when PubChem gives the count.',
              ),
            samplePatents: z
              .array(
                z
                  .object({
                    id: z
                      .string()
                      .describe('The family\'s representative patent (e.g. "US-5702747-A").'),
                    title: z.string().describe('The patent title, as PubChem records it.'),
                    grantDate: z
                      .string()
                      .optional()
                      .describe('Grant date (YYYY-MM-DD). Absent when PubChem gives none.'),
                  })
                  .describe('One sample patent.'),
              )
              .optional()
              .describe(
                'Up to 5 patents naming both compounds, one per patent family, as PubChem samples them. Set on patent-cooccurrence entries only.',
              ),
          })
          .describe('A single interaction entry.'),
      )
      .describe('Interaction entries across the requested kinds.'),
    paging: z
      .array(
        z
          .object({
            kind: z.enum(INTERACTION_KINDS).describe('Interaction category this page covers.'),
            returnedCount: z.number().describe('Interaction entries returned for this kind.'),
            totalRecords: z
              .number()
              .describe(
                'Records available for this kind, across all pages: interaction records for drug-drug and drug-food, molecular targets for target, co-mentioned compounds for patent-cooccurrence. For patent-cooccurrence these are the top-ranked compounds PubChem serves, not every compound named with this one in a patent, so reaching their end leaves others unlisted. Entries are derived from these records and can be fewer: a drug-drug record carrying no statement yields nothing. Pages divide the records, not the entries.',
              ),
            nextOffset: z
              .number()
              .optional()
              .describe(
                'Offset to pass on the next call to continue this kind past the current page. Omitted when no records remain.',
              ),
            truncated: z
              .boolean()
              .describe('True when source records remain for this kind past the current page.'),
          })
          .describe('Page position for one interaction kind.'),
      )
      .describe(
        'Per-kind page position, one entry per requested kind that was retrieved. A kind listed in failedKinds is absent — its position is unknown, not exhausted.',
      ),
  }),
  // Agent-facing context — kind echo, total returned, the page boundary, failed kinds, and
  // an empty-result notice. Reaches structuredContent and content[]; keys disjoint from
  // output (cid/entries/paging).
  enrichment: {
    requestedKinds: z.string().describe('Interaction kinds requested (comma-separated).'),
    returnedCount: z.number().describe('Total interaction entries returned across all kinds.'),
    truncated: z
      .boolean()
      .describe(
        'True when at least one requested kind has source records remaining past this page. Which kinds, and how many records each holds, is in paging[].truncated / paging[].totalRecords.',
      ),
    offset: z.number().describe('Zero-based start position read within each requested kind.'),
    nextOffset: z
      .number()
      .optional()
      .describe(
        'Offset to pass on the next call, reported when exactly one requested kind has records remaining. Omitted when none do, and when several do — those advance to different positions, so read paging[].nextOffset instead.',
      ),
    failedKinds: z
      .string()
      .optional()
      .describe(
        "Interaction kinds that could not be retrieved (comma-separated). The returned entries cover the kinds that succeeded. The notice says, per failed kind, whether a retry can help: a timeout, rate limit, network error, unreadable response, or upstream 5xx other than 501 can clear, while an HTTP 400, 403, or 501, a response in a shape the server does not expect, a refusal from PubChem's SDQ service (drug-drug), or an answer from PubChem's patent co-occurrence service that is not co-occurrence data (patent-cooccurrence) does not.",
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Guidance when a kind failed, when PubChem has no record for the CID (told apart only when drug-food is requested and answers), when no interaction data was found, when the offset runs past every requested kind, when target names could not be retrieved, or when further pages remain. Absent when this page is complete and every kind resolved.',
      ),
    cappedInputs: cappedInputsField,
  },
  enrichmentTrailer: { cappedInputs: { render: renderCappedInputs } },

  async handler(input, ctx) {
    const client = getPubChemClient();
    const capped: CappedInput[] = [];
    const pageSize = capPageSize('maxEntries', input.maxEntries, MAX_ENTRIES_CAP, capped);
    // A repeated kind is one lookup and one page.
    const requestedKinds = [...new Set(input.kinds)];
    const { entries, pages, failedKinds } = await client.getInteractions(
      input.cid,
      requestedKinds,
      pageSize,
      input.offset,
      ctx.signal,
    );

    for (const f of failedKinds) {
      ctx.log.warning('Interaction kind failed', {
        cid: input.cid,
        kind: f.kind,
        error: f.message,
        retryable: f.retryable,
      });
    }
    ctx.log.info('Interactions fetched', {
      cid: input.cid,
      kinds: requestedKinds,
      offset: input.offset,
      returned: entries.length,
      failed: failedKinds.length,
    });

    // Each kind advances by the records it actually read, never by maxEntries — a kind that
    // stopped early (or whose window ran short) would otherwise emit a next offset that skips
    // records, and a cap-derived stride can also land off an integer boundary.
    const paging = pages.map((p) => {
      const next = input.offset + p.recordsConsumed;
      const truncated = next < p.totalRecords;
      return {
        kind: p.kind,
        returnedCount: p.returnedCount,
        totalRecords: p.totalRecords,
        truncated,
        ...(truncated ? { nextOffset: next } : {}),
      };
    });

    const remaining = paging.filter((p) => p.truncated);

    ctx.enrich({
      requestedKinds: requestedKinds.join(', '),
      returnedCount: entries.length,
      truncated: remaining.length > 0,
      offset: input.offset,
    });

    // A single scalar nextOffset only means something when one kind is still going; with two
    // it would have to pick one and silently skip the other's records.
    const soleNextOffset = remaining.length === 1 ? remaining[0]?.nextOffset : undefined;
    if (soleNextOffset !== undefined) ctx.enrich({ nextOffset: soleNextOffset });
    if (capped.length > 0) ctx.enrich({ cappedInputs: capped });

    // Notice is last-wins, so every applicable signal composes into one string.
    const noticeParts: string[] = [];

    if (failedKinds.length > 0) {
      ctx.enrich({ failedKinds: failedKinds.map((f) => f.kind).join(', ') });
      // Retry advice only where a retry can clear the failure (the client's `retryable`): a
      // timeout, an unreadable body, or a 5xx other than 501 can; a 400, 403, or 501, or a body
      // in an unexpected shape cannot; a refusal from PubChem's SDQ service, and an answer from
      // its patent co-occurrence service that is not co-occurrence data, get their own
      // explanation.
      const refused = failedKinds.filter((f) => f.reason === 'sdq_unavailable').map((f) => f.kind);
      const unanswered = failedKinds
        .filter((f) => f.reason === 'link_db_unavailable')
        .map((f) => f.kind);
      const retryable = failedKinds.filter((f) => f.retryable).map((f) => f.kind);
      const permanent = failedKinds
        .filter((f) => !f.retryable && f.reason === undefined)
        .map((f) => f.kind);
      const couldNot = (kinds: string[]) =>
        `Could not retrieve ${kinds.join(', ')} interaction${kinds.length > 1 ? 's' : ''} for CID ${input.cid}`;
      if (retryable.length > 0) {
        noticeParts.push(
          `${couldNot(retryable)}. Retry to re-attempt ${retryable.length > 1 ? 'them' : 'it'}.`,
        );
      }
      if (permanent.length > 0) {
        noticeParts.push(
          `${couldNot(permanent)}: PubChem rejected the request or answered in a shape this server does not expect, and repeating the call fails the same way.`,
        );
      }
      if (refused.length > 0) {
        noticeParts.push(
          `${couldNot(refused)}: PubChem's SDQ service, the source of drug-drug interactions, did not answer with data. It can refuse automated requests, and repeating the call does not change that.`,
        );
      }
      if (unanswered.length > 0) {
        noticeParts.push(
          `${couldNot(unanswered)}: PubChem's patent co-occurrence service did not answer with co-occurrence data, and repeating the call does not change that.`,
        );
      }
      if (entries.length > 0) noticeParts.push('Returned the kinds that succeeded.');
    }

    // Only the drug-food request tells a CID with no record from a compound with no data (the
    // client's `recordMissing`). When it says so, that replaces every kind's no-data reading;
    // when no drug-food page answered, an empty result can still mean a CID with no record.
    // Entries from another kind show the CID has data, so the claim is made only on an empty page.
    const food = paging.find((p) => p.kind === 'drug-food');
    const recordMissing = entries.length === 0 && pages.some((p) => p.recordMissing);
    const largestTotal = paging.reduce((max, p) => Math.max(max, p.totalRecords), 0);
    if (recordMissing) {
      noticeParts.push(
        `PubChem has no record for CID ${input.cid} — verify the CID with pubchem_search_compounds.`,
      );
    } else if (entries.length === 0 && paging.length > 0) {
      if (largestTotal === 0) {
        const kinds = paging.map((p) => p.kind);
        noticeParts.push(`No ${kinds.join('/')} interaction data found for CID ${input.cid}.`);
        if (kinds.some((k) => k === 'drug-drug' || k === 'drug-food')) {
          noticeParts.push(
            'PubChem has no deposited interaction records for this compound — coverage is richest for approved drugs.',
          );
        }
        if (kinds.includes('target')) {
          noticeParts.push(
            'None of its assays names a molecular target, or PubChem holds no assay data for it.',
          );
        }
        if (kinds.includes('patent-cooccurrence')) {
          noticeParts.push("PubChem's patent co-occurrence panel lists no compound alongside it.");
        }
        if (!food) {
          noticeParts.push(
            'PubChem may also have no record for this CID — verify the CID with pubchem_search_compounds.',
          );
        }
      } else if (input.offset >= largestTotal) {
        noticeParts.push(
          `offset ${input.offset} is past every requested kind — the largest has ${largestTotal} record(s). Pass an offset below ${largestTotal}.`,
        );
      } else {
        noticeParts.push(
          `CID ${input.cid} has ${largestTotal} record(s) for the requested kind(s), but none read on this page carried a reportable interaction.`,
        );
      }
    }

    // Drug-food answers for approved drugs only; target answers for any assayed compound.
    if (!recordMissing && food?.totalRecords === 0 && !requestedKinds.includes('target')) {
      noticeParts.push(
        `For the molecular targets CID ${input.cid}'s assays name, request kinds: ["target"].`,
      );
    }

    if (pages.some((p) => p.namesUnavailable)) {
      noticeParts.push(
        'Target names could not be retrieved for this page, so those partners carry their identifier alone. Retry to fetch the names.',
      );
    }

    if (remaining.length > 0) {
      noticeParts.push(
        `More records remain — ${remaining
          .map((p) => `${p.kind}: pass offset=${p.nextOffset} of ${p.totalRecords} total`)
          .join('; ')}.`,
      );
    }

    if (noticeParts.length > 0) ctx.enrich.notice(noticeParts.join(' '));

    return { cid: input.cid, entries, paging };
  },

  format(result) {
    const lines: string[] = [`## Interactions — CID ${result.cid}`, ''];

    for (const p of result.paging) {
      const summary = `${p.returnedCount} entr${p.returnedCount === 1 ? 'y' : 'ies'} from ${p.totalRecords} ${RECORD_UNIT[p.kind]}`;
      lines.push(`- **${p.kind}** — ${summary}${p.truncated ? ' — truncated' : ''}`);
      if (p.nextOffset !== undefined) lines.push(`  Next offset: ${p.nextOffset}`);
    }
    if (result.paging.length > 0) lines.push('');

    if (result.entries.length === 0) {
      // Neutral wording: an empty page is "no data", "offset past the end", or "the records
      // read named no interaction" — the enrichment trailer's notice says which.
      lines.push('No interaction entries returned.');
      return [{ type: 'text', text: lines.join('\n') }];
    }

    for (const e of result.entries) {
      // A partner is a drug name an agent searches with, or a target label carrying the ID
      // pubchem_get_bioactivity filters on, so it renders as a code literal; one holding a line
      // break is a fenced block, indented to the list item's content column to stay inside it.
      const partner = e.partner ? ` ${literalData(e.partner).replaceAll('\n', '\n  ')}` : '';
      lines.push(`- (${e.kind})${partner} _(source: ${escapeMarkdownInline(e.source)})_`);
      // The interaction statement is upstream free text — render it as an
      // indented blockquote so the data/instruction boundary is explicit.
      for (const q of quoteData(e.text).split('\n')) lines.push(`  ${q}`);

      // A co-mentioned compound's fields, each on its own presence. The blank line ends the
      // statement's blockquote, which would otherwise absorb the next line as a continuation.
      const facts: string[] = [];
      if (e.partnerCid !== undefined) facts.push(`partnerCid: ${e.partnerCid}`);
      if (e.patents !== undefined) facts.push(`patents: ${e.patents}`);
      if (e.families !== undefined) facts.push(`families: ${e.families}`);
      if (facts.length > 0 || e.samplePatents) lines.push('');
      if (facts.length > 0) lines.push(`  ${facts.join(' · ')}`);
      if (e.samplePatents) {
        lines.push('  samplePatents:');
        for (const s of e.samplePatents) {
          // The patent ID is a value a reader copies, so a literal; the title is upstream prose,
          // quoted under its item. The `id:` label keeps the item's first line non-empty: an
          // item opening on a blank line cannot interrupt a paragraph, and its `-` would read as
          // a setext underline when an ID holding a line break renders as a fenced block.
          const granted = s.grantDate ? ` · grantDate: ${escapeMarkdownInline(s.grantDate)}` : '';
          lines.push(`  - id: ${literalData(s.id).replaceAll('\n', '\n    ')}${granted}`);
          for (const q of quoteData(s.title).split('\n')) lines.push(`    ${q}`);
        }
      }
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

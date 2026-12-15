/**
 * @fileoverview Get descriptive summaries for PubChem entities: assays, genes, proteins, or taxonomy.
 * @module mcp-server/tools/definitions/get-summary
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { getPubChemClient, type PubChemClient } from '@/services/pubchem/pubchem-client.js';
import { type AssayRecordStatus, MAX_INT32 } from '@/services/pubchem/types.js';
import { unlessFailed } from '@/services/pubchem/unless-failed.js';
import { normalizeProteinAccession } from './identifier-case.js';
import {
  type CappedInput,
  cappedInputsField,
  INPUT_CEILING,
  readPositiveInt32,
  renderCappedInputs,
  renderUnprocessed,
  splitBatch,
} from './input-caps.js';
import { clipEcho, copyBack, literalData, quoteData, renderNotice } from './untrusted-text.js';

const entityTypeEnum = z.enum(['assay', 'gene', 'protein', 'taxonomy']);

type EntityType = z.infer<typeof entityTypeEnum>;

/** Summaries looked up per call. Pieces a comma split yields past this are returned unprocessed. */
const MAX_IDENTIFIERS_PER_CALL = 10;

/** Malformed pieces an `invalid_identifier` message names; the rest are counted. */
const NAMED_INVALID_PIECES = 10;

/** Assay targets returned per summary and page. Kinase panels list hundreds (AID 1982: 314),
 * which would swamp a 10-assay batch. */
const TARGET_PAGE_SIZE = 25;

/** What each entityType's identifier is, as notices and errors name it. */
const ID_FORMS: Record<EntityType, string> = {
  assay: `positive integer AID up to ${MAX_INT32}`,
  gene: `positive integer NCBI Gene ID up to ${MAX_INT32}`,
  protein: 'UniProt accession',
  taxonomy: `positive integer NCBI Taxonomy ID up to ${MAX_INT32}`,
};

/** One identifier piece after splitting: the canonical ID to look up, or the piece as sent
 * when it is not in the form entityType expects. */
type Piece = { valid: true; id: string | number } | { valid: false; id: string };

/**
 * Split every identifier string on commas — PubChem's own list separator on all four summary
 * paths — trim each piece, and drop the empty ones. Numeric types accept a digits-only piece
 * naming an integer from 1 to `MAX_INT32` and echo it as that number (`"01000"` → 1000);
 * anything else is invalid and never reaches PubChem, which reads `+`, `;`, spaces, and signs
 * as a 400, `/`, `?`, `#` as path syntax, and an ID past the signed 32-bit range as invalid
 * (400) or absent (404).
 */
function splitIdentifiers(entityType: EntityType, identifiers: string[]): Piece[] {
  const pieces: Piece[] = [];
  for (const raw of identifiers) {
    for (const part of raw.split(',')) {
      const trimmed = part.trim();
      if (trimmed.length === 0) continue;
      if (entityType === 'protein') {
        pieces.push({ valid: true, id: normalizeProteinAccession(trimmed) });
        continue;
      }
      const id = readPositiveInt32(trimmed);
      pieces.push(id === undefined ? { valid: false, id: trimmed } : { valid: true, id });
    }
  }
  return pieces;
}

/**
 * Union-of-shapes schema for entity summaries. All fields are optional because the
 * set of populated fields depends on entityType (assay/gene/protein/taxonomy).
 * Fields absent from the upstream response are omitted entirely rather than filled
 * with empty strings or zeros.
 */
const entitySummaryDataSchema = z.object({
  aid: z.number().optional().describe('Assay ID — present on assay summaries.'),
  name: z.string().optional().describe('Primary display name.'),
  description: z.string().optional().describe('Descriptive text when available.'),
  comment: z
    .string()
    .optional()
    .describe(
      "The depositor's comment on the assay (assay summaries): often the activity threshold behind its Active calls, the source citation, and target notes. Lines joined with line breaks; omitted when PubChem records none or it is blank.",
    ),
  sourceName: z.string().optional().describe('Data source attribution (assay summaries).'),
  sourceId: z
    .string()
    .optional()
    .describe(
      "The depositor's own ID for the assay (assay summaries), e.g. the ChEMBL assay ID CHEMBL4810382; some depositors use a free-text label.",
    ),
  numSubstances: z.number().optional().describe('Substances tested (assay summaries).'),
  numActive: z.number().optional().describe('Substances marked active (assay summaries).'),
  method: z
    .string()
    .optional()
    .describe(
      'Assay method as PubChem labels it (assay summaries): "confirmatory" (dose-response), "screening" (primary screen), "summary", or "other". Omitted when PubChem records none.',
    ),
  targets: z
    .array(
      z
        .object({
          accession: z.string().optional().describe('Target protein or gene accession.'),
          name: z.string().optional().describe('Target name.'),
        })
        .describe('Assay target.'),
    )
    .optional()
    .describe(
      `One page of the assay's targets (assay summaries): up to ${TARGET_PAGE_SIZE}, sorted by accession, then name, entries missing a value last, starting at targetOffset. Empty when targetOffset is past the assay's last target. Omitted when PubChem lists no target with an accession or a name.`,
    ),
  targetCount: z
    .number()
    .optional()
    .describe(
      `Number of targets PubChem lists for the assay, across all pages (assay summaries). Read a longer list than targets holds ${TARGET_PAGE_SIZE} at a time with targetOffset. An entry PubChem gives neither an accession nor a name is counted here and left out of targets.`,
    ),
  numCompounds: z
    .number()
    .optional()
    .describe(
      'Compounds (CIDs) tested (assay summaries). List them with pubchem_search_compounds searchType "assay" and activeOnly: false — its default lists only the actives.',
    ),
  numActiveCompounds: z
    .number()
    .optional()
    .describe('Compounds (CIDs) the assay marked active (assay summaries).'),
  lastDataChange: z
    .string()
    .optional()
    .describe("Date the assay's data last changed, YYYY-MM-DD (assay summaries)."),
  geneId: z.number().optional().describe('NCBI Gene ID (gene summaries).'),
  symbol: z.string().optional().describe('Gene symbol (gene summaries).'),
  taxonomyId: z.number().optional().describe('NCBI Taxonomy ID (gene/protein/taxonomy summaries).'),
  taxonomy: z.string().optional().describe('Taxonomy scientific name (gene/protein summaries).'),
  synonyms: z.array(z.string()).optional().describe('Known synonyms / other names.'),
  proteinAccession: z.string().optional().describe('Protein accession (protein summaries).'),
  scientificName: z.string().optional().describe('Scientific name (taxonomy summaries).'),
  commonName: z.string().optional().describe('Common name (taxonomy summaries).'),
  rank: z.string().optional().describe('Taxonomic rank (taxonomy summaries).'),
  lineage: z
    .array(z.string())
    .optional()
    .describe(
      'Taxonomic lineage ordered from the most inclusive rank to the most specific, e.g. ["Eukaryota", "Metazoa", "Chordata"] (taxonomy summaries). Ranks that do not apply to the entity are omitted.',
    ),
});

type EntitySummaryData = z.infer<typeof entitySummaryDataSchema>;

const summaryRowSchema = z
  .object({
    identifier: z
      .union([
        z.string().describe('String identifier (e.g. UniProt accession).'),
        z.number().describe('Numeric identifier (e.g. AID, Gene ID, Tax ID).'),
      ])
      .describe(
        'Queried identifier: a number for assay, gene, and taxonomy; the accession for protein; the piece as sent when invalid.',
      ),
    found: z.boolean().describe('Whether the entity was found.'),
    invalid: z
      .boolean()
      .optional()
      .describe(
        'True when the identifier is not in the form entityType expects; it was not looked up. Omitted otherwise.',
      ),
    status: z
      .string()
      .optional()
      .describe(
        'Record status PubChem lists for an assay it has no live summary for (found: false), as PubChem writes it, e.g. "Revoked"; data.name then carries the record\'s title when PubChem keeps one. Omitted when PubChem has no record of the AID or the status could not be read; the notice says which.',
      ),
    data: entitySummaryDataSchema
      .optional()
      .describe(
        "Entity summary data. Populated fields depend on entityType. On an assay row with a status (found: false), only name: the record's title, when PubChem keeps one.",
      ),
  })
  .describe('Per-identifier summary result.');

type SummaryRow = z.infer<typeof summaryRowSchema>;

export const getSummary = tool('pubchem_get_summary', {
  title: 'Get Entity Summary',
  description:
    'Get descriptive summaries for PubChem entities by ID. Supports assays (AID), genes (Gene ID), proteins (UniProt accession), and taxonomy (Tax ID). Up to 10 per call; identifiers past that are returned in unprocessed for a follow-up call.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  input: z.object({
    entityType: entityTypeEnum.describe('Entity type. Determines ID format and returned fields.'),
    identifiers: z
      .array(z.string().describe('Entity identifier, or several joined with commas.'))
      .min(1)
      .max(INPUT_CEILING)
      .describe(
        `Entity identifiers. A comma-joined string is split into one identifier per piece, with whitespace trimmed. The per-call cap is ${MAX_IDENTIFIERS_PER_CALL} pieces: the first ${MAX_IDENTIFIERS_PER_CALL} are looked up, and any past that are returned in unprocessed, in input order, and reported in cappedInputs. More than ${INPUT_CEILING} pieces in all fails the call. ID form depends on entityType:\n- assay: AID, a positive integer, e.g. ["1000"]\n- gene: NCBI Gene ID, a positive integer, e.g. ["1956"]\n- protein: UniProt accession, e.g. ["P00533"]\n- taxonomy: NCBI Taxonomy ID, a positive integer, e.g. ["9606"]\nFor assay, gene, and taxonomy, a piece that is not a positive integer up to ${MAX_INT32} written in digits is marked invalid and not looked up.`,
      ),
    targetOffset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        `Zero-based index of the first target to return within each assay's target list, which is sorted by accession, then name, and read ${TARGET_PAGE_SIZE} at a time. The same offset is applied to every assay in the call. Pass the targetOffset the notice names for an assay to read its following page. Has no effect on gene, protein, and taxonomy summaries. Default: 0.`,
      ),
  }),
  output: z.object({
    entityType: z.string().describe('Entity type queried.'),
    summaries: z
      .array(summaryRowSchema)
      .describe('Summary results, one per identifier piece looked up, in input order.'),
    unprocessed: z
      .array(z.string())
      .optional()
      .describe(
        `Identifier pieces past the per-call cap of ${MAX_IDENTIFIERS_PER_CALL}, in input order, not looked up. Pass them in a follow-up call. Omitted when every piece was served.`,
      ),
  }),
  // Agent-facing context — requested/found counts, a notice when any identifier missed or was
  // invalid or any assay's targets end before or run past this page, and the per-call cap
  // disclosure when pieces were left unprocessed. Reaches structuredContent and content[]; keys
  // disjoint from output.
  enrichment: {
    requestedCount: z
      .number()
      .describe('Identifier pieces requested, counted after comma splitting.'),
    foundCount: z.number().describe('Identifiers resolved to a summary.'),
    notice: z
      .string()
      .optional()
      .describe(
        "Recovery guidance when identifiers were invalid or not found, when an assay has targets past this page, with the targetOffset that continues it, or when targetOffset is past an assay's last target.",
      ),
    cappedInputs: cappedInputsField,
  },
  enrichmentTrailer: {
    cappedInputs: { render: renderCappedInputs },
    notice: { render: renderNotice },
  },
  errors: [
    {
      reason: 'too_many_identifiers',
      code: JsonRpcErrorCode.ValidationError,
      when: `Comma splitting yields more than ${INPUT_CEILING} identifier pieces`,
      recovery: `Pass at most ${MAX_IDENTIFIERS_PER_CALL} identifier pieces per call — up to ${INPUT_CEILING} are accepted, with those past the first ${MAX_IDENTIFIERS_PER_CALL} returned in unprocessed — and send the rest in follow-up calls.`,
    },
    {
      reason: 'invalid_identifier',
      code: JsonRpcErrorCode.ValidationError,
      when: `No identifier piece is usable: every piece is blank, or, for assay, gene, or taxonomy, not a positive integer up to ${MAX_INT32}`,
      recovery: `Pass AIDs, Gene IDs, or Taxonomy IDs as positive integers up to ${MAX_INT32} (e.g. "1000") or protein UniProt accessions (e.g. "P00533"); find AIDs for a target with pubchem_search_assays.`,
    },
  ],

  async handler(input, ctx) {
    const client = getPubChemClient();
    const { entityType, targetOffset } = input;

    const pieces = splitIdentifiers(entityType, input.identifiers);
    // The schema bounds array entries, not the pieces one entry splits into.
    if (pieces.length > INPUT_CEILING) {
      throw ctx.fail(
        'too_many_identifiers',
        `${pieces.length} identifier pieces after comma splitting exceed the ceiling of ${INPUT_CEILING} per call.`,
      );
    }
    if (!pieces.some((p) => p.valid)) {
      const shown = pieces.slice(0, NAMED_INVALID_PIECES).map((p) => `"${clipEcho(String(p.id))}"`);
      const more = pieces.length - shown.length;
      const named = `${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}`;
      throw ctx.fail(
        'invalid_identifier',
        pieces.length === 0
          ? 'Every identifier is blank.'
          : `No ${entityType} identifier is a ${ID_FORMS[entityType]}: ${named}.`,
      );
    }
    const capped: CappedInput[] = [];
    const split = splitBatch('identifiers', pieces, MAX_IDENTIFIERS_PER_CALL, capped);
    const served = split.served;
    const unprocessed = split.unprocessed.map((p) => String(p.id));

    const records = await readSummaryRecords(client, entityType, served, ctx.signal);
    const looked = served.map((piece): SummaryRow => {
      if (!piece.valid) return { identifier: piece.id, found: false, invalid: true };
      const raw = records.get(piece.id);
      if (!raw) return { identifier: piece.id, found: false };
      const data = extractSummary(entityType, raw, targetOffset);
      return { identifier: piece.id, found: true, data };
    });
    const statuses: AssayStatuses =
      entityType === 'assay'
        ? await readMissingAssayStatuses(client, looked, ctx.signal)
        : new Map();
    const summaries = looked.map((row): SummaryRow => {
      const record = statuses.get(row.identifier);
      if (!record) return row;
      // The record's title rides where a found assay's summary carries its name.
      return record.name === undefined
        ? { ...row, status: record.status }
        : { ...row, status: record.status, data: { name: record.name } };
    });

    const foundCount = summaries.filter((s) => s.found).length;
    const invalidIds = served.filter((p) => !p.valid).map((p) => `"${clipEcho(String(p.id))}"`);
    const lookedUp = served.length - invalidIds.length;
    const notFound = lookedUp - foundCount;
    const listed = [...statuses].filter((e): e is [number, AssayRecordStatus] => e[1] != null);
    const unread = [...statuses].filter(([, status]) => status === undefined).map(([aid]) => aid);
    // A row PubChem lists by status is accounted for; the verify-the-ID advice is for the rest.
    const unexplained = notFound - summaries.filter((s) => s.status !== undefined).length;

    ctx.log.info('Summaries fetched', {
      entityType,
      requested: pieces.length,
      invalid: invalidIds.length,
      unprocessed: unprocessed.length,
      found: foundCount,
    });

    ctx.enrich({ requestedCount: pieces.length, foundCount });
    if (capped.length > 0) ctx.enrich({ cappedInputs: capped });
    const noticeParts: string[] = [];
    if (invalidIds.length > 0) {
      noticeParts.push(
        `Not looked up (${invalidIds.length} invalid): ${invalidIds.join(', ')} — each ${entityType} identifier must be a ${ID_FORMS[entityType]}.`,
      );
    }
    if (listed.length > 0) {
      const records = listed.map(
        ([aid, { status, name }]) =>
          `AID ${aid} (record status "${status}"${name === undefined ? '' : `, record name "${name}"`})`,
      );
      noticeParts.push(`PubChem has no live assay with ${records.join(', ')}.`);
      const titled = listed.filter(([, record]) => record.name !== undefined).length;
      if (titled > 0) {
        noticeParts.push(
          `If ${titled === 1 ? 'the' : 'a'} record name points to a biological target, search pubchem_search_assays for that target by gene symbol or protein name.`,
        );
      }
      const untitled = listed.filter(([, record]) => record.name === undefined);
      if (untitled.length > 0) {
        noticeParts.push(
          `PubChem keeps no name for the ${untitled.length === 1 ? 'record' : 'records'} of ${untitled.map(([aid]) => `AID ${aid}`).join(', ')}, so the response names no target to search for.`,
        );
      }
    }
    if (unexplained > 0) {
      noticeParts.push(
        `${unexplained} of ${lookedUp} ${entityType} identifier(s) not found. Verify the ID type matches entityType="${entityType}" (assay: AID, gene: Gene ID, protein: UniProt accession, taxonomy: Tax ID).`,
      );
    }
    if (unread.length > 0) {
      noticeParts.push(
        `PubChem's record status could not be read for ${unread.map((aid) => `AID ${aid}`).join(', ')}, so ${unread.length === 1 ? 'it' : 'they'} may be revoked rather than never issued.`,
      );
    }
    if (entityType === 'assay') noticeParts.push(...targetPageNotes(records, targetOffset));
    // notice() is last-wins: every part goes out in one call.
    if (noticeParts.length > 0) ctx.enrich.notice(noticeParts.join(' '));

    return unprocessed.length > 0
      ? { entityType, summaries, unprocessed }
      : { entityType, summaries };
  },

  /**
   * Caller and upstream values render per #88: identifiers, copy-back fields, and array entries
   * as code literals, other upstream strings escaped, the description as a quote. Each value
   * follows its label, so a literal holding a line break — a fenced block — ends its line.
   */
  format(result) {
    const lines: string[] = [`## ${capitalize(result.entityType)} Summaries`, ''];

    for (const s of result.summaries) {
      const identifier = copyBack(s.identifier);
      if (s.invalid) {
        lines.push(`**Identifier invalid for this entityType, not looked up:** ${identifier}`, '');
        // An invalid row is never found; format-parity's sample sets every field at once, and
        // reaches the rest of the row through this check.
        if (!s.found) continue;
      }

      lines.push(`**Identifier ${s.found ? 'found' : 'not found'}:** ${identifier}`);
      // An upstream label, escaped like the summary's other labels.
      if (s.status !== undefined) lines.push(`  Record status: ${escapeMarkdownInline(s.status)}`);
      // A found row's summary, or the name of a record PubChem lists only by status.
      const data = s.data ?? {};
      for (const [key, value] of Object.entries(data)) {
        if (value == null) continue;
        const label = `  ${formatKey(key)}:`;
        // description and comment are upstream prose — each framed as a blockquote, closed by a
        // blank line so the next field cannot continue the quote's paragraph.
        if ((key === 'description' || key === 'comment') && typeof value === 'string') {
          lines.push(
            label,
            ...quoteData(value)
              .split('\n')
              .map((q) => `  ${q}`),
            '',
          );
          continue;
        }
        if (key === 'targets' && data.targets) {
          const { targets, targetCount } = data;
          const share =
            targetCount !== undefined && targets.length < targetCount
              ? ` (${targetShare(targets.length, targetCount)})`
              : '';
          // Objects, not strings — each renders as accession and name, pipe-separated like synonyms.
          const items = targets.map(
            (t) =>
              `${t.accession === undefined ? 'accession not available' : literalData(t.accession)} — ${t.name === undefined ? 'name not available' : literalData(t.name)}`,
          );
          lines.push(`  Targets${share}: ${items.join(' | ') || 'none at this targetOffset'}`);
          continue;
        }
        if (Array.isArray(value)) {
          if (value.length === 0) continue;
          /**
           * synonyms / lineage — each entry a code literal, so its boundary survives the read
           * even when an entry holds the separator. Rendered in full: structuredContent carries
           * the whole array, so capping here would hide values the structured surface already
           * returned. Pipe-separated because synonyms carry their own commas ("Homo sapiens
           * Linnaeus, 1758").
           */
          lines.push(`${label} ${value.map((v) => literalData(String(v))).join(' | ')}`);
        } else if (typeof value === 'string') {
          const rendered = isCopyBack(result.entityType, key)
            ? literalData(value)
            : escapeMarkdownInline(value);
          lines.push(`${label} ${rendered}`);
        } else {
          lines.push(`${label} ${value}`);
        }
      }
      lines.push('');
    }

    if (result.unprocessed && result.unprocessed.length > 0) {
      lines.push(renderUnprocessed(result.unprocessed.map(literalData)));
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

// ── Upstream reads ──────────────────────────────────────────────────

/** PubChem's summary record of each valid identifier it has one for, by canonical ID: a call's
 * assays in one request, every other type one request per identifier. A repeated identifier is
 * sent once. */
async function readSummaryRecords(
  client: PubChemClient,
  entityType: EntityType,
  pieces: Piece[],
  signal: AbortSignal,
): Promise<Map<string | number, Record<string, unknown>>> {
  const ids = [...new Set(pieces.flatMap((p) => (p.valid ? [p.id] : [])))];
  if (entityType === 'assay') {
    return client.getAssaySummariesByAid(
      ids.filter((id) => typeof id === 'number'),
      signal,
    );
  }
  const read = await Promise.all(
    ids.map(async (id) => {
      const record = await client.getEntitySummary(entityType, id, signal);
      return record ? [[id, record] as const] : [];
    }),
  );
  return new Map(read.flat());
}

/** Per missing AID: PubChem's record status and title; null when PubChem has no record of the
 * AID; undefined when the read failed. */
type AssayStatuses = Map<SummaryRow['identifier'], AssayRecordStatus | null | undefined>;

/**
 * The record status and title of each distinct AID PubChem served no summary for — one side
 * lookup per AID, sent once every summary is in, so none takes a rate-limit slot ahead of a
 * summary. PUG REST answers a revoked AID as it answers one never issued; PUG View still lists a
 * revoked record, its status, and its title. A failed read degrades to undefined; a
 * cancellation ends the call.
 */
async function readMissingAssayStatuses(
  client: PubChemClient,
  rows: SummaryRow[],
  signal: AbortSignal,
): Promise<AssayStatuses> {
  const missing = new Set(
    rows.flatMap((r) =>
      !r.found && !r.invalid && typeof r.identifier === 'number' ? [r.identifier] : [],
    ),
  );
  return new Map(
    await Promise.all(
      [...missing].map(
        async (aid) => [aid, await unlessFailed(client.getAssayStatus(aid, signal))] as const,
      ),
    ),
  );
}

// ── Summary extraction per entity type ──────────────────────────────

function toNum(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return;
}

function toStr(v: unknown): string | undefined {
  if (typeof v === 'string' && v.length > 0) return v;
  if (typeof v === 'number') return String(v);
  if (Array.isArray(v)) {
    const joined = v.filter((x) => typeof x === 'string').join('\n');
    // Multi-line upstream prose of only empty or whitespace lines records nothing.
    return joined.trim().length > 0 ? joined : undefined;
  }
  return;
}

function toStrArr(v: unknown): string[] | undefined {
  if (Array.isArray(v)) {
    const arr = v.map((x) => (typeof x === 'string' ? x : String(x))).filter((s) => s.length > 0);
    return arr.length > 0 ? arr : undefined;
  }
  if (typeof v === 'string' && v.length > 0) return [v];
  return;
}

/**
 * Ranks of PubChem's `RankedLineage`, ordered most-inclusive-first. The upstream
 * object keys run the other way (Species first) and carry empty strings for ranks
 * that do not apply, so the flat lineage is rebuilt in this order with blanks dropped.
 */
const LINEAGE_RANKS = [
  'Superkingdom',
  'Kingdom',
  'Phylum',
  'Class',
  'Order',
  'Family',
  'Genus',
  'Species',
] as const;

/** Flatten a `RankedLineage` object into an ordered list of taxon names. */
function toLineage(v: unknown): string[] | undefined {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return;
  const ranked = v as Record<string, unknown>;
  const names = LINEAGE_RANKS.map((rank) => ranked[rank]).filter(
    (name): name is string => typeof name === 'string' && name.length > 0,
  );
  return names.length > 0 ? names : undefined;
}

type AssayTarget = NonNullable<EntitySummaryData['targets']>[number];

/** One `Target[]` entry (`{ Accession, Name }`) as an assay target; undefined when it has neither. */
function toTarget(v: unknown): AssayTarget | undefined {
  if (typeof v !== 'object' || v === null) return;
  const raw = v as Record<string, unknown>;
  const target: AssayTarget = {};
  const accession = toStr(raw.Accession);
  const name = toStr(raw.Name);
  if (accession !== undefined) target.accession = accession;
  if (name !== undefined) target.name = name;
  return accession === undefined && name === undefined ? undefined : target;
}

/** Ascending by UTF-16 code unit, the same in every locale; a missing value after every other. */
function compareValues(a: string | undefined, b: string | undefined): number {
  if (a === b) return 0;
  if (a === undefined) return 1;
  if (b === undefined) return -1;
  return a < b ? -1 : 1;
}

/**
 * One page of an assay's `Target` list, sorted by accession, then name. PubChem orders the list
 * differently between identical requests, so pages cut from it as served would skip and repeat
 * targets. An entry with neither value sorts after every other, so dropping those before the cut
 * moves no position. Undefined when no entry has either.
 */
function toTargetPage(listed: unknown[], offset: number): AssayTarget[] | undefined {
  const targets = listed
    .map(toTarget)
    .filter((t) => t !== undefined)
    .sort((a, b) => compareValues(a.accession, b.accession) || compareValues(a.name, b.name));
  return targets.length > 0 ? targets.slice(offset, offset + TARGET_PAGE_SIZE) : undefined;
}

/** How much of an assay's target list a page holds, as the notice and the `Targets` line put it. */
function targetShare(shown: number, total: number): string {
  return `${shown} of ${total} targets`;
}

/**
 * Notice sentences for the assays whose targets continue past the page at `offset`, each with the
 * targetOffset that continues it, and for those whose last target is before it. The list ends at
 * its last entry with an accession or a name: a page past that one would hold nothing.
 */
function targetPageNotes(
  records: Map<string | number, Record<string, unknown>>,
  offset: number,
): string[] {
  const cut: string[] = [];
  const passed: string[] = [];
  const next = offset + TARGET_PAGE_SIZE;
  for (const [aid, { Target }] of records) {
    if (!Array.isArray(Target)) continue;
    const end = Target.filter((t) => toTarget(t) !== undefined).length;
    if (next < end) {
      const share = targetShare(TARGET_PAGE_SIZE, Target.length);
      cut.push(`AID ${aid} (${share} on this page; pass targetOffset=${next} to continue)`);
    } else if (end > 0 && offset >= end) {
      passed.push(`AID ${aid} (${end} ${end === 1 ? 'target' : 'targets'})`);
    }
  }
  return [
    ...(cut.length > 0 ? [`More targets remain: ${cut.join(', ')}.`] : []),
    ...(passed.length > 0
      ? [
          `targetOffset ${offset} is past the last target of ${passed.join(', ')}; a lower targetOffset returns those targets.`,
        ]
      : []),
  ];
}

/** PubChem's `{ Year, Month, Day }` date object as `YYYY-MM-DD`; undefined when any part is missing. */
function toIsoDate(v: unknown): string | undefined {
  if (typeof v !== 'object' || v === null) return;
  const { Year, Month, Day } = v as Record<string, unknown>;
  const [y, m, d] = [toNum(Year), toNum(Month), toNum(Day)];
  if (y === undefined || m === undefined || d === undefined) return;
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Assign `value` to `target[key]` only when defined — keeps unknowns off the output. */
function put<K extends keyof EntitySummaryData>(
  target: EntitySummaryData,
  key: K,
  value: EntitySummaryData[K] | undefined,
): void {
  if (value !== undefined) target[key] = value;
}

function extractSummary(
  entityType: EntityType,
  raw: Record<string, unknown>,
  targetOffset: number,
): EntitySummaryData {
  const data: EntitySummaryData = {};
  switch (entityType) {
    case 'assay':
      put(data, 'aid', toNum(raw.AID));
      put(data, 'name', toStr(raw.Name ?? raw.AssayName));
      put(data, 'description', toStr(raw.Description));
      put(data, 'comment', toStr(raw.Comment));
      put(data, 'sourceName', toStr(raw.SourceName));
      put(data, 'sourceId', toStr(raw.SourceID));
      put(data, 'numSubstances', toNum(raw.SIDCountAll));
      put(data, 'numActive', toNum(raw.SIDCountActive));
      put(data, 'method', toStr(raw.Method));
      if (Array.isArray(raw.Target)) {
        put(data, 'targets', toTargetPage(raw.Target, targetOffset));
        put(data, 'targetCount', raw.Target.length);
      }
      put(data, 'numCompounds', toNum(raw.CIDCountAll));
      put(data, 'numActiveCompounds', toNum(raw.CIDCountActive));
      put(data, 'lastDataChange', toIsoDate(raw.LastDataChange));
      return data;
    case 'gene':
      put(data, 'geneId', toNum(raw.GeneID));
      put(data, 'symbol', toStr(raw.Symbol));
      put(data, 'name', toStr(raw.Name));
      put(data, 'taxonomyId', toNum(raw.TaxID ?? raw.TaxonomyID));
      put(data, 'taxonomy', toStr(raw.Taxonomy ?? raw.ScientificName));
      put(data, 'description', toStr(raw.Description ?? raw.Summary));
      put(data, 'synonyms', toStrArr(raw.Synonym ?? raw.OtherNames));
      return data;
    case 'protein':
      put(data, 'proteinAccession', toStr(raw.ProteinAccession ?? raw.Accession));
      put(data, 'name', toStr(raw.Name ?? raw.Title));
      put(data, 'taxonomyId', toNum(raw.TaxID ?? raw.TaxonomyID));
      put(data, 'taxonomy', toStr(raw.Taxonomy ?? raw.ScientificName));
      put(data, 'synonyms', toStrArr(raw.Synonym ?? raw.OtherNames));
      return data;
    case 'taxonomy':
      put(data, 'taxonomyId', toNum(raw.TaxonomyID ?? raw.TaxID));
      put(data, 'scientificName', toStr(raw.ScientificName));
      put(data, 'commonName', toStr(raw.CommonName));
      put(data, 'rank', toStr(raw.Rank));
      put(data, 'lineage', toLineage(raw.RankedLineage));
      put(data, 'synonyms', toStrArr(raw.Synonym));
      return data;
  }
}

/**
 * Whether a scalar summary field is one an agent may send back to a `pubchem_*` tool — a gene
 * symbol, a gene or protein name (`pubchem_search_assays` genesymbol and proteinname targets), a
 * protein accession — or carry to the depositor's database (an assay's source ID, such as a
 * ChEMBL assay ID), and so renders as a code literal. Assay names, source names, methods, and
 * taxonomy names are labels, rendered as escaped text.
 */
function isCopyBack(entityType: string, key: string): boolean {
  return (
    key === 'symbol' ||
    key === 'proteinAccession' ||
    key === 'sourceId' ||
    (key === 'name' && entityType !== 'assay')
  );
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function formatKey(key: string): string {
  return key
    .replace(/([A-Z])/g, ' $1')
    .replace(/^./, (s) => s.toUpperCase())
    .trim();
}

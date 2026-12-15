/**
 * @fileoverview Get a compound's bioactivity profile — which assays tested it,
 * activity outcomes, target information, and quantitative values.
 * @module mcp-server/tools/definitions/get-bioactivity
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import { getPubChemClient } from '@/services/pubchem/pubchem-client.js';
import {
  type ActivityValue,
  type AssayTargetActivity,
  type BioactivityRow,
  MAX_CID,
  MAX_INT32,
  type TargetGroup,
} from '@/services/pubchem/types.js';
import { normalizeProteinAccession } from './identifier-case.js';
import {
  type CappedInput,
  capPageSize,
  cappedInputsField,
  INPUT_CEILING,
  readIdList,
  renderCappedInputs,
} from './input-caps.js';
import { clipEcho, literalData, renderNotice } from './untrusted-text.js';

/** Assays served per page; a larger maxResults is clamped to this. */
const MAX_RESULTS_CAP = 100;

/** PubChem's assay types, lowercased — the vocabulary pubchem_get_summary reports as an
 * assay's method. */
const ASSAY_TYPES = ['confirmatory', 'screening', 'summary', 'other'] as const;

const activityValueSchema = z
  .object({
    name: z
      .string()
      .optional()
      .describe('Measurement name (e.g. IC50, EC50, Ki). Omitted when not reported.'),
    value: z.number().describe('Measured value.'),
    unit: z
      .string()
      .optional()
      .describe('Unit of measurement (e.g. uM, nM). Omitted when not reported.'),
    outcome: z
      .string()
      .optional()
      .describe(
        "Outcome of the rows this value came from, present only when it differs from the outcome of the target it is listed under — e.g. an Inactive row's AC50 under an Active target. Such a value never matches activityName and never sets the potency order.",
      ),
  })
  .describe('Quantitative activity measurement entry.');

/** The identifiers a target filter matches. */
interface TargetMatch {
  accessions: Set<string>;
  geneIds: Set<number>;
}

/** What the target filter matches, resolved against the compound's identifier groups. */
type TargetFilter =
  | { kind: 'none' }
  | ({ kind: 'match'; label: string } & TargetMatch)
  | { kind: 'conflict'; geneGroup: TargetGroup; accessionGroup: TargetGroup; label: string };

const matchesTarget = (match: TargetMatch, accession?: string, geneId?: number): boolean =>
  (accession !== undefined && match.accessions.has(accession)) ||
  (geneId !== undefined && match.geneIds.has(geneId));

/**
 * The record as reported under a target filter: unchanged when its first target matches;
 * with the first matching later target reported in its place — and the first target moved
 * to the head of otherTargets — when only a later one does; undefined when none matches.
 */
function reportMatchingTarget(row: BioactivityRow, match: TargetMatch): BioactivityRow | undefined {
  if (matchesTarget(match, row.targetAccession, row.targetGeneId)) return row;
  const others = row.otherTargets ?? [];
  const reported = others.find((t) => matchesTarget(match, t.accession, t.geneId));
  if (!reported) return;

  const first: AssayTargetActivity = { outcome: row.outcome, activityValues: row.activityValues };
  if (row.targetAccession) first.accession = row.targetAccession;
  if (row.targetGeneId) first.geneId = row.targetGeneId;
  const promoted: BioactivityRow = {
    aid: row.aid,
    assayName: row.assayName,
    outcome: reported.outcome,
    activityValues: reported.activityValues,
    otherTargets: [first, ...others.filter((t) => t !== reported)],
  };
  if (reported.accession) promoted.targetAccession = reported.accession;
  if (reported.geneId) promoted.targetGeneId = reported.geneId;
  // The assay type and citations describe the AID, whichever target is reported.
  if (row.assayType) promoted.assayType = row.assayType;
  if (row.pmids) promoted.pmids = row.pmids;
  return promoted;
}

/** `frame` shapes each accession — a notice passes {@link clipEcho}, since one may be the
 * caller's own string. */
const describeTargetIds = (
  geneIds: Iterable<number>,
  accessions: Iterable<string>,
  frame: (accession: string) => string = (a) => a,
): string =>
  [
    ...[...geneIds].map((id) => `GeneID:${id}`),
    ...[...accessions].map((a) => `accession:${frame(a)}`),
  ].join(' ');

/** How a notice names the aid filter: its AIDs when there are a few, otherwise their count (the
 * aidFilter echo lists them all). */
const describeAidFilter = (aids: number[]): string =>
  aids.length <= 10 ? `aid=[${aids.join(', ')}]` : `aid (${aids.length} AIDs)`;

/**
 * Expand the caller's Gene ID and/or accession to every identifier the compound's assay
 * table connects them to. Both inputs name one target: they match either, unless the table
 * places them in two different groups. An identifier the table never pairs matches exactly.
 */
function resolveTargetFilter(
  geneId: number | undefined,
  accession: string | undefined,
  groups: TargetGroup[],
): TargetFilter {
  if (geneId == null && !accession) return { kind: 'none' };
  const geneGroup = geneId != null ? groups.find((g) => g.geneIds.includes(geneId)) : undefined;
  const accessionGroup = accession
    ? groups.find((g) => g.accessions.includes(accession))
    : undefined;
  if (geneId != null && accession && geneGroup && accessionGroup && geneGroup !== accessionGroup) {
    return {
      kind: 'conflict',
      geneGroup,
      accessionGroup,
      label: describeTargetIds([geneId], [accession]),
    };
  }
  const geneIds = new Set(geneId != null ? [geneId] : []);
  const accessions = new Set(accession ? [accession] : []);
  for (const group of [geneGroup, accessionGroup]) {
    for (const id of group?.geneIds ?? []) geneIds.add(id);
    for (const a of group?.accessions ?? []) accessions.add(a);
  }
  return { kind: 'match', geneIds, accessions, label: describeTargetIds(geneIds, accessions) };
}

/** A measurement name as the activity-name filter compares it: trimmed, case folded. */
const nameKey = (name: string): string => name.trim().toLowerCase();

/** Orders measurement names by code unit regardless of case, then by code unit as written for
 * spellings that differ only in case — the same order on every runtime, as a locale compare is
 * not. */
function compareNames(a: string, b: string): number {
  const [x, y] = [a.toLowerCase(), b.toLowerCase()];
  if (x !== y) return x < y ? -1 : 1;
  if (a !== b) return a < b ? -1 : 1;
  return 0;
}

/** A value the activity-name filter can keep: named, and from a row whose outcome is its
 * target's — a value tagged with another row outcome never matches. */
const matchableName = (v: ActivityValue): string | undefined =>
  v.outcome === undefined ? v.name : undefined;

/**
 * The record with its reported target's values narrowed to the matchable ones whose name
 * `names` holds (by {@link nameKey}); undefined when none is. `otherTargets` are left as they
 * are.
 */
function keepNamedValues(
  row: BioactivityRow,
  names: Map<string, string>,
): BioactivityRow | undefined {
  const kept = row.activityValues.filter((v) => {
    const name = matchableName(v);
    return name !== undefined && names.has(nameKey(name));
  });
  return kept.length > 0 ? { ...row, activityValues: kept } : undefined;
}

/** Rows ordered by their lowest activity value, ascending, ties to the lower AID. Every row
 * holds at least one value, every value in a compound's table shares one unit, and none carries
 * a row-outcome tag: {@link keepNamedValues}, which the potency order always follows, drops
 * those. */
function byPotency(rows: BioactivityRow[]): BioactivityRow[] {
  return rows
    .map((row) => ({
      row,
      lowest: row.activityValues.reduce((min, v) => Math.min(min, v.value), Infinity),
    }))
    .sort((a, b) => a.lowest - b.lowest || a.row.aid - b.row.aid)
    .map(({ row }) => row);
}

export const getBioactivity = tool('pubchem_get_bioactivity', {
  title: 'Get Bioactivity',
  description:
    'Get a compound\'s bioactivity profile: which assays tested it, activity outcomes (Active/Inactive/Inconclusive), target identifiers (NCBI Gene ID, UniProt/GenBank accession), quantitative values (IC50, EC50, Ki, etc.), each assay\'s type (confirmatory, screening, summary, other), and the PubMed IDs it cites. Filter by outcome, a specific molecular target (NCBI Gene ID or protein accession), named AIDs, assay type, and/or activity name (e.g. IC50) to focus the profile, and rank by potency within the named measurements — e.g. "is this compound active against target T in confirmatory assays?", "what is its lowest IC50 against T?", or "what did it do in AID N?".',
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
    outcomeFilter: z
      .enum(['active', 'inactive', 'all'])
      .default('all')
      .describe(
        'Filter by activity outcome against each assay\'s reported target: the target a target filter matched, else the first target the assay lists. That outcome reads over every row the assay holds for the compound against the target (one per substance tested): Active when any row is Active, as PubChem lists a compound\'s active assays; otherwise the first of Probe, Inconclusive, Inactive, Unspecified that a row records. For a multi-target assay, outcomes against its other targets (in otherTargets) do not count. "active" keeps assays where that outcome is Active — most useful for understanding biological profile. Default: "all".',
      ),
    targetGeneId: z
      .number()
      .int()
      .min(1)
      .max(MAX_INT32)
      .optional()
      .describe(
        `Filter to assays against this NCBI Gene ID (1 to ${MAX_INT32}), including assays recorded only under a protein accession this compound's assay table pairs with the Gene ID (e.g. 5742 also reaches rows carrying only P23219 when another row pairs the two). Obtain Gene IDs from the GeneID:N in a pubchem_get_compound_interactions target entry's partner (kinds: ["target"]) or the targetGeneId field of a result here without a target filter (rows from untargeted screens carry none). Combine with outcomeFilter="active" to answer "is this compound active against target T?".`,
      ),
    targetAccession: z
      .string()
      .optional()
      .describe(
        'Filter to assays against this target protein accession (UniProt/RefSeq/GenBank/PDB chain), e.g. "P35354", including assays recorded only under a Gene ID or another accession this compound\'s assay table pairs with it. Trimmed and uppercased before matching; a PDB chain ID (the "A" in "1ZHH_A") is kept as given. A blank value applies no accession filter. With targetGeneId, both must name the same target — when the table ties them to different targets, nothing matches. Obtain accessions from an assay\'s targets in pubchem_get_summary (entityType "assay"), the accession:X in a pubchem_get_compound_interactions target entry\'s partner, or the targetAccession field of a result here without a target filter.',
      ),
    // A lone AID, as pubchem_search_compounds takes `aid`, reads as a one-AID list.
    aid: z
      .preprocess(
        readIdList,
        z
          .array(
            z
              .number()
              .int()
              .min(1)
              .max(MAX_INT32)
              .describe(`PubChem Assay ID (AID), from 1 to ${MAX_INT32}.`),
          )
          .min(1)
          .max(INPUT_CEILING),
      )
      .optional()
      .describe(
        `Keep only these assays, by PubChem Assay ID (up to ${INPUT_CEILING}; a repeated AID counts once) — e.g. the AIDs pubchem_search_assays found for a target, or the one pubchem_search_compounds listed this compound under. Combines with every other filter, before sort and offset, so filteredCount and paging count only the listed assays. A listed AID with no row in this compound's assay summary is returned in aidsNotInProfile.`,
      ),
    assayType: z
      .array(z.enum(ASSAY_TYPES))
      .min(1)
      .optional()
      .describe(
        'Keep only assays of these types: "confirmatory" (dose-response and other follow-up assays), "screening" (primary high-throughput screens), "summary" (records summarizing a project\'s assays), "other". Matched against PubChem\'s Assay Type regardless of case; an assay with no recorded type matches none. Combines with outcomeFilter and the target filters — an assay must pass all of them. Omit to keep every type.',
      ),
    activityName: z
      .array(z.string())
      .min(1)
      .optional()
      .describe(
        'Keep only assays whose reported target has an activity value with one of these measurement names (e.g. ["IC50"], ["Ki", "Kd"]), and narrow that target\'s activityValues to the matching values; otherTargets are left as they are. Names match whole and regardless of case ("ic50" matches "IC50", not "IC50 relative"); a value with no name, or one carrying its own outcome (from a row whose outcome differs from the target\'s), never matches; blank entries are ignored, so a list of only blank entries names no measurement and applies no name filter, which notice reports. Applied after the outcome, target, assay-type, and AID filters, so filteredCount and paging count only the assays it keeps.',
      ),
    sort: z
      .enum(['table', 'potency'])
      .default('table')
      .describe(
        '"table" (default) keeps PubChem\'s assay order (by AID). "potency" orders assays by their lowest matching activity value, ascending (most potent first), ties to the lower AID; every value in a compound\'s table shares one unit (uM), and a value carrying its own outcome never matches, so it never sets the order. "potency" requires activityName: the value column also holds non-potency measurements (Cmax, solubility, rate constants, unnamed values), so a name-blind order would rank them as potencies.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Zero-based index of the first assay to return, applied after every filter and the sort order. Pass the nextOffset from a previous call to read the following page. Default: 0.',
      ),
    maxResults: z
      .number()
      .int()
      .min(1)
      .max(INPUT_CEILING)
      .default(20)
      .describe(
        `Max assay results to return per page. The per-call cap is ${MAX_RESULTS_CAP}: a larger value (up to ${INPUT_CEILING}) returns a page of ${MAX_RESULTS_CAP} and is reported in cappedInputs. Well-studied compounds have thousands of records; use offset to reach the ones past this page. Default: 20.`,
      ),
  }),
  // The target filters are reached via pubchem_search_assays, whose targetType names
  // them `geneid` and `proteinaccession`; a caller carrying an identifier across sends
  // the bare noun. Each maps to exactly one declared filter.
  inputAliases: { geneId: 'targetGeneId', accession: 'targetAccession' },
  output: z.object({
    cid: z.number().describe('PubChem Compound ID.'),
    totalAssays: z.number().describe('Total unique assays for this compound.'),
    activeCount: z
      .number()
      .describe(
        'Assays whose outcome against their first listed target is "Active", across all assays and before any filter: Active when any of the compound\'s rows for it is Active, as PubChem lists a compound\'s active assays. A multi-target assay counts by its first target only.',
      ),
    inactiveCount: z
      .number()
      .describe(
        'Assays whose outcome against their first listed target is "Inactive", across all assays and before any filter. An outcome reads Active when any of the compound\'s rows for it is Active, so an Inactive assay has no Active, Probe, or Inconclusive row for that target. A multi-target assay counts by its first target only.',
      ),
    results: z
      .array(
        z
          .object({
            aid: z.number().describe('PubChem Assay ID.'),
            assayName: z.string().describe('Assay name/title.'),
            assayType: z
              .string()
              .optional()
              .describe(
                "PubChem's assay type as written: Confirmatory, Screening, Summary, or Other. Omitted when PubChem records none.",
              ),
            pmids: z
              .array(z.number())
              .optional()
              .describe(
                'PubMed IDs of the publications the assay cites, highest (most recently assigned) first. Omitted when it cites none.',
              ),
            outcome: z
              .string()
              .describe(
                "Activity outcome against the reported target — the one a target filter matched, else the assay's first: Active, Inactive, Inconclusive, Unspecified. Read over every row the assay holds for the compound against that target: Active when any row is Active, otherwise the first of Probe, Inconclusive, Inactive, Unspecified that a row records.",
              ),
            targetAccession: z
              .string()
              .optional()
              .describe(
                "Reported target's protein accession (UniProt/RefSeq/GenBank/PDB chain). Omitted when none of the assay's rows for the target names one.",
              ),
            targetGeneId: z
              .number()
              .optional()
              .describe(
                "Reported target's NCBI Gene ID. Omitted when none of the assay's rows for the target names one.",
              ),
            activityValues: z
              .array(activityValueSchema)
              .describe('Quantitative activity measurements against the reported target.'),
            otherTargets: z
              .array(
                z
                  .object({
                    accession: z
                      .string()
                      .optional()
                      .describe(
                        "Protein accession. Omitted when none of the assay's rows for the target names one.",
                      ),
                    geneId: z
                      .number()
                      .optional()
                      .describe(
                        "NCBI Gene ID. Omitted when none of the assay's rows for the target names one.",
                      ),
                    outcome: z.string().describe('Activity outcome against this target.'),
                    activityValues: z
                      .array(activityValueSchema)
                      .describe('Quantitative activity measurements against this target.'),
                  })
                  .describe('Another target of the assay, with its own outcome and values.'),
              )
              .optional()
              .describe(
                "The assay's other targets, each with its own outcome and measurements. Present only for an assay whose rows name more than one target.",
              ),
          })
          .describe('Assay result entry.'),
      )
      .describe('Assay results matching the filter.'),
  }),
  // Agent-facing context — filter echo, the page boundary, and a notice distinguishing
  // "no data" from "filter excluded everything". Reaches structuredContent and content[];
  // keys disjoint from output (cid/totalAssays live there).
  //
  // Bounded-total convention: a reported total states only what the server actually
  // observed, and pairs with an `…AtLeast` floor when the exact figure is unknowable.
  // Every count here is exact and needs no such twin — PubChem's assay summary has no
  // pagination of its own, so the full table is in hand before any filter runs.
  enrichment: {
    outcomeFilter: z.string().describe('Outcome filter applied: active, inactive, or all.'),
    targetFilter: z
      .string()
      .optional()
      .describe(
        "Target identifiers matched, when a target filter is set: those passed plus every Gene ID and accession the compound's assay table pairs with them. When the two inputs name different targets, only the two inputs.",
      ),
    aidFilter: z
      .array(z.number())
      .optional()
      .describe('AIDs the aid filter applied, when aid is set: each once, in input order.'),
    aidsNotInProfile: z
      .array(z.number())
      .optional()
      .describe(
        "Listed AIDs with no row in this compound's assay summary, in input order: PubChem records no result for the compound under them, apart from an AID the other filters removed. Omitted when every listed AID has one.",
      ),
    assayTypeFilter: z
      .string()
      .optional()
      .describe(
        'Assay types kept, comma-separated (e.g. "confirmatory, summary"), when assayType is set.',
      ),
    activityNameFilter: z
      .array(z.string())
      .optional()
      .describe(
        'Activity names applied, when activityName is set: each as passed, trimmed, with a repeat in another case dropped.',
      ),
    sort: z
      .string()
      .optional()
      .describe('"potency" when assays are ordered by potency; omitted for table order.'),
    filteredCount: z
      .number()
      .describe(
        'Exact number of assays matching the outcome, target, AID, assay-type, and activity-name filters, across all pages.',
      ),
    returnedCount: z.number().describe('Assays returned on this page.'),
    offset: z.number().describe('Zero-based index of the first assay returned.'),
    nextOffset: z
      .number()
      .optional()
      .describe(
        'Offset to pass on the next call to continue past this page. Omitted when no further assays match.',
      ),
    truncated: z.boolean().optional().describe('True when matching assays remain past this page.'),
    shown: z.number().optional().describe('Assays returned on this page.'),
    cap: z
      .number()
      .optional()
      .describe(
        'The page size applied: maxResults, or the per-call cap when maxResults exceeds it.',
      ),
    cappedInputs: cappedInputsField,
    notice: z
      .string()
      .optional()
      .describe(
        'Recovery guidance when the filters yield no results or the compound has no bioactivity data; the targetAccession or activityName input ignored because it held only blanks; and paging guidance when matching assays remain past this page.',
      ),
  },
  enrichmentTrailer: {
    cappedInputs: { render: renderCappedInputs },
    // As a JSON array in a code literal: a name may hold a comma, and the literal is a value
    // an agent can pass back as activityName.
    activityNameFilter: {
      render: (names: string[]) => `**activityNameFilter:** ${literalData(JSON.stringify(names))}`,
    },
    // AID lists as JSON arrays an agent can pass back as aid.
    aidFilter: {
      render: (aids: number[]) => `**aidFilter:** ${literalData(JSON.stringify(aids))}`,
    },
    aidsNotInProfile: {
      render: (aids: number[]) => `**aidsNotInProfile:** ${literalData(JSON.stringify(aids))}`,
    },
    notice: { render: renderNotice },
  },
  errors: [
    {
      reason: 'missing_activity_name',
      code: JsonRpcErrorCode.ValidationError,
      when: 'sort is "potency" and activityName names no measurement',
      recovery:
        'Pass activityName with the measurement to rank by (e.g. ["IC50"]) alongside sort "potency", or omit sort for table order.',
    },
  ],

  async handler(input, ctx) {
    // The names the activity-name filter keeps, keyed by nameKey: each as passed, trimmed, the
    // first spelling of a name repeated in another case.
    const activityNames = new Map<string, string>();
    for (const raw of input.activityName ?? []) {
      const name = raw.trim();
      if (name && !activityNames.has(nameKey(name))) activityNames.set(nameKey(name), name);
    }
    if (input.sort === 'potency' && activityNames.size === 0) {
      throw ctx.fail(
        'missing_activity_name',
        'sort "potency" ranks assays by the values of the measurements activityName names, and it names none.',
      );
    }

    const client = getPubChemClient();
    const { rows: allRows, targetGroups } = await client.getAssaySummary(input.cid, ctx.signal);

    const activeCount = allRows.filter((r) => r.outcome === 'Active').length;
    const inactiveCount = allRows.filter((r) => r.outcome === 'Inactive').length;

    // Filter by AID, then by target, outcome, assay type, and activity name — pure filters on
    // rows already in hand. The target filter expands each identifier through the pairs the
    // compound's own table records, matches any target an assay names, and reports the matching
    // one; the outcome and activity-name filters then read the reported target.
    const aidFilter = [...new Set(input.aid ?? [])];
    const profileAids = new Set(allRows.map((r) => r.aid));
    const aidsNotInProfile = aidFilter.filter((aid) => !profileAids.has(aid));
    // Trimmed before normalizing: a leading space defeats its PDB-chain test. A blank value reads
    // as omitted.
    const trimmedAccession = input.targetAccession?.trim();
    const targetAccession = trimmedAccession
      ? normalizeProteinAccession(trimmedAccession)
      : undefined;
    const target = resolveTargetFilter(input.targetGeneId, targetAccession, targetGroups);
    let filtered = allRows;
    if (aidFilter.length > 0) {
      const listed = new Set(aidFilter);
      filtered = filtered.filter((r) => listed.has(r.aid));
    }
    if (target.kind === 'conflict') {
      filtered = [];
    } else if (target.kind === 'match') {
      filtered = filtered.flatMap((r) => reportMatchingTarget(r, target) ?? []);
    }
    if (input.outcomeFilter === 'active') {
      filtered = filtered.filter((r) => r.outcome === 'Active');
    } else if (input.outcomeFilter === 'inactive') {
      filtered = filtered.filter((r) => r.outcome === 'Inactive');
    }
    const assayTypes = input.assayType ? [...new Set(input.assayType)] : [];
    if (assayTypes.length > 0) {
      const kept = new Set<string>(assayTypes);
      filtered = filtered.filter((r) => r.assayType && kept.has(r.assayType.trim().toLowerCase()));
    }
    const assayTypeFilter = assayTypes.join(', ');
    const targetLabel = target.kind === 'none' ? '' : target.label;
    const outcomeSet = input.outcomeFilter !== 'all';
    // The filters that narrowed the rows before the name filter, as a notice names them.
    const filters = [
      ...(aidFilter.length > 0 ? [describeAidFilter(aidFilter)] : []),
      ...(target.kind === 'match'
        ? [`the target filter (${describeTargetIds(target.geneIds, target.accessions, clipEcho)})`]
        : []),
      ...(outcomeSet ? [`outcomeFilter="${input.outcomeFilter}"`] : []),
      ...(assayTypeFilter ? [`assayType="${assayTypeFilter}"`] : []),
    ];
    // What the AID, outcome, target, and assay-type filters kept, before the name filter narrows
    // it.
    const keptByOtherFilters = filtered;
    if (activityNames.size > 0) {
      filtered = filtered.flatMap((r) => keepNamedValues(r, activityNames) ?? []);
    }
    if (input.sort === 'potency') filtered = byPotency(filtered);

    // Offset is applied client-side: PubChem's assay summary endpoint accepts no
    // offset/start/limit/page parameter, so getAssaySummary already holds every row.
    const capped: CappedInput[] = [];
    const pageSize = capPageSize('maxResults', input.maxResults, MAX_RESULTS_CAP, capped);
    const results = filtered.slice(input.offset, input.offset + pageSize);
    const nextOffset = input.offset + results.length;
    const hasMore = nextOffset < filtered.length;

    ctx.log.info('Bioactivity fetched', {
      cid: input.cid,
      total: allRows.length,
      active: activeCount,
      filtered: filtered.length,
      offset: input.offset,
      returned: results.length,
    });

    ctx.enrich({
      outcomeFilter: input.outcomeFilter,
      filteredCount: filtered.length,
      returnedCount: results.length,
      offset: input.offset,
    });
    if (targetLabel) ctx.enrich({ targetFilter: targetLabel });
    if (aidFilter.length > 0) ctx.enrich({ aidFilter });
    if (aidsNotInProfile.length > 0) ctx.enrich({ aidsNotInProfile });
    if (assayTypeFilter) ctx.enrich({ assayTypeFilter });
    if (activityNames.size > 0) ctx.enrich({ activityNameFilter: [...activityNames.values()] });
    if (input.sort === 'potency') ctx.enrich({ sort: input.sort });
    if (hasMore) ctx.enrich({ nextOffset });
    if (capped.length > 0) ctx.enrich({ cappedInputs: capped });

    // No listed AID in the profile explains an empty page on its own: it joins the no-data and
    // conflicting-target notices, and stands in for the none-match one.
    const noneListed =
      aidFilter.length > 0 && aidsNotInProfile.length === aidFilter.length
        ? `${aidFilter.length === 1 ? `AID ${aidFilter[0]} has no result` : `None of the ${aidFilter.length} AIDs in aid has a result`} for CID ${input.cid} in PubChem's assay summary. PubChem files a result under the CID of the substance the assay tested, which may be this compound's parent or a salt form: pubchem_search_compounds with searchType "assay", the AID as aid, and activeOnly false lists the CIDs an assay tested.`
        : undefined;
    let notice: string | undefined;
    let paging: string | undefined;
    if (allRows.length === 0) {
      notice = `No bioactivity data found for CID ${input.cid}. The compound may be uncharacterized, or verify the CID with pubchem_search_compounds.`;
    } else if (target.kind === 'conflict') {
      notice = `targetGeneId ${input.targetGeneId} and targetAccession ${targetAccession} name different targets in CID ${input.cid}'s assays: GeneID ${input.targetGeneId} belongs to [${describeTargetIds(target.geneGroup.geneIds, target.geneGroup.accessions)}], accession ${targetAccession} belongs to [${describeTargetIds(target.accessionGroup.geneIds, target.accessionGroup.accessions)}]. Pass one of the two, or call once per target.`;
    } else if (keptByOtherFilters.length === 0) {
      if (!noneListed) {
        const recovery =
          target.kind === 'match'
            ? "Verify the target identifier appears in this compound's assays, or widen the filter."
            : assayTypeFilter
              ? `Widen or omit assayType${outcomeSet ? ', or use outcomeFilter="all",' : ''} to see them.`
              : 'Use outcomeFilter="all" to see them.';
        const [first, ...rest] = filters;
        notice = `CID ${input.cid} has ${allRows.length} assay(s) but none match ${first}${rest.length > 0 ? ` with ${rest.join(' and ')}` : ''}. ${recovery}`;
      }
    } else if (filtered.length === 0) {
      // The name filter removed every assay the others kept: name what those assays carry, the
      // only way a caller learns a table's spelling of a measurement.
      const asked = [...activityNames.values()].map((n) => `"${clipEcho(n)}"`).join(' or ');
      const values = keptByOtherFilters.flatMap((r) => r.activityValues);
      const carried = [...new Set(values.flatMap((v) => matchableName(v)?.trim() || []))].sort(
        compareNames,
      );
      const recovery =
        carried.length > 0
          ? `Activity names on those assays: ${carried.join(', ')}. Pass one of them in activityName.`
          : values.some((v) => v.name?.trim())
            ? "Their named values come only from rows whose outcome differs from the assay's (marked with that outcome), which activityName never matches; omit activityName to see them."
            : 'Those assays report no named activity values; omit activityName to see them.';
      notice = `CID ${input.cid} has ${keptByOtherFilters.length} assay(s)${filters.length > 0 ? ' matching the other filters' : ''} but none reports an activity value named ${asked} against its reported target. ${recovery}`;
    } else if (results.length === 0) {
      notice = `offset ${input.offset} is past the ${filtered.length} assay(s) matching the filter. Pass an offset below ${filtered.length}.`;
    } else if (hasMore) {
      paging = `Showing assays ${input.offset + 1}-${nextOffset} of ${filtered.length}. Pass offset=${nextOffset} for the next page.`;
    }
    // A blank filter the caller sent is ignored, and said so. An empty targetAccession is the
    // unset value form-based clients send for an untouched field, so it stays silent.
    const ignored = [
      ...(input.targetAccession && !trimmedAccession
        ? ['targetAccession holds only whitespace, so no accession filter was applied.']
        : []),
      ...(input.activityName && activityNames.size === 0
        ? ['activityName holds only blank names, so no activity-name filter was applied.']
        : []),
    ];
    // One write: a notice is last-wins, and truncated() writes its guidance there.
    const text = [notice, noneListed, ...ignored, paging].filter((n) => n !== undefined).join(' ');
    if (paging) ctx.enrich.truncated({ shown: results.length, cap: pageSize, guidance: text });
    else if (text) ctx.enrich.notice(text);

    return {
      cid: input.cid,
      totalAssays: allRows.length,
      activeCount,
      inactiveCount,
      results,
    };
  },

  format(result) {
    const lines: string[] = [
      `## Bioactivity — CID ${result.cid}`,
      `Total assays: ${result.totalAssays} | Active: ${result.activeCount} | Inactive: ${result.inactiveCount}`,
      '',
    ];

    if (result.results.length === 0) {
      lines.push('No matching assay results.');
      return [{ type: 'text', text: lines.join('\n') }];
    }

    // An accession is one an agent passes back as targetAccession, so it renders as a code
    // literal; assay names, types, outcomes, and measurement labels are PubChem's text, escaped.
    const targetIds = (geneId?: number, accession?: string) =>
      [geneId ? `GeneID:${geneId}` : undefined, accession && literalData(accession)]
        .filter(Boolean)
        .join(' — ');
    const pushValues = (
      values: (typeof result.results)[number]['activityValues'],
      indent: string,
    ) => {
      for (const av of values) {
        const label = av.name === undefined ? 'Value' : escapeMarkdownInline(av.name);
        const unit = av.unit ? ` ${escapeMarkdownInline(av.unit)}` : '';
        const rowOutcome = av.outcome === undefined ? '' : ` (${escapeMarkdownInline(av.outcome)})`;
        lines.push(`${indent}${label}: ${av.value}${unit}${rowOutcome}`);
      }
    };

    for (const r of result.results) {
      const target = targetIds(r.targetGeneId, r.targetAccession);
      lines.push(
        `**AID ${r.aid}** — ${escapeMarkdownInline(r.assayName)} (${escapeMarkdownInline(r.outcome)})`,
      );
      if (r.assayType) lines.push(`  Assay type: ${escapeMarkdownInline(r.assayType)}`);
      if (r.pmids) lines.push(`  PMIDs: ${r.pmids.join(', ')}`);
      if (target) lines.push(`  Target: ${target}`);
      pushValues(r.activityValues, '  ');
      for (const other of r.otherTargets ?? []) {
        const ids = targetIds(other.geneId, other.accession) || 'not identified';
        lines.push(`  Other target: ${ids} (${escapeMarkdownInline(other.outcome)})`);
        pushValues(other.activityValues, '    ');
      }
      lines.push('');
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

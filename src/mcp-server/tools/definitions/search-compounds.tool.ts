/**
 * @fileoverview Search PubChem for chemical compounds by name, SMILES, InChI, InChIKey,
 * formula, substructure, superstructure, 2D similarity, or an accurate mass or molecular weight
 * range, or list a bioassay's compounds.
 * @module mcp-server/tools/definitions/search-compounds
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import {
  readCompoundStatus,
  type StatusRead,
  statusLabel,
  statusNotices,
} from '@/services/pubchem/compound-status.js';
import { fingerprintSimilarity, isFingerprint2D } from '@/services/pubchem/fingerprint.js';
import { getPubChemClient, type PubChemClient } from '@/services/pubchem/pubchem-client.js';
import {
  type CidListPage,
  LISTKEY_SIZE_CAP,
  MASS_TYPES,
  MAX_CID,
  MAX_INT32,
} from '@/services/pubchem/types.js';
import { unlessFailed } from '@/services/pubchem/unless-failed.js';
import { normalizeInchiKey } from './identifier-case.js';
import {
  type CappedInput,
  capPageSize,
  cappedInputsField,
  INPUT_CEILING,
  readPositiveInt32,
  renderCappedInputs,
  renderUnprocessed,
  splitBatch,
} from './input-caps.js';
import { plainSpelling } from './name-spelling.js';
import { dedupeProperties, propertyNameSchema } from './property-names.js';
import { clipEcho, copyBack, literalData, renderNotice } from './untrusted-text.js';

/** Identifiers looked up per call; identifiers past this are returned in unprocessed. */
const IDENTIFIERS_CAP = 25;

/** CIDs served per page; a larger maxResults is clamped to this. */
const MAX_RESULTS_CAP = 200;

/** Deepest offset a bounded search serves. Those endpoints take a record count rather than a
 * start position, so reaching a page means asking PubChem for every record before it. */
const OFFSET_CEILING = 10000;

/** Last match position a bounded search can show: a full page at {@link OFFSET_CEILING}. */
const DEEPEST_MATCH = OFFSET_CEILING + MAX_RESULTS_CAP;

const searchTypeEnum = z.enum([
  'identifier',
  'formula',
  'substructure',
  'superstructure',
  'similarity',
  'assay',
  'mass',
]);

const identifierTypeEnum = z.enum(['name', 'smiles', 'inchi', 'inchikey']);
const queryTypeEnum = z.enum(['smiles', 'cid']);

type BoundedSearchType = 'formula' | 'substructure' | 'superstructure' | 'similarity';

/** The searches PubChem bounds by record count, so only these carry {@link OFFSET_CEILING}. */
const isBoundedSearch = (
  searchType: z.infer<typeof searchTypeEnum>,
): searchType is BoundedSearchType =>
  searchType === 'formula' ||
  searchType === 'substructure' ||
  searchType === 'superstructure' ||
  searchType === 'similarity';

/** How each bounded search narrows to fewer matches once its pages reach the ceiling. */
const NARROWING: Record<
  BoundedSearchType,
  (input: { allowOtherElements: boolean; threshold: number }) => string
> = {
  formula: ({ allowOtherElements }) =>
    allowOtherElements
      ? 'set allowOtherElements to false, or search a more specific formula'
      : 'search a more specific formula',
  substructure: () => 'use a larger, more specific query structure',
  superstructure: () => 'use a smaller query structure',
  similarity: ({ threshold }) =>
    threshold < 100 ? `raise threshold above ${threshold}` : 'use a different query structure',
};

/** How a mass search reaches a window PubChem counts in full once its list stops at
 * {@link LISTKEY_SIZE_CAP}. */
const MASS_NARROWING = `narrow the mass window (raise massMin or lower massMax) to one with fewer than ${LISTKEY_SIZE_CAP} matches`;

/** Closes both empty-window notices: an empty window can mean the wrong mass type. */
const MASS_TYPE_CHECK =
  'check massType: exact_mass differs from monoisotopic_mass for compounds rich in Cl or Br and for molecules of about 90 or more carbons, and molecular_weight is the isotope-averaged weight.';

/** How identifier-mode notices and errors name each identifierType, and what to check when
 * PubChem rejects one as unreadable. SMILES and InChI are the forms seen to draw that
 * rejection: a structure PubChem cannot standardize, or for InChI a string whose case changed. */
const IDENTIFIER_FORMS: Record<
  z.infer<typeof identifierTypeEnum>,
  { label: string; guidance: string }
> = {
  smiles: {
    label: 'SMILES',
    guidance:
      'Check the SMILES syntax (balanced ring closures and parentheses, valid element symbols) and remove any "*" wildcard atoms.',
  },
  inchi: {
    label: 'InChI strings',
    guidance:
      'Pass the complete InChI string starting with "InChI=" ("InChI=1S/" standard, "InChI=1/" non-standard), with its case kept as written.',
  },
  name: {
    label: 'compound names',
    guidance: 'Check that identifierType="name" matches the identifier form.',
  },
  inchikey: {
    label: 'InChIKeys',
    guidance: 'Check that identifierType="inchikey" matches the identifier form.',
  },
};

/** Caller identifiers as a notice or error message lists them, each cut. */
const echoList = (identifiers: readonly string[]): string => identifiers.map(clipEcho).join(', ');

/** What one identifier's lookup found. The last two are set only for a name {@link plainSpelling}
 * rewrites: `lookedUpAs` is the plain spelling that matched, and `plainMiss` the plain spelling
 * that found nothing, in which case `cids` are those of the name as written. */
interface IdentifierMatch {
  cids: number[];
  lookedUpAs?: string;
  plainMiss?: string;
}

/**
 * Looks a name up in its plain spelling, then once more as written when that finds nothing (#129):
 * PubChem indexes a few names only with the Latin letter it reads a Greek one as (`DL α-terpineol`).
 * The second lookup runs on an empty answer only, so a failed or rejected first one ends the
 * identifier's lookup as it stands. PubChem refuses a name with a line break at either end, so
 * padding is dropped from both.
 */
async function searchByPlainName(
  client: PubChemClient,
  identifier: string,
  signal: AbortSignal,
): Promise<IdentifierMatch> {
  const name = identifier.trim();
  const plain = plainSpelling(name);
  const cids = await client.searchByName(plain, signal);
  if (plain === name) return { cids };
  if (cids.length > 0) return { cids, lookedUpAs: plain };
  return { cids: await client.searchByName(name, signal), plainMiss: plain };
}

/** The notice of a search that matched no compound. */
const noMatchNotice = (searchType: z.infer<typeof searchTypeEnum>): string =>
  `No compounds matched the ${searchType} search. Try a different identifier, broaden the formula, lower the similarity threshold, or verify the SMILES/CID.`;

/**
 * The notice of a structure search on a query CID that found nothing (#105). PubChem keeps the
 * record of a CID it marks non-live, and a search on one can find nothing, so the notice says
 * when the query CID is non-live and names the CID PubChem prefers in its place. Without one, a
 * similarity search is the route left: a non-live CID's recorded structure can be a form no live
 * compound shares, so a substructure search on its own SMILES (CID 10's) finds nothing either,
 * while a similarity search on the CID still finds analogs. A live query CID, and one PubChem
 * has no record of, keep the plain no-match notice.
 */
function emptyCidQueryNotice(
  searchType: Exclude<BoundedSearchType, 'formula'>,
  cid: number,
  read: StatusRead,
): string {
  const status = read.statuses.get(cid);
  if (!status) {
    return read.statusUnread.includes(cid)
      ? `${noMatchNotice(searchType)} PubChem did not return whether query CID ${cid} is live; retry the call to read it.`
      : noMatchNotice(searchType);
  }
  if (status.live) return noMatchNotice(searchType);
  const nonLive = `Query CID ${cid} is non-live (no live substance links to it any more), and the ${searchType} search found no compounds for it.`;
  if (status.preferredCid !== undefined) {
    return `${nonLive} PubChem's preferred record for it is CID ${status.preferredCid}: search with query "${status.preferredCid}".`;
  }
  const preferred = read.preferredUnread.includes(cid)
    ? 'PubChem did not return the CID it prefers in its place; retry the call to read it.'
    : 'PubChem names no other CID in its place.';
  return searchType === 'similarity'
    ? `${nonLive} ${preferred}`
    : `${nonLive} ${preferred} A similarity search on it may still find the live compounds closest to it.`;
}

/**
 * The query CID's status as {@link emptyCidQueryNotice} may state it. The sids lookup answers a
 * CID PubChem has no record of as it answers a non-live one (404 "No SIDs found"), and a search
 * reaches the empty path without the query CID confirmed: PubChem rejects a search on such a CID
 * outright, but one it defers to a ListKey comes back empty. So a non-live read is checked
 * against the CID's record: a row without a formula, which every compound has, is no record, and
 * the status is dropped; a check PubChem fails leaves the status unread.
 */
async function confirmQueryCidRecord(
  client: PubChemClient,
  cid: number,
  read: StatusRead,
  signal: AbortSignal,
): Promise<StatusRead> {
  if (read.statuses.get(cid)?.live !== false) return read;
  const rows = await unlessFailed(
    client.getProperties([cid], ['MolecularFormula'], signal, { sideLookup: true }),
  );
  if (rows?.some((row) => row.CID === cid && row.MolecularFormula !== undefined)) {
    return read;
  }
  const statuses = new Map(read.statuses);
  statuses.delete(cid);
  return { statuses, preferredUnread: [], statusUnread: rows === undefined ? [cid] : [] };
}

/** A similarity search's query, as the structure branch validated it. */
type SimilarityQuery = { query: string; queryType: z.infer<typeof queryTypeEnum> };

/** Why a similarity page carries no scores, as its notice states it. */
const UNSCORED = {
  lookupFailed:
    'PubChem did not return the fingerprints to score this page against the query, so its hits carry no similarity score. Retry the call to score them.',
  queryNotInPubChem:
    'The query SMILES is not a compound in PubChem, which publishes no fingerprint for a structure it has no record of, so these hits carry no similarity score.',
  noQueryFingerprint:
    'PubChem returned no fingerprint for the query, so these hits carry no similarity score.',
} as const;

/** What a page's property request returned: each hit's requested properties, when requested, and
 * on a similarity page each scored hit's similarity, or why none is scored. */
interface PageDetail {
  properties?: Map<number, Record<string, unknown>>;
  similarity?: Map<number, number>;
  unscored?: (typeof UNSCORED)[keyof typeof UNSCORED];
}

/**
 * Hydrates a page with `properties` and scores a similarity page against its query (#97), from
 * one property request. On a similarity page that request also carries each hit's
 * `Fingerprint2D`, and a CID query's own, its CID added when the page lacks it; a SMILES query's
 * fingerprint comes from its own side lookup, sent beside it. With `properties` the request is
 * the call's, as hydration always was; scoring alone makes it a best-effort side lookup, so a page
 * PubChem has already answered survives a failed one, unscored and saying so. Scores are
 * PubChem's own Tanimoto, rounded to three decimals; a hit with no fingerprint carries none.
 */
async function readPage(
  client: PubChemClient,
  cids: number[],
  properties: readonly string[],
  similarityQuery: SimilarityQuery | undefined,
  signal: AbortSignal,
): Promise<PageDetail> {
  if (cids.length === 0 || (properties.length === 0 && !similarityQuery)) return {};
  const queryCid = similarityQuery?.queryType === 'cid' ? Number(similarityQuery.query) : undefined;
  const batch = queryCid === undefined || cids.includes(queryCid) ? cids : [...cids, queryCid];
  const names = similarityQuery ? [...properties, 'Fingerprint2D'] : [...properties];
  const [rowsOutcome, smilesOutcome] = await Promise.allSettled([
    properties.length > 0
      ? client.getProperties(batch, names, signal)
      : unlessFailed(client.getProperties(batch, names, signal, { sideLookup: true })),
    similarityQuery?.queryType === 'smiles'
      ? unlessFailed(client.getSmilesFingerprint(similarityQuery.query, signal))
      : undefined,
  ]);
  if (rowsOutcome.status === 'rejected') throw rowsOutcome.reason;
  if (smilesOutcome.status === 'rejected') throw smilesOutcome.reason;
  const rows = rowsOutcome.value;
  const smilesQuery = smilesOutcome.value;

  const detail: PageDetail = {};
  if (properties.length > 0 && rows) {
    detail.properties = new Map(
      rows.map(({ CID, Fingerprint2D: _fingerprint, ...props }) => [CID, props]),
    );
  }
  if (!similarityQuery) return detail;
  if (!rows || (similarityQuery.queryType === 'smiles' && !smilesQuery)) {
    detail.unscored = UNSCORED.lookupFailed;
    return detail;
  }
  const fingerprints = new Map(
    rows.flatMap((row) =>
      typeof row.Fingerprint2D === 'string' ? [[row.CID, row.Fingerprint2D] as const] : [],
    ),
  );
  const queryFingerprint =
    queryCid === undefined ? smilesQuery?.fingerprint : fingerprints.get(queryCid);
  // A query fingerprint out of PubChem's layout scores no hit, so it reads as none.
  if (queryFingerprint === undefined || !isFingerprint2D(queryFingerprint)) {
    detail.unscored =
      smilesQuery?.cid === 0 ? UNSCORED.queryNotInPubChem : UNSCORED.noQueryFingerprint;
    return detail;
  }
  detail.similarity = new Map(
    cids.flatMap((cid) => {
      const fingerprint = fingerprints.get(cid);
      const score =
        fingerprint === undefined
          ? undefined
          : fingerprintSimilarity(queryFingerprint, fingerprint);
      return score === undefined ? [] : [[cid, Math.round(score * 1000) / 1000] as const];
    }),
  );
  return detail;
}

/** One matching compound, as every mode returns it; the handler builds rows of this type. */
const resultEntrySchema = z
  .object({
    cid: z.number().describe('PubChem Compound ID.'),
    identifier: z.string().optional().describe('Echoed input identifier (identifier mode only).'),
    lookedUpAs: z
      .string()
      .optional()
      .describe(
        'Name lookups only: the name PubChem matched in place of identifier: each Greek letter spelled out (β as beta) and each superscript digit made plain (⁹ as 9). Present only when identifier holds one and matched in that spelling; a name can match an unrelated compound, so check that the CID is the one meant.',
      ),
    live: z
      .boolean()
      .optional()
      .describe(
        'Identifier mode only: false when PubChem marks the CID non-live — no live substance links to it any more, though its record remains, and a name, SMILES, InChI, or InChIKey lookup can still return it — and true otherwise. A non-live CID is often superseded: preferredCid names the CID PubChem prefers in its place. Absent when PubChem did not return the status (the notice names those CIDs).',
      ),
    preferredCid: z
      .number()
      .optional()
      .describe(
        'Identifier mode, non-live CIDs only: the CID PubChem prefers in place of this one, its current record for the compound. Absent when PubChem names no other CID, or did not return it (the notice says so).',
      ),
    similarity: z
      .number()
      .optional()
      .describe(
        "Similarity search only: this hit's Tanimoto similarity to the query, from 0 to 1, rounded to three decimals, computed from PubChem's 881-bit substructure fingerprint (Fingerprint2D), the one its threshold applies to. 1 means a fingerprint identical to the query's, not an identical compound: isotopologues and some positional isomers of the query score 1. Absent when PubChem returned no fingerprint for this hit, and on every hit when it returned none for the query or the fingerprint lookup failed (the notice says which).",
      ),
    properties: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        'Compound properties keyed by name (echoes input.properties; only present when requested). A property requested under its current PubChem name is keyed by the older one: SMILES as IsomericSMILES, ConnectivitySMILES as CanonicalSMILES.',
      ),
  })
  .describe('Matching compound entry.');

export const searchCompounds = tool('pubchem_search_compounds', {
  title: 'Search Compounds',
  description:
    'Search PubChem for chemical compounds by identifier (name, SMILES, InChI, or InChIKey, up to 25 per call), molecular formula in Hill notation, substructure or superstructure containment, 2D Tanimoto similarity, the compounds a bioassay (AID) found active or tested, or an accurate mass or molecular weight range. Returns a page of CIDs, each similarity hit with its Tanimoto score — reach matches past maxResults with offset. Optionally hydrate results with properties to avoid a follow-up pubchem_get_compound_details call.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  input: z.object({
    searchType: searchTypeEnum.describe(
      'Search strategy; each mode needs its own fields. "identifier": name/SMILES/InChI/InChIKey lookup — requires identifierType and identifiers. "formula": molecular formula — requires formula. "substructure": find compounds containing the query as a substructure. "superstructure": find compounds that are themselves substructures of the query. "similarity": 2D Tanimoto similarity to the query, each hit with its score — hits come in PubChem\'s order, not ranked by score, so raise threshold to narrow to closer analogs. substructure, superstructure, and similarity require query and queryType. "assay": compounds tested in a PubChem bioassay — requires aid; activeOnly (default true) keeps only the compounds the assay marked active. "mass": compounds whose monoisotopic mass, exact mass, or molecular weight lies in an inclusive range — requires massType, massMin, and massMax; matches come in PubChem\'s order, not ranked by closeness to a target mass.',
    ),
    identifierType: identifierTypeEnum
      .optional()
      .describe(
        'Required for identifier search. Type of chemical identifier: "name", "smiles", "inchi" (a full InChI string, case-sensitive), or "inchikey".',
      ),
    identifiers: z
      .array(z.string())
      .min(1)
      .max(INPUT_CEILING)
      .refine((arr) => arr.every((s) => s.trim().length > 0), {
        message: 'identifiers must all be non-empty strings',
      })
      .optional()
      .describe(
        `Required for identifier search. Array of identifiers to resolve. The per-call cap is ${IDENTIFIERS_CAP}: the first ${IDENTIFIERS_CAP} are looked up, and any past that (up to ${INPUT_CEILING} in all) are returned in unprocessed, in input order, and reported in cappedInputs. Examples: ["aspirin", "ibuprofen"] for name (a Greek letter is spelled out before lookup, β as beta, and a superscript digit made plain, ⁹ as 9, as PubChem's names have them), ["CC(=O)OC1=CC=CC=C1C(=O)O"] for SMILES, ["InChI=1S/C9H8O4/c1-6(10)13-8-5-3-2-4-7(8)9(11)12/h2-5H,1H3,(H,11,12)"] for inchi (sent exactly as written, case kept), ["BSYNRYMUTXBXSQ-UHFFFAOYSA-N"] for inchikey (27-char block format; uppercased before lookup, any case accepted).`,
      ),
    formula: z
      .string()
      .optional()
      .describe(
        'Required for formula search. Molecular formula in Hill notation (e.g. "C6H12O6", "CaH2O2").',
      ),
    allowOtherElements: z
      .boolean()
      .default(false)
      .describe(
        'Formula search only. When true, includes compounds with additional elements beyond the formula.',
      ),
    query: z
      .string()
      .optional()
      .describe(
        `Required for substructure/superstructure/similarity searches. A SMILES string (e.g. "CC(=O)O") or PubChem CID as a string from 1 to ${MAX_CID} (e.g. "2244").`,
      ),
    queryType: queryTypeEnum
      .optional()
      .describe(
        'Required for structure/similarity searches. Format of the query: "smiles" or "cid".',
      ),
    threshold: z
      .number()
      .min(70)
      .max(100)
      .default(90)
      .describe(
        "Similarity search only. Minimum Tanimoto similarity (70-100). 90+ for close analogs, 70-80 for scaffold hops. Hits come in PubChem's order, not ranked by score, so raising threshold is how to narrow a page to closer analogs. 100 means a fingerprint identical to the query's, not an identical compound: isotopologues and some positional isomers match at 100. Default: 90.",
      ),
    aid: z
      .number()
      .int()
      .min(1)
      .max(MAX_INT32)
      .optional()
      .describe(
        `Required for assay search. PubChem Assay ID (AID) whose compounds to list, from 1 to ${MAX_INT32}, e.g. 1000. Find AIDs for a biological target with pubchem_search_assays. For one listed compound's outcome and activity values in this assay, call pubchem_get_bioactivity with its cid and aid: [this AID].`,
      ),
    activeOnly: z
      .boolean()
      .default(true)
      .describe(
        'Assay search only. When true (default), lists only the compounds the assay marked active; false lists every compound it tested.',
      ),
    massType: z
      .enum(MASS_TYPES)
      .optional()
      .describe(
        'Required for mass search. The mass that massMin and massMax bound: "monoisotopic_mass" (from each element\'s most abundant isotope; the usual high-resolution MS target), "exact_mass" (the most likely isotopic composition, which gives the most intense peak; differs from monoisotopic_mass for compounds rich in Cl or Br and for molecules of about 90 or more carbons), or "molecular_weight" (isotope-averaged, in g/mol).',
      ),
    massMin: z
      .number()
      .min(0)
      .optional()
      .describe(
        'Required for mass search. Lower bound of the mass window, inclusive, in daltons (g/mol for molecular_weight): 0 or more, and no greater than massMax. E.g. 180.063.',
      ),
    massMax: z
      .number()
      .min(0)
      .optional()
      .describe(
        `Required for mass search. Upper bound of the mass window, inclusive, in daltons (g/mol for molecular_weight). E.g. 180.064. Search a measured mass with a window around it at the measurement's tolerance: PubChem compares the window with the value it stores for each compound, so a massMax equal to massMin matches only compounds whose stored value equals it to every stored decimal. PubChem counts at most ${LISTKEY_SIZE_CAP} matches in a window and can time out on one hundreds of Da wide; narrow the window if either happens.`,
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        `Zero-based index of the first CID to return. Pass the nextOffset from a previous call to read the following page. Identifier lookups resolve every match up front, so paging them is free, and assay and mass searches fetch only the requested page, so all three page to the end of their matches; a mass search reaches the first ${LISTKEY_SIZE_CAP}, the most PubChem counts. Formula, substructure, superstructure, and similarity searches have to ask PubChem for offset + maxResults records to reach a page, so deep pages cost progressively more upstream: those four accept an offset up to ${OFFSET_CEILING}. Default: 0.`,
      ),
    maxResults: z
      .number()
      .int()
      .min(1)
      .max(INPUT_CEILING)
      .default(20)
      .describe(
        `Maximum CIDs to return per page. The per-call cap is ${MAX_RESULTS_CAP}: a larger value (up to ${INPUT_CEILING}) returns a page of ${MAX_RESULTS_CAP} and is reported in cappedInputs. Use offset to reach matches past this page. Default: 20.`,
      ),
    properties: z
      .array(propertyNameSchema)
      .optional()
      .describe(
        'Optional: fetch these properties for each result, avoiding a follow-up details call. E.g. ["MolecularFormula", "MolecularWeight", "CanonicalSMILES"]. PatentCount, PatentFamilyCount, and LiteratureCount give the number of patent documents, unique patent families, and articles PubChem links to each compound (its own counts, which can differ from the PatentID and PubMedID lists of pubchem_get_compound_xrefs).',
      ),
  }),
  output: z.object({
    results: z.array(resultEntrySchema).describe('Matching compounds.'),
    unresolvedIdentifiers: z
      .array(z.string())
      .optional()
      .describe(
        'Identifier-mode only: input identifiers that resolved to no CID, each as sent but an InChIKey trimmed and uppercased — PubChem had no match (for a name with Greek letters or superscript digits, neither in plain spelling nor as written), or could not interpret the input as identifierType (the notice says which). Omitted when every identifier resolved and for non-identifier searches.',
      ),
    unprocessed: z
      .array(z.string())
      .optional()
      .describe(
        `Identifier-mode only: identifiers past the per-call cap of ${IDENTIFIERS_CAP}, in input order, not looked up. Pass them in a follow-up call. Omitted when every identifier was looked up.`,
      ),
  }),
  // Agent-facing context — search strategy echo, total, the page boundary, and a notice
  // covering unresolved identifiers, an empty page, and further pages. Reaches
  // structuredContent and content[] automatically; not in the domain return.
  //
  // Bounded-total convention: a reported total states only what the server actually
  // observed. `totalFound` carries a true count and appears only when the whole match set
  // was seen. When the upstream request was itself bounded and came back saturated, the
  // exact total is unknowable, so `totalFoundAtLeast` carries a floor in its place rather
  // than a number that reads as a count. Exactly one of the two is populated per call; any
  // other capped output pairs its count field with an `…AtLeast` twin the same way.
  enrichment: {
    searchType: z
      .string()
      .describe(
        'Search strategy used: identifier, formula, substructure, superstructure, similarity, assay, or mass.',
      ),
    activeOnly: z
      .boolean()
      .optional()
      .describe(
        'Assay search only: true when the list holds only the compounds the assay marked active, false when it holds every compound tested.',
      ),
    totalFound: z
      .number()
      .optional()
      .describe(
        `Exact number of matching CIDs across all pages. Omitted when a formula, substructure, superstructure, or similarity search saturated the records it requested — PubChem returns no match count for those — and when a mass search reached the ${LISTKEY_SIZE_CAP} matches PubChem counts at most; totalFoundAtLeast reports a floor instead.`,
      ),
    totalFoundAtLeast: z
      .number()
      .optional()
      .describe(
        'Lower bound on matching CIDs, reported in place of totalFound when the exact count is unavailable. At least this many match, and the true total may be higher. A formula or structure search shows more by paging further with offset; a mass search pages only this many, and a narrower window reaches the rest.',
      ),
    offset: z.number().describe('Zero-based index of the first CID returned.'),
    nextOffset: z
      .number()
      .optional()
      .describe(
        `Offset to pass on the next call to continue past this page. Omitted when no further matches remain; when a formula, substructure, superstructure, or similarity page would continue past the ${OFFSET_CEILING} offset ceiling (truncated stays true, and the notice says how to narrow the search and names the page at offset ${OFFSET_CEILING} when it still reaches further matches); and when a mass search page reaches the last of the ${LISTKEY_SIZE_CAP} matches PubChem counts (truncated stays true, and the notice says how to narrow the window).`,
      ),
    truncated: z.boolean().optional().describe('True when matching CIDs remain past this page.'),
    shown: z.number().optional().describe('CIDs returned on this page.'),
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
        'Recovery guidance when no compounds matched (for an assay search, when the assay recorded none of the requested kind; for a mass search, naming the mass type and window; for a substructure, superstructure, or similarity search on a query CID, saying when PubChem marks that CID non-live and naming the CID it prefers in its place), when the offset runs past the matches observed, when identifiers had no match or could not be interpreted, when a name with Greek letters or superscript digits matched only as written rather than in plain spelling, when identifiers collided on one CID, when PubChem did not return the live status or preferred CID of an identifier-mode row, when further pages remain, when a bounded search reached the offset ceiling, when a mass search reached the most matches PubChem counts, or when a similarity page carries no scores, saying why. Absent when this page is complete, every identifier resolved to its own CID with its status read and no name matched only as written, and a similarity page carries its scores.',
      ),
  },
  enrichmentTrailer: {
    cappedInputs: { render: renderCappedInputs },
    notice: { render: renderNotice },
  },
  errors: [
    {
      reason: 'missing_identifier_args',
      code: JsonRpcErrorCode.ValidationError,
      when: 'searchType is "identifier" but identifierType or identifiers were omitted',
      recovery:
        'Set identifierType (name/smiles/inchi/inchikey) and pass a non-empty identifiers array, for example ["aspirin"] with identifierType "name".',
    },
    {
      reason: 'missing_formula',
      code: JsonRpcErrorCode.ValidationError,
      when: 'searchType is "formula" but the formula field was omitted or blank',
      recovery: 'Pass formula in Hill notation, for example "C6H12O6" or "CaH2O2".',
    },
    {
      reason: 'missing_structure_args',
      code: JsonRpcErrorCode.ValidationError,
      when: 'substructure/superstructure/similarity search with query or queryType omitted, or a blank query',
      recovery:
        'Provide both query (SMILES string or CID as string) and queryType ("smiles" or "cid").',
    },
    {
      reason: 'invalid_cid_query',
      code: JsonRpcErrorCode.ValidationError,
      when: `structure/similarity search with queryType "cid" but query is not an integer CID from 1 to ${MAX_CID}`,
      recovery: `Pass an integer CID string from 1 to ${MAX_CID} (e.g. "2244"), or set queryType "smiles" with a SMILES query.`,
    },
    {
      reason: 'offset_ceiling_exceeded',
      code: JsonRpcErrorCode.ValidationError,
      when: `formula, substructure, superstructure, or similarity search with offset above ${OFFSET_CEILING}`,
      recovery: `Pass an offset of ${OFFSET_CEILING} or less, or narrow the search to fewer matches: a more specific formula, a larger substructure query, a smaller superstructure query, or a higher similarity threshold.`,
    },
    {
      reason: 'missing_aid',
      code: JsonRpcErrorCode.ValidationError,
      when: 'searchType is "assay" but aid was omitted',
      recovery:
        'Pass aid, the PubChem Assay ID to list compounds for; find AIDs for a biological target with pubchem_search_assays.',
    },
    {
      reason: 'aid_not_found',
      code: JsonRpcErrorCode.NotFound,
      when: 'assay search where PubChem has no live assay with the given AID',
      recovery:
        'Check the AID with pubchem_get_summary (entityType "assay"), or find AIDs for a biological target with pubchem_search_assays.',
    },
    {
      reason: 'missing_mass_args',
      code: JsonRpcErrorCode.ValidationError,
      when: 'searchType is "mass" but massType, massMin, or massMax was omitted',
      recovery:
        'Set massType ("monoisotopic_mass", "exact_mass", or "molecular_weight") and both massMin and massMax, for example massType "monoisotopic_mass" with massMin 180.063 and massMax 180.064.',
    },
    {
      reason: 'inverted_mass_window',
      code: JsonRpcErrorCode.ValidationError,
      when: 'mass search with massMin greater than massMax',
      recovery:
        'Pass massMin no greater than massMax, swapping the two if they were given in reverse. For a measured mass, set them a tolerance apart around it: an equal pair matches only a stored value equal to it to every decimal.',
    },
    {
      reason: 'mass_search_timeout',
      code: JsonRpcErrorCode.Timeout,
      // Raised by PubChemClient.getMassRangeCidPage, which sees the search request time out.
      thrownBy: 'service',
      when: 'mass search PubChem did not finish in time — HTTP 504 PUGREST.Timeout, or no answer within the call time limit — as happens for a window hundreds of Da wide',
      recovery:
        'Narrow the mass window (raise massMin or lower massMax) so PubChem can finish the search, then retry.',
    },
    {
      reason: 'identifier_rejected',
      code: JsonRpcErrorCode.ValidationError,
      when: 'identifier search where PubChem rejected every identifier in the batch as unreadable (HTTP 400) — for SMILES or InChI, a string it could not standardize into a structure. A batch with any other outcome lists rejected inputs in unresolvedIdentifiers instead',
      recovery:
        'Check each identifier against identifierType: for SMILES, balanced ring closures and parentheses, valid element symbols, and no "*" wildcard atoms; for InChI, the complete string starting with "InChI=", case kept as written; otherwise set identifierType to the form the identifiers are in.',
    },
    {
      reason: 'search_query_rejected',
      code: JsonRpcErrorCode.ValidationError,
      // Raised by PubChemClient.searchByFormula / searchByStructure, which know the query form
      // the runtime hint names.
      thrownBy: 'service',
      when: 'PubChem failed a formula, substructure, superstructure, or similarity search with HTTP 500 "Search status indicates failure" — its answer for a malformed SMILES or formula, a SMILES with a "*" wildcard atom, or a CID with no record — or refused any of these searches with HTTP 400, as it does a formula carrying a line break, another C0 control character other than tab and NUL, or DEL',
      recovery:
        'Fix the SMILES syntax or remove "*" atoms, write the formula in Hill notation (e.g. "C6H12O6") with no line breaks or other control characters, or confirm the CID exists with pubchem_get_compound_details.',
    },
  ],

  async handler(input, ctx) {
    const { searchType } = input;
    if (isBoundedSearch(searchType) && input.offset > OFFSET_CEILING) {
      throw ctx.fail(
        'offset_ceiling_exceeded',
        `offset ${input.offset} is past the ${OFFSET_CEILING} offset ceiling for a ${searchType} search.`,
        {
          recovery: {
            hint: `Pass an offset of ${OFFSET_CEILING} or less, or ${NARROWING[searchType](input)}.`,
          },
        },
      );
    }
    const client = getPubChemClient();
    const capped: CappedInput[] = [];
    // Identifier batches are split at their cap first, so cappedInputs lists inputs in the
    // order the schema declares them.
    let unprocessed: string[] = [];
    let identifiers: string[] | undefined;
    // Identifier mode reads a non-blank query as its one identifier when identifiers is absent
    // (#90) — never split, since names carry commas.
    const queryIdentifier =
      searchType === 'identifier' && !input.identifiers && input.query?.trim()
        ? input.query
        : undefined;
    const requested =
      input.identifiers ?? (queryIdentifier === undefined ? undefined : [queryIdentifier]);
    if (searchType === 'identifier' && requested) {
      // PubChem refuses an InChIKey with a line break at either end.
      const normalized =
        input.identifierType === 'inchikey'
          ? requested.map((key) => normalizeInchiKey(key.trim()))
          : requested;
      ({ served: identifiers, unprocessed } = splitBatch(
        'identifiers',
        normalized,
        IDENTIFIERS_CAP,
        capped,
      ));
    }
    const pageSize = capPageSize('maxResults', input.maxResults, MAX_RESULTS_CAP, capped);
    let allCids: number[] = [];
    // Formula and structure searches are bounded server-side. One record past the requested
    // page is enough to prove more matches exist without moving the rest of PubChem's match
    // set, which for a common substructure runs to 16.3 MB of CIDs. The window has to cover
    // the offset too — these endpoints take a record count, not a start position, and their
    // ordering is a stable prefix, so reaching page N means asking for everything up to it.
    const recordCap = input.offset + pageSize + 1;
    let boundedSearch = false;
    // Assay and mass searches fetch only the requested page of the list PubChem stores for them,
    // with its count beside it. The page is a window on that list, so the next one starts past
    // every entry it held, a CID listed twice included. `narrowing` is how the mode reaches a
    // list PubChem counts in full once the list stops at its count cap, when it has one.
    let list: { page: CidListPage; narrowing: string | undefined } | undefined;
    // The query a similarity page is scored against (#97).
    let similarityQuery: SimilarityQuery | undefined;
    // Identifier mode: the identifier fields of each CID's row, its first requester's.
    const echoByCid = new Map<number, { identifier: string; lookedUpAs?: string }>();
    // Identifier-mode resolution tracking (#29): every input that resolved to no CID, whether
    // PubChem had no match or rejected the input as unreadable (#55).
    const unresolvedIdentifiers: string[] = [];
    // Agent-facing notices, identifier-mode signals first; the page-boundary notice joins below.
    const noticeParts: string[] = [];

    switch (input.searchType) {
      case 'identifier': {
        const { identifierType } = input;
        if (!identifierType || !identifiers) {
          throw queryIdentifier === undefined
            ? ctx.fail('missing_identifier_args')
            : ctx.fail('missing_identifier_args', undefined, {
                recovery: {
                  hint: `Set identifierType (name/smiles/inchi/inchikey) to the form of "${clipEcho(queryIdentifier)}", the identifier read from query.`,
                },
              });
        }
        if (queryIdentifier !== undefined) {
          noticeParts.push(
            `Read query "${clipEcho(queryIdentifier)}" as identifiers[0]; identifier mode takes its lookups in identifiers.`,
          );
        }
        const lookup = async (id: string): Promise<IdentifierMatch> => {
          switch (identifierType) {
            case 'name':
              return searchByPlainName(client, id, ctx.signal);
            case 'smiles':
              return { cids: await client.searchBySmiles(id, ctx.signal) };
            case 'inchi':
              return { cids: await client.searchByInchi(id, ctx.signal) };
            case 'inchikey':
              return { cids: await client.searchByInchiKey(id, ctx.signal) };
          }
        };
        // Settle every lookup so one unreadable input costs only itself. A rejected
        // identifier is that input's own outcome; any other failure (5xx, rate limit,
        // timeout, cancellation) is the call's, and fails it — absorbing an outage as
        // "unresolved" would return a wrong answer as a success.
        const outcomes = await Promise.allSettled(identifiers.map(lookup));

        // Walk inputs in request order: a CID's echo goes to its first requester, unresolved
        // inputs are collected by cause, and a CID with several distinct requesters is a
        // collision (the output row can echo only one). The not-found and as-written lists hold
        // each name as its notice states it, the spelling that found nothing beside it.
        const notFound: string[] = [];
        const matchedAsWritten: string[] = [];
        const rejectedIdentifiers: string[] = [];
        let rejectionFault: unknown;
        // Each CID's distinct requesters with their input positions. A notice cuts long
        // identifiers, so two that differ only past the cut are told apart by position.
        const cidToIdentifiers = new Map<
          number,
          { position: number; id: string; lookedUpAs?: string }[]
        >();
        for (const [i, id] of identifiers.entries()) {
          const outcome = outcomes[i];
          if (outcome?.status === 'rejected') {
            const { reason } = outcome;
            if (!(reason instanceof McpError && reason.data?.reason === 'identifier_rejected')) {
              throw reason;
            }
            rejectedIdentifiers.push(id);
            unresolvedIdentifiers.push(id);
            rejectionFault ??= reason.data?.fault;
            continue;
          }
          const { cids, lookedUpAs, plainMiss }: IdentifierMatch = outcome?.value ?? {
            cids: [],
          };
          if (cids.length === 0) {
            notFound.push(
              plainMiss === undefined
                ? clipEcho(id)
                : `${clipEcho(id)} (looked up as "${clipEcho(plainMiss)}", then as written)`,
            );
            unresolvedIdentifiers.push(id);
            continue;
          }
          if (plainMiss !== undefined) {
            matchedAsWritten.push(`${clipEcho(id)} (nothing found for "${clipEcho(plainMiss)}")`);
          }
          allCids.push(...cids);
          const spelling = lookedUpAs === undefined ? {} : { lookedUpAs };
          for (const cid of cids) {
            const owners = cidToIdentifiers.get(cid);
            if (owners) {
              if (!owners.some((owner) => owner.id === id)) {
                owners.push({ position: i, id, ...spelling });
              }
            } else {
              cidToIdentifiers.set(cid, [{ position: i, id, ...spelling }]);
              echoByCid.set(cid, { identifier: id, ...spelling });
            }
          }
        }

        const { label, guidance } = IDENTIFIER_FORMS[identifierType];
        if (rejectedIdentifiers.length === identifiers.length) {
          const notLookedUp =
            unprocessed.length > 0
              ? ` The ${unprocessed.length} identifier(s) past the per-call cap of ${IDENTIFIERS_CAP} were not looked up.`
              : '';
          throw ctx.fail(
            'identifier_rejected',
            `PubChem could not interpret any of the ${identifiers.length} identifier(s) as ${label}: ${echoList(rejectedIdentifiers)}.${notLookedUp}`,
            rejectionFault === undefined ? undefined : { fault: rejectionFault },
          );
        }

        if (notFound.length > 0) {
          noticeParts.push(
            `${notFound.length} of ${identifiers.length} identifier(s) did not resolve to a CID: ${notFound.join(', ')}. Verify spelling and that identifierType="${identifierType}" matches the identifier form (name/smiles/inchi/inchikey).`,
          );
        }
        if (rejectedIdentifiers.length > 0) {
          noticeParts.push(
            `PubChem could not interpret ${rejectedIdentifiers.length} of ${identifiers.length} identifier(s) as ${label}: ${echoList(rejectedIdentifiers)}. ${guidance}`,
          );
        }
        if (matchedAsWritten.length > 0) {
          noticeParts.push(
            `${matchedAsWritten.length} of ${identifiers.length} identifier(s) matched only as written: ${matchedAsWritten.join(', ')}. PubChem can read a Greek letter as a Latin one (α as a), so check that each is the compound you mean, for example with pubchem_get_compound_details.`,
          );
        }
        for (const [cid, owners] of cidToIdentifiers) {
          // The first owner is the one the result row echoes, so a spelling PubChem was searched
          // for in place of another owner's name shows only here.
          const [echoed, ...others] = owners;
          if (echoed !== undefined && others.length > 0) {
            const named = owners
              .map(({ position, id, lookedUpAs }) => {
                const spelled =
                  lookedUpAs === undefined ? '' : ` (looked up as "${clipEcho(lookedUpAs)}")`;
                return `identifiers[${position}] "${clipEcho(id)}"${spelled}`;
              })
              .join(', ');
            noticeParts.push(
              `${named} all resolved to CID ${cid}; the result row echoes only identifiers[${echoed.position}] for it.`,
            );
          }
        }
        break;
      }
      case 'formula': {
        // Blank means missing: PubChem answers a whitespace-only formula with unrelated
        // compounds. PubChem reads past spaces around a formula but refuses a line break (400) or
        // a tab (500) there, so padding is dropped here.
        const formula = input.formula?.trim();
        if (!formula) {
          throw ctx.fail('missing_formula');
        }
        boundedSearch = true;
        allCids = await client.searchByFormula(
          formula,
          input.allowOtherElements,
          recordCap,
          ctx.signal,
        );
        break;
      }
      case 'substructure':
      case 'superstructure':
      case 'similarity': {
        // A whitespace-only SMILES query otherwise surfaces as an upstream HTTP 500.
        if (!input.query?.trim() || !input.queryType) {
          throw ctx.fail('missing_structure_args');
        }
        // A "cid" query must be an integer string within PubChem's signed 32-bit CID range —
        // catch it here instead of forwarding it into a raw PubChem 400 (#26) or, past
        // MAX_CID, a CID PUG REST wraps to a negative ID and reports as not found (#59). Padding
        // and leading zeros are dropped, so the search, the scoring, and the status lookup below
        // all take the CID's own digits. A SMILES query goes out as sent.
        const queryCid =
          input.queryType === 'cid' ? readPositiveInt32(input.query.trim()) : undefined;
        if (input.queryType === 'cid' && queryCid === undefined) {
          throw ctx.fail(
            'invalid_cid_query',
            `queryType is "cid" but query "${clipEcho(input.query)}" is not a CID from 1 to ${MAX_CID}.`,
          );
        }
        const query = queryCid === undefined ? input.query : String(queryCid);
        boundedSearch = true;
        allCids = await client.searchByStructure(
          input.searchType,
          query,
          input.queryType,
          input.threshold,
          recordCap,
          ctx.signal,
        );
        if (input.searchType === 'similarity') {
          similarityQuery = { query, queryType: input.queryType };
        }
        // A search on a CID PubChem marks non-live can find nothing (#105): only then, read the
        // query CID's status so the notice can say so.
        if (queryCid !== undefined && allCids.length === 0) {
          const read = await confirmQueryCidRecord(
            client,
            queryCid,
            await readCompoundStatus(client, [queryCid], ctx.signal),
            ctx.signal,
          );
          noticeParts.push(emptyCidQueryNotice(input.searchType, queryCid, read));
        }
        break;
      }
      case 'assay': {
        if (input.aid === undefined) {
          throw ctx.fail('missing_aid');
        }
        const page = await client.getAssayCidPage(
          input.aid,
          input.activeOnly,
          input.offset,
          pageSize,
          ctx.signal,
        );
        if (!page) {
          // PUG REST answers a revoked AID as it answers one never issued; PUG View still lists a
          // revoked record's status and title. One side lookup, on this path only.
          const record = await unlessFailed(client.getAssayStatus(input.aid, ctx.signal));
          if (record) {
            const { status, name } = record;
            throw ctx.fail(
              'aid_not_found',
              name === undefined
                ? `PubChem has no live assay with AID ${input.aid} (record status "${status}"). PubChem keeps no name for the record.`
                : `PubChem has no live assay with AID ${input.aid} (record status "${status}", record name "${name}").`,
              {
                status,
                ...(name !== undefined && { name }),
                recovery: {
                  hint:
                    name === undefined
                      ? 'The record names no target to search for; find assays for a biological target with pubchem_search_assays, then list their compounds here.'
                      : "If the record name points to a biological target, search pubchem_search_assays for that target by gene symbol or protein name, then list a live assay's compounds here.",
                },
              },
            );
          }
          throw ctx.fail(
            'aid_not_found',
            record === null
              ? `PubChem has no live assay with AID ${input.aid}.`
              : `PubChem has no live assay with AID ${input.aid}. Its record status could not be read, so the AID may be revoked rather than never issued.`,
          );
        }
        allCids = page.cids;
        list = {
          page,
          narrowing: input.activeOnly
            ? undefined
            : 'pass activeOnly: true for the shorter list of compounds the assay marked active',
        };
        ctx.enrich({ activeOnly: input.activeOnly });
        if (page.total === 0) {
          noticeParts.push(
            input.activeOnly
              ? `AID ${input.aid} has no compounds marked active. Pass activeOnly: false to list every compound it tested.`
              : `AID ${input.aid} has no tested compounds recorded in PubChem.`,
          );
        }
        break;
      }
      case 'mass': {
        const { massType, massMin, massMax } = input;
        if (massType === undefined || massMin === undefined || massMax === undefined) {
          const missing = Object.entries({ massType, massMin, massMax })
            .filter(([, value]) => value === undefined)
            .map(([field]) => field);
          throw ctx.fail(
            'missing_mass_args',
            `A mass search needs massType, massMin, and massMax; ${missing.join(', ')} missing.`,
          );
        }
        // PubChem answers an inverted window with the same 404 as an empty one, so it is caught
        // here; a negative bound, answered the same way, never passes the schema.
        if (massMin > massMax) {
          throw ctx.fail(
            'inverted_mass_window',
            `massMin ${massMin} is greater than massMax ${massMax}.`,
          );
        }
        const page = await client.getMassRangeCidPage(
          massType,
          massMin,
          massMax,
          input.offset,
          pageSize,
          ctx.signal,
        );
        allCids = page.cids;
        list = { page, narrowing: MASS_NARROWING };
        if (page.total === 0) {
          noticeParts.push(
            massMin === massMax
              ? `No compounds have ${massType} of exactly ${massMin}. PubChem matches a zero-width window only against the ${massType} it stores for each compound, to every stored decimal, so a measured mass needs a window around it at the measurement's tolerance (lower massMin and raise massMax). Or ${MASS_TYPE_CHECK}`
              : `No compounds have ${massType} from ${massMin} to ${massMax}. Widen the window (lower massMin or raise massMax), or ${MASS_TYPE_CHECK}`,
          );
        }
        break;
      }
    }

    // Deduplicate, then take the requested page — a list-paged search already fetched only it.
    const uniqueCids = [...new Set(allCids)];
    const observedTotal = list?.page.total ?? uniqueCids.length;
    const pagedCids =
      list === undefined ? uniqueCids.slice(input.offset, input.offset + pageSize) : uniqueCids;

    // A stored list's count is exact unless PubChem stopped counting at its cap. A bounded
    // search that came back short of its cap returned everything PubChem had, so the count is
    // exact; a saturated one only proves a floor.
    const totalIsExact =
      list === undefined ? !boundedSearch || allCids.length < recordCap : !list.page.capped;
    // The stride comes from the page that was returned, never from maxResults — that input
    // accepts a fractional value, which would emit a nextOffset this tool's own integer
    // offset validator then rejects.
    const nextOffset = input.offset + (list?.page.cids.length ?? pagedCids.length);
    // A saturated bounded search proved a record beyond the window it asked for, and a capped
    // list holds matches PubChem stopped counting, so more remain even though observedTotal
    // cannot say how many.
    const hasMore = !totalIsExact || nextOffset < observedTotal;
    // A bounded search cannot serve an offset past the ceiling, so a page that would continue
    // there hands over no nextOffset — one the next call would only reject — and says how to
    // narrow the search instead, naming the page at the ceiling when it still reaches further.
    const ceilingNarrowing =
      isBoundedSearch(searchType) && hasMore && nextOffset > OFFSET_CEILING
        ? NARROWING[searchType](input)
        : undefined;
    // A capped list pages only its first observedTotal entries, so a page that reaches its end
    // hands over no nextOffset either — the next call would find nothing.
    const cappedList = list?.page.capped ? list : undefined;
    const listEnded = cappedList !== undefined && nextOffset >= observedTotal;
    const orNarrow = cappedList?.narrowing ? `, or ${cappedList.narrowing}` : '';

    // Read before the notices below, which say why a similarity page carries no scores and whose
    // status went unread. An identifier lookup can return a CID PubChem marks non-live, so an
    // identifier page's status is read beside it (#105); both settle before either failure ends
    // the call, so neither is left running.
    const [pageOutcome, statusOutcome] = await Promise.allSettled([
      readPage(
        client,
        pagedCids,
        input.properties ? dedupeProperties(input.properties) : [],
        similarityQuery,
        ctx.signal,
      ),
      searchType === 'identifier' ? readCompoundStatus(client, pagedCids, ctx.signal) : undefined,
    ]);
    if (pageOutcome.status === 'rejected') throw pageOutcome.reason;
    if (statusOutcome.status === 'rejected') throw statusOutcome.reason;
    const page = pageOutcome.value;
    const statusRead = statusOutcome.value;
    if (page.unscored) noticeParts.push(page.unscored);
    if (statusRead) noticeParts.push(...statusNotices(statusRead));

    ctx.log.info('Search completed', {
      searchType: input.searchType,
      observedTotal,
      totalIsExact,
      offset: input.offset,
      returned: pagedCids.length,
    });

    // Agent-facing context: search strategy echo, total, page boundary, and notices.
    ctx.enrich(
      totalIsExact
        ? { searchType: input.searchType, totalFound: observedTotal, offset: input.offset }
        : { searchType: input.searchType, totalFoundAtLeast: observedTotal, offset: input.offset },
    );
    if (hasMore && ceilingNarrowing === undefined && !listEnded) ctx.enrich({ nextOffset });
    if (capped.length > 0) ctx.enrich({ cappedInputs: capped });

    if (pagedCids.length === 0) {
      // An empty page is either "nothing matched" or "the offset ran past the matches" —
      // say which, and name the bound the caller can page back inside.
      if (observedTotal === 0) {
        if (noticeParts.length === 0) noticeParts.push(noMatchNotice(input.searchType));
      } else if (totalIsExact) {
        noticeParts.push(
          `offset ${input.offset} is past the ${observedTotal} match(es) found. Pass an offset below ${observedTotal}.`,
        );
      } else {
        // Only a capped list: a saturated bounded search observed offset + maxResults + 1
        // records, so its page is never empty.
        noticeParts.push(
          `offset ${input.offset} is past the ${observedTotal} matches PubChem pages for this search, the most it counts. Pass an offset below ${observedTotal}${orNarrow}.`,
        );
      }
      ctx.enrich.notice(noticeParts.join(' '));
    } else if (hasMore) {
      // Truncated: fold any identifier notice into the truncation guidance (notice is
      // last-wins, so compose rather than emit two). Without an exact total there is no
      // "of N" to quote — say more exist, and still hand over the next offset.
      const shownRange = totalIsExact
        ? `Showing matches ${input.offset + 1}-${nextOffset} of ${observedTotal}.`
        : cappedList
          ? `Showing matches ${input.offset + 1}-${nextOffset} of at least ${observedTotal}; PubChem stops counting this search at ${observedTotal} matches and pages only those.`
          : `Showing matches ${input.offset + 1}-${nextOffset}; more exist, but PubChem reports no match count for a ${input.searchType} search.`;
      // A capped list that reached its end has no further page. Past the ceiling, a full page at
      // the ceiling offset still shows matches this page stopped short of, up to DEEPEST_MATCH;
      // only a page that already reached it has none.
      const nextStep = listEnded
        ? `No further page can be requested${cappedList?.narrowing ? `; ${cappedList.narrowing}` : ''}.`
        : ceilingNarrowing === undefined
          ? `Pass offset=${nextOffset} for the next page${orNarrow}.`
          : nextOffset < DEEPEST_MATCH
            ? `A ${input.searchType} search pages only to offset ${OFFSET_CEILING}, so pass offset=${OFFSET_CEILING} with maxResults=${MAX_RESULTS_CAP} to reach matches through ${DEEPEST_MATCH}; past ${DEEPEST_MATCH}, narrow it to fewer matches: ${ceilingNarrowing}.`
            : `A ${input.searchType} search pages only to offset ${OFFSET_CEILING}, so no further page can be requested; narrow it to fewer matches: ${ceilingNarrowing}.`;
      const truncationGuidance = `${shownRange} ${nextStep}`;
      ctx.enrich.truncated({
        shown: pagedCids.length,
        cap: pageSize,
        guidance:
          noticeParts.length > 0
            ? `${noticeParts.join(' ')} ${truncationGuidance}`
            : truncationGuidance,
      });
    } else if (noticeParts.length > 0) {
      ctx.enrich.notice(noticeParts.join(' '));
    }

    const results = pagedCids.map((cid) => {
      const result: z.infer<typeof resultEntrySchema> = {
        cid,
        ...statusRead?.statuses.get(cid),
        ...echoByCid.get(cid),
      };
      const similarity = page.similarity?.get(cid);
      if (similarity !== undefined) result.similarity = similarity;
      const props = page.properties?.get(cid);
      if (props) result.properties = props;
      return result;
    });

    return {
      results,
      ...(unresolvedIdentifiers.length > 0 && { unresolvedIdentifiers }),
      ...(unprocessed.length > 0 && { unprocessed }),
    };
  },

  format(result) {
    const lines: string[] = [];

    // Identifier echoes and string property values are code literals (#88); one holding a line
    // break is a fenced block on lines of its own, so each label opens an unindented line — an
    // indented line after a block would read as code. A row's similarity score and live status
    // precede the echo, so a fenced echo still ends its line.
    const marks = (r: (typeof result.results)[number]) => {
      const score = r.similarity === undefined ? '' : ` (similarity ${r.similarity})`;
      const state = r.live === undefined ? '' : ` (${statusLabel(r.live, r.preferredCid)})`;
      return `${score}${state}`;
    };
    const echo = (identifier: string, lookedUpAs: string | undefined) =>
      lookedUpAs === undefined
        ? literalData(identifier)
        : `${literalData(identifier)}, looked up as ${literalData(lookedUpAs)}`;
    if (result.results.length === 0) {
      lines.push('No results.');
    } else if (result.results.some((r) => r.properties)) {
      for (const r of result.results) {
        lines.push(
          r.identifier === undefined
            ? `**CID ${r.cid}**${marks(r)}`
            : `**CID ${r.cid}**${marks(r)} — ${echo(r.identifier, r.lookedUpAs)}`,
        );
        if (r.properties) {
          lines.push('**Properties:**');
          for (const [key, value] of Object.entries(r.properties)) {
            lines.push(`${escapeMarkdownInline(key)}: ${copyBack(value)}`);
          }
        }
        lines.push('');
      }
    } else {
      const items = result.results.map((r) =>
        r.identifier === undefined
          ? `${r.cid}${marks(r)}`
          : `${r.cid}${marks(r)} (${echo(r.identifier, r.lookedUpAs)})`,
      );
      lines.push(`CIDs: ${items.join(', ')}`);
    }

    if (result.unresolvedIdentifiers && result.unresolvedIdentifiers.length > 0) {
      lines.push(
        `Unresolved identifiers (${result.unresolvedIdentifiers.length}): ${result.unresolvedIdentifiers.map(literalData).join(', ')}`,
      );
    }
    if (result.unprocessed && result.unprocessed.length > 0) {
      lines.push(renderUnprocessed(result.unprocessed.map(literalData)));
    }

    return [{ type: 'text', text: lines.join('\n') }];
  },
});

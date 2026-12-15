/**
 * @fileoverview Get detailed compound information: physicochemical properties,
 * textual descriptions, synonyms, drug-likeness assessment, and pharmacological classification.
 * @module mcp-server/tools/definitions/get-compound-details
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { escapeMarkdownInline } from '@cyanheads/mcp-ts-core/utils';
import {
  readCompoundStatus,
  statusLabel,
  statusNotices,
} from '@/services/pubchem/compound-status.js';
import {
  PARENT_CANDIDATE_PROPERTIES,
  PARENT_LOOKUP_CAP,
  parentNotices,
  readParents,
} from '@/services/pubchem/parent-compound.js';
import { getPubChemClient } from '@/services/pubchem/pubchem-client.js';
import type {
  CompoundClassification,
  DrugLikenessAssessment,
  DrugLikenessRule,
} from '@/services/pubchem/types.js';
import { DEFAULT_PROPERTIES, MAX_CID } from '@/services/pubchem/types.js';
import {
  type CappedInput,
  capPageSize,
  cappedInputsField,
  INPUT_CEILING,
  readIdList,
  renderCappedInputs,
  renderUnprocessed,
  splitBatch,
} from './input-caps.js';
import { dedupeProperties, propertyNameSchema } from './property-names.js';
import { copyBack, literalData, quoteData } from './untrusted-text.js';

const drugLikenessRuleSchema = z.object({
  limit: z.number().describe('Rule threshold.'),
  pass: z.boolean().nullable().describe('Whether the rule passes (null if value unavailable).'),
  value: z.number().nullable().describe('Measured value (null if unavailable).'),
});

const drugLikenessSchema = z.object({
  lipinski: z
    .object({
      hba: drugLikenessRuleSchema.describe('HBond acceptor count rule (≤10).'),
      hbd: drugLikenessRuleSchema.describe('HBond donor count rule (≤5).'),
      mw: drugLikenessRuleSchema.describe('Molecular weight rule (≤500 g/mol).'),
      violations: z.number().describe('Number of Lipinski violations (0-4).'),
      xLogP: drugLikenessRuleSchema.describe('XLogP rule (≤5; calculated logP).'),
    })
    .describe('Lipinski Rule of Five evaluation.'),
  pass: z
    .boolean()
    .nullable()
    .describe('Overall drug-likeness pass. Null when insufficient properties were available.'),
  veber: z
    .object({
      rotatableBonds: drugLikenessRuleSchema.describe('Rotatable bond count rule (≤10).'),
      tpsa: drugLikenessRuleSchema.describe('Topological polar surface area rule (≤140 Å²).'),
      violations: z.number().describe('Number of Veber violations (0-2).'),
    })
    .describe('Veber rules evaluation.'),
});

const classificationSchema = z.object({
  atcCodes: z
    .array(
      z
        .object({
          code: z.string().describe('ATC level-5 (substance) code, e.g. "N02BA01".'),
          description: z
            .string()
            .describe(
              'WHO ATC name for the code, e.g. "Acetylsalicylic acid". Empty when PubChem lists the code without a WHO ATC hierarchy entry.',
            ),
          levels: z
            .array(
              z
                .object({
                  code: z.string().describe('ATC code at this level, e.g. "N02".'),
                  description: z
                    .string()
                    .describe('WHO ATC name at this level, e.g. "Analgesics".'),
                })
                .describe('One ancestor level of the code.'),
            )
            .describe(
              'Levels 1-4 of the code, top-down: anatomical main group, therapeutic subgroup, pharmacological subgroup, chemical subgroup. Empty when PubChem lists the code without a WHO ATC hierarchy entry.',
            ),
        })
        .describe('One human ATC code with its WHO hierarchy.'),
    )
    .describe(
      'Human ATC codes in the order PubChem lists them. ATCvet codes and codes named only by a WHO Essential Medicines list are excluded.',
    ),
  fdaClasses: z.array(z.string()).describe('FDA Established Pharmacologic Classes.'),
  fdaMechanisms: z.array(z.string()).describe('FDA Mechanisms of Action.'),
  meshClasses: z
    .array(
      z
        .object({
          name: z
            .string()
            .describe(
              'MeSH heading of the class, e.g. "Cyclooxygenase 2 Inhibitors" — usable as a MeSH or PubMed search term.',
            ),
          description: z
            .string()
            .describe(
              'MeSH scope note defining the class. Empty when PubChem names the class without one.',
            ),
        })
        .describe('One MeSH pharmacological action class.'),
    )
    .describe('MeSH pharmacological action classes in the order PubChem lists them.'),
});

// ── Drug-likeness computation ──────────────────────────────────────────

/** Properties needed for drug-likeness — all included in DEFAULT_PROPERTIES */
const DRUG_LIKENESS_PROPS = [
  'MolecularWeight',
  'XLogP',
  'HBondDonorCount',
  'HBondAcceptorCount',
  'TPSA',
  'RotatableBondCount',
] as const;

function evaluateRule(value: unknown, limit: number): DrugLikenessRule {
  let num: number | null = null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    num = value;
  } else if (typeof value === 'string') {
    // PubChem returns some numeric properties (MolecularWeight, ExactMass, ...) as strings.
    const parsed = Number(value);
    if (Number.isFinite(parsed)) num = parsed;
  }
  if (num === null) return { limit, pass: null, value: null };
  return { limit, pass: num <= limit, value: num };
}

function computeDrugLikeness(properties: Record<string, unknown>): DrugLikenessAssessment {
  const mw = evaluateRule(properties.MolecularWeight, 500);
  const xLogP = evaluateRule(properties.XLogP, 5);
  const hbd = evaluateRule(properties.HBondDonorCount, 5);
  const hba = evaluateRule(properties.HBondAcceptorCount, 10);
  const tpsa = evaluateRule(properties.TPSA, 140);
  const rotatableBonds = evaluateRule(properties.RotatableBondCount, 10);

  const lipinskiRules = [mw, xLogP, hbd, hba];
  const veberRules = [tpsa, rotatableBonds];
  const lipinskiViolations = lipinskiRules.filter((r) => r.pass === false).length;
  const veberViolations = veberRules.filter((r) => r.pass === false).length;

  // Any null rule means the underlying property was unavailable — refuse to invent a pass/fail.
  const hasGap = [...lipinskiRules, ...veberRules].some((r) => r.pass === null);
  const pass = hasGap ? null : lipinskiViolations <= 1 && veberViolations === 0;

  return {
    lipinski: { hba, hbd, mw, violations: lipinskiViolations, xLogP },
    pass,
    veber: { rotatableBonds, tpsa, violations: veberViolations },
  };
}

/**
 * PUG View is a per-CID endpoint, so descriptions and classification fan out one request per
 * compound. The batch serves up to CIDS_CAP CIDs; this bounds that fan-out. CIDs past it come back
 * without descriptions or classification — disclosed via enrichment (#40).
 */
const PUG_VIEW_CID_CAP = 10;

/** CIDs fetched per call; CIDs past this are returned in unprocessed. */
const CIDS_CAP = 100;

/** Per-compound page sizes; a larger maxSynonyms / maxDescriptions is clamped to these. */
const MAX_SYNONYMS_CAP = 100;
const MAX_DESCRIPTIONS_CAP = 20;

// ── Tool definition ────────────────────────────────────────────────────

export const getCompoundDetails = tool('pubchem_get_compound_details', {
  title: 'Get Compound Details',
  description:
    'Get detailed compound information by CID. Returns physicochemical properties (molecular weight, SMILES, InChIKey, XLogP, TPSA, etc.), optionally with a textual description (pharmacology, mechanism, therapeutic use), known synonyms, drug-likeness assessment (Lipinski/Veber rules), and/or pharmacological classification (FDA classes, MeSH classes, ATC codes). For a salt, mixture, or ion, parentCid names the CID PubChem treats as its parent compound. Fetches up to 100 CIDs per call; CIDs past that are returned in unprocessed for a follow-up call.',
  annotations: {
    readOnlyHint: true,
    idempotentHint: true,
    openWorldHint: true,
  },
  input: z.object({
    cids: z
      .preprocess(
        readIdList,
        z.array(z.number().int().min(1).max(MAX_CID)).min(1).max(INPUT_CEILING),
      )
      .describe(
        `PubChem Compound IDs to fetch. The per-call cap is ${CIDS_CAP}: the first ${CIDS_CAP} are fetched, and any past that (up to ${INPUT_CEILING} in all) are returned in unprocessed, in input order, and reported in cappedInputs. Resolve from names/SMILES with pubchem_search_compounds.`,
      ),
    properties: z
      .array(propertyNameSchema)
      .optional()
      .describe(
        "Properties to retrieve. Defaults to a core set: Title (PubChem's display name: the common name when the record has one, otherwise often the IUPAC name or a depositor ID; absent on some records), MolecularFormula, MolecularWeight, IUPACName, CanonicalSMILES, IsomericSMILES, InChIKey, XLogP, TPSA, HBondDonorCount, HBondAcceptorCount, RotatableBondCount, HeavyAtomCount, Charge, Complexity. Opt-in beyond it: PatentCount, PatentFamilyCount, and LiteratureCount, the number of patent documents, unique patent families, and articles PubChem links to the compound (its own counts, which can differ from the PatentID and PubMedID lists of pubchem_get_compound_xrefs).",
      ),
    includeDescription: z
      .boolean()
      .default(false)
      .describe(
        `Include textual descriptions (pharmacology, mechanism, therapeutic use) attributed by source. Well-studied compounds have many overlapping summaries — paged via descriptionOffset/maxDescriptions. Fetched only for the first ${PUG_VIEW_CID_CAP} CIDs in the batch; remaining CIDs return without descriptions and are listed in the response's skippedCids.`,
      ),
    descriptionOffset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        "Zero-based index of the first description to return within each compound's description list. The same offset is applied to every compound in the batch. Pass the nextDescriptionOffset from a previous call to read the following page. Default: 0.",
      ),
    maxDescriptions: z
      .number()
      .int()
      .min(1)
      .max(INPUT_CEILING)
      .default(3)
      .describe(
        `Max number of distinct description entries per compound per page. The per-call cap is ${MAX_DESCRIPTIONS_CAP}: a larger value (up to ${INPUT_CEILING}) returns ${MAX_DESCRIPTIONS_CAP} per compound and is reported in cappedInputs. PubChem returns near-duplicate summaries from many depositors; duplicates are collapsed before this cap applies. Default: 3.`,
      ),
    includeSynonyms: z
      .boolean()
      .default(false)
      .describe(
        'Fetch known names and synonyms (trade names, systematic names, registry numbers) for every found CID in the batch, paged via synonymOffset/maxSynonyms.',
      ),
    synonymOffset: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        "Zero-based index of the first synonym to return within each compound's synonym list. The same offset is applied to every compound in the batch. Pass the nextSynonymOffset from a previous call to read the following page. Default: 0.",
      ),
    maxSynonyms: z
      .number()
      .int()
      .min(1)
      .max(INPUT_CEILING)
      .default(20)
      .describe(
        `Max synonyms returned per compound per page. The per-call cap is ${MAX_SYNONYMS_CAP}: a larger value (up to ${INPUT_CEILING}) returns ${MAX_SYNONYMS_CAP} per compound and is reported in cappedInputs. PubChem lists hundreds for common drugs; use synonymOffset to reach the ones past this page. Default: 20.`,
      ),
    includeDrugLikeness: z
      .boolean()
      .default(false)
      .describe(
        'Compute drug-likeness assessment: Lipinski Rule of Five (MW, XLogP, HBD, HBA) and Veber rules (TPSA, rotatable bonds). Computed from the returned properties, so it adds no latency.',
      ),
    includeClassification: z
      .boolean()
      .default(false)
      .describe(
        `Include pharmacological classification: FDA Established Pharmacologic Classes, mechanisms of action, MeSH classes, and ATC codes. Fetched only for the first ${PUG_VIEW_CID_CAP} CIDs in the batch; remaining CIDs return without classification and are listed in the response's skippedCids.`,
      ),
  }),
  // The single-CID tools take `cid`; a call carrying that key names one compound here too.
  inputAliases: { cid: 'cids' },
  output: z.object({
    compounds: z
      .array(
        z
          .object({
            cid: z.number().describe('PubChem Compound ID.'),
            found: z
              .boolean()
              .describe(
                'False when the CID does not exist in PubChem (properties, description, etc. are empty).',
              ),
            live: z
              .boolean()
              .optional()
              .describe(
                'Found compounds only: false when PubChem marks the CID non-live — no live substance links to it any more, though its record and properties remain — and true otherwise. A non-live CID is often superseded: preferredCid names the CID PubChem prefers in its place. Absent when the CID was not found, or when PubChem did not return the status (the notice names those CIDs).',
              ),
            preferredCid: z
              .number()
              .optional()
              .describe(
                'Non-live compounds only: the CID PubChem prefers in place of this one, its current record for the compound. Absent when PubChem names no other CID, or did not return it (the notice says so).',
              ),
            parentCid: z
              .number()
              .optional()
              .describe(
                `Salts, mixtures, and ions: the CID PubChem treats as this compound's parent, its main component without the counterions (metformin for metformin hydrochloride) or an ion's neutral form (aspirin for acetylsalicylate). It is a different record, with its own properties, bioactivity, and 3D conformers; every other field here describes cid. Looked up for the first ${PARENT_LOOKUP_CAP} compounds in the batch that have several covalent units or a net charge. Absent when PubChem gives no parent, and when the lookup failed or fell past that limit (the notice names those CIDs). A compound of one covalent unit and no net charge is not looked up, although PubChem gives some zwitterions a parent.`,
              ),
            properties: z
              .record(z.string(), z.unknown())
              .describe(
                'Physicochemical properties keyed by name: the requested properties, or the default core set when properties is omitted or empty; drug-likeness inputs are appended automatically when includeDrugLikeness is true. A property PubChem has no value for on this compound is left out, so a found compound can return an empty record. A property requested under its current PubChem name is keyed by the older one: SMILES as IsomericSMILES, ConnectivitySMILES as CanonicalSMILES.',
              ),
            descriptions: z
              .array(
                z
                  .object({
                    source: z
                      .string()
                      .optional()
                      .describe('Depositor source (e.g. "DrugBank", "Wikipedia", "ChEBI").'),
                    text: z.string().describe('Description text.'),
                  })
                  .describe('Description entry with optional source attribution.'),
              )
              .optional()
              .describe(
                'Textual descriptions on this page, deduplicated then windowed by descriptionOffset/maxDescriptions. Each entry carries optional source attribution. Empty when descriptionOffset runs past descriptionsTotal.',
              ),
            descriptionsTotal: z
              .number()
              .optional()
              .describe(
                'Total distinct descriptions available for this compound, across all pages: the length of the whole list, not of this page.',
              ),
            synonyms: z
              .array(z.string())
              .optional()
              .describe(
                'Known names and synonyms on this page, windowed by synonymOffset/maxSynonyms. Empty when synonymOffset runs past synonymsTotal.',
              ),
            synonymsTotal: z
              .number()
              .optional()
              .describe(
                'Total synonyms available for this compound, across all pages: the length of the whole list, not of this page.',
              ),
            drugLikeness: drugLikenessSchema
              .optional()
              .describe(
                'Drug-likeness assessment. lipinski.violations ≤ 1 and veber.violations = 0 → pass.',
              ),
            classification: classificationSchema
              .optional()
              .describe('Pharmacological classification (FDA, MeSH, ATC).'),
          })
          .describe('Per-CID compound detail record.'),
      )
      .describe(
        'Compound detail records, one per CID fetched, in input order. CIDs past the per-call cap are in unprocessed instead.',
      ),
    unprocessed: z
      .array(z.number())
      .optional()
      .describe(
        `CIDs past the per-call cap of ${CIDS_CAP}, in input order, not fetched. Pass them in a follow-up call. Omitted when every CID was fetched.`,
      ),
  }),
  // Agent-facing context for the two things a per-compound record cannot say on its own:
  // which CIDs the PUG View fan-out reached (#40), and where the synonym/description windows
  // sit within each compound's full list (#38). Both are batch-wide — one offset and one cap
  // apply to every compound — so they belong here rather than repeated per record. Reaches
  // structuredContent and content[]; keys disjoint from output (compounds lives there).
  //
  // A full page is exactly maxSynonyms/maxDescriptions long, so one nextOffset serves every
  // compound that still has entries left, whatever its individual total.
  enrichment: {
    enrichedCids: z
      .array(z.number())
      .optional()
      .describe(
        'CIDs whose descriptions and classification were fetched. Present only when the batch exceeded the per-call fan-out limit and other CIDs were skipped.',
      ),
    skippedCids: z
      .array(z.number())
      .optional()
      .describe(
        'CIDs found in PubChem whose descriptions and classification were NOT fetched because the batch exceeded the per-call fan-out limit. Their absence from a record means "not requested", not "PubChem has none" — re-request these CIDs in a follow-up call. Present only when CIDs were skipped.',
      ),
    synonymOffset: z
      .number()
      .optional()
      .describe(
        "Zero-based index of the first synonym returned within each compound's list. Present when includeSynonyms is true.",
      ),
    nextSynonymOffset: z
      .number()
      .optional()
      .describe(
        'synonymOffset to pass on the next call to continue past this page. Omitted when no compound in the batch has further synonyms.',
      ),
    descriptionOffset: z
      .number()
      .optional()
      .describe(
        "Zero-based index of the first description returned within each compound's list. Present when includeDescription is true.",
      ),
    nextDescriptionOffset: z
      .number()
      .optional()
      .describe(
        'descriptionOffset to pass on the next call to continue past this page. Omitted when no compound in the batch has further descriptions.',
      ),
    truncated: z
      .boolean()
      .describe(
        'True when this response is not the whole picture: a compound has further synonyms or descriptions past this page, CIDs were skipped by the per-call fan-out limit, the parent compound was not looked up for every salt, mixture, and ion, or CIDs past the per-call cap were left unfetched. Per-compound totals are in compounds[].synonymsTotal / compounds[].descriptionsTotal; the skipped CIDs are in skippedCids, those whose parent was not looked up in the notice, the unfetched ones in unprocessed.',
      ),
    notice: z
      .string()
      .optional()
      .describe(
        'Recovery guidance covering the skipped CIDs, an offset that runs past every compound, pages that remain, a live status, preferred CID, or parent CID PubChem did not return, and the CIDs whose parent was not looked up. Absent when nothing was skipped, truncated, or left unread.',
      ),
    cappedInputs: cappedInputsField,
  },
  // Both fields are optional, so `render` sees `number[] | undefined` at the type level; the
  // framework only calls it for a populated field.
  enrichmentTrailer: {
    enrichedCids: {
      render: (cids) =>
        `**Descriptions/classification fetched for:** CID ${(cids ?? []).join(', ')}`,
    },
    skippedCids: {
      render: (cids) =>
        `**Descriptions/classification skipped for:** CID ${(cids ?? []).join(', ')}`,
    },
    cappedInputs: { render: renderCappedInputs },
  },

  async handler(input, ctx) {
    const client = getPubChemClient();
    // An empty list reads as unset: it names no property to return.
    const requestedProps = input.properties?.length ? input.properties : DEFAULT_PROPERTIES;
    // Each property named once, drug-likeness inputs included: `SMILES` and `IsomericSMILES`
    // both read as `IsomericSMILES`.
    const props = dedupeProperties(
      input.includeDrugLikeness ? [...requestedProps, ...DRUG_LIKENESS_PROPS] : requestedProps,
    );

    // Clamp in schema order so cappedInputs lists inputs as declared. A page size is clamped
    // (and reported) only when its list is fetched — otherwise it has no effect.
    const capped: CappedInput[] = [];
    const { served: cids, unprocessed } = splitBatch('cids', input.cids, CIDS_CAP, capped);
    const maxDescriptions = input.includeDescription
      ? capPageSize('maxDescriptions', input.maxDescriptions, MAX_DESCRIPTIONS_CAP, capped)
      : input.maxDescriptions;
    const maxSynonyms = input.includeSynonyms
      ? capPageSize('maxSynonyms', input.maxSynonyms, MAX_SYNONYMS_CAP, capped)
      : input.maxSynonyms;

    /**
     * PubChem answers a CID it has no record for with HTTP 200 and a row holding the CID, plus a
     * zero for some or all of PatentCount, PatentFamilyCount, and LiteratureCount when they were
     * requested — and answers a compound record that lacks every requested property with the
     * CID alone (non-live CID 130000000 has no Title). Every compound has a formula, so
     * MolecularFormula rides along with each request as the discriminator. A row without it is a
     * CID PubChem has no record for. The properties that pick the parent lookups ride along too.
     * Each is dropped from a record unless the caller asked for it.
     */
    const discriminator = 'MolecularFormula';
    const rideAlongs = [discriminator, ...PARENT_CANDIDATE_PROPERTIES].filter(
      (name) => !props.some((prop) => prop === name),
    );
    const propertyRows = await client.getProperties(cids, [...props, ...rideAlongs], ctx.signal);
    const propsMap = new Map(propertyRows.map((r) => [r.CID, r]));

    const isFound = (cid: number): boolean => propsMap.get(cid)?.[discriminator] !== undefined;

    // PUG View calls (per-CID, capped) — skip CIDs that aren't in PubChem
    const foundCids = cids.filter(isFound);

    /**
     * Whether each found CID is live, and the CID PubChem prefers in place of each non-live one
     * (#105), beside the parent compound of each salt, mixture, and ion: best-effort side lookups,
     * read before the requests below. Those share the client's rate limiter, and the side lookups'
     * short time limit would otherwise run while they wait in its queue behind the description and
     * classification fan-out.
     */
    const [status, parentRead] = await Promise.all([
      readCompoundStatus(client, foundCids, ctx.signal),
      readParents(
        client,
        foundCids.flatMap((cid) => propsMap.get(cid) ?? []),
        ctx.signal,
      ),
    ]);

    const viewCids = foundCids.slice(0, PUG_VIEW_CID_CAP);
    const skippedViewCids = foundCids.slice(PUG_VIEW_CID_CAP);
    const viewCapEngaged =
      (input.includeDescription || input.includeClassification) && skippedViewCids.length > 0;
    if (viewCapEngaged) {
      ctx.log.info('PUG View fetch capped', {
        cap: PUG_VIEW_CID_CAP,
        requested: foundCids.length,
        fetching: viewCids.length,
      });
    }

    // Optional: descriptions — deduped by client, capped here.
    let descMap: Map<number, Array<{ source?: string; text: string }>> | undefined;
    if (input.includeDescription) {
      const entries = await Promise.all(
        viewCids.map(async (cid) => [cid, await client.getDescription(cid, ctx.signal)] as const),
      );
      descMap = new Map(entries.filter((e) => e[1].length > 0));
    }

    // Optional: synonyms for every found CID, from one request (#119)
    const synMap = input.includeSynonyms
      ? await client.getSynonyms(foundCids, ctx.signal)
      : undefined;

    // Optional: classification
    let classMap: Map<number, CompoundClassification> | undefined;
    if (input.includeClassification) {
      const entries = await Promise.all(
        viewCids.map(
          async (cid) => [cid, await client.getClassification(cid, ctx.signal)] as const,
        ),
      );
      classMap = new Map(
        entries.filter((e): e is [number, CompoundClassification] => e[1] !== null),
      );
    }

    ctx.log.info('Details fetched', {
      cids: cids.length,
      unprocessed: unprocessed.length,
      withDescription: input.includeDescription,
      withSynonyms: input.includeSynonyms,
      withDrugLikeness: input.includeDrugLikeness,
      withClassification: input.includeClassification,
    });

    const compounds = cids.map((cid) => {
      const found = isFound(cid);
      // A row for a CID not found can carry zero counts, which describe no compound.
      const row = found ? propsMap.get(cid) : undefined;
      const { CID: _CID, ...properties }: Record<string, unknown> = row ?? { CID: cid };
      for (const name of rideAlongs) delete properties[name];
      const parentCid = parentRead.parents.get(cid);

      const compound: {
        cid: number;
        classification?: CompoundClassification;
        descriptions?: Array<{ source?: string; text: string }>;
        descriptionsTotal?: number;
        drugLikeness?: DrugLikenessAssessment;
        found: boolean;
        live?: boolean;
        parentCid?: number;
        preferredCid?: number;
        properties: Record<string, unknown>;
        synonyms?: string[];
        synonymsTotal?: number;
        // A found CID's status and parent, when PubChem returned them; a CID not found was never
        // sent.
      } = {
        cid,
        found,
        ...status.statuses.get(cid),
        ...(parentCid !== undefined && { parentCid }),
        properties,
      };

      // Skip enrichment for CIDs not in PubChem — properties is already empty.
      if (!found) return compound;

      const allDescs = descMap?.get(cid);
      if (allDescs && allDescs.length > 0) {
        compound.descriptions = allDescs.slice(
          input.descriptionOffset,
          input.descriptionOffset + maxDescriptions,
        );
        compound.descriptionsTotal = allDescs.length;
      }
      const syns = synMap?.get(cid);
      if (syns) {
        compound.synonyms = syns.slice(input.synonymOffset, input.synonymOffset + maxSynonyms);
        compound.synonymsTotal = syns.length;
      }
      if (input.includeDrugLikeness) compound.drugLikeness = computeDrugLikeness(properties);
      const cls = classMap?.get(cid);
      if (cls) compound.classification = cls;

      return compound;
    });

    // A status or parent PubChem did not return leads the notice: it concerns which record each
    // CID is.
    const notices: string[] = [...statusNotices(status), ...parentNotices(parentRead)];
    // One depth-0 signal for "you are not seeing everything" — the per-compound totals, the
    // skipped-CID list, and the notice say which part is missing.
    let truncated = parentRead.notLookedUp.length > 0;

    // #40 — the PUG View fan-out cap is otherwise invisible: a capped-out CID looks exactly
    // like a compound PubChem has no description for.
    if (viewCapEngaged) {
      truncated = true;
      ctx.enrich({ enrichedCids: viewCids, skippedCids: skippedViewCids });
      notices.push(
        `Descriptions and classification were fetched for the first ${viewCids.length} of ${foundCids.length} found CIDs (limit: ${PUG_VIEW_CID_CAP} per call). CID ${skippedViewCids.join(', ')} returned without them — re-request those CIDs in a follow-up call.`,
      );
    }

    if (input.includeSynonyms) {
      const page = listPage(
        [...(synMap?.values() ?? [])].map((s) => s.length),
        input.synonymOffset,
        maxSynonyms,
      );
      ctx.enrich({ synonymOffset: input.synonymOffset });
      if (page.hasMore) {
        truncated = true;
        ctx.enrich({ nextSynonymOffset: page.nextOffset });
      }
      if (page.allEmpty) {
        notices.push(
          `synonymOffset ${input.synonymOffset} is past every compound in this batch — the longest synonym list has ${page.largestTotal} entries. Pass a synonymOffset below ${page.largestTotal}.`,
        );
      } else if (page.hasMore) {
        notices.push(`More synonyms remain — pass synonymOffset=${page.nextOffset} to continue.`);
      }
    }

    if (input.includeDescription) {
      const page = listPage(
        [...(descMap?.values() ?? [])].map((d) => d.length),
        input.descriptionOffset,
        maxDescriptions,
      );
      ctx.enrich({ descriptionOffset: input.descriptionOffset });
      if (page.hasMore) {
        truncated = true;
        ctx.enrich({ nextDescriptionOffset: page.nextOffset });
      }
      if (page.allEmpty) {
        notices.push(
          `descriptionOffset ${input.descriptionOffset} is past every compound in this batch — the longest description list has ${page.largestTotal} entries. Pass a descriptionOffset below ${page.largestTotal}.`,
        );
      } else if (page.hasMore) {
        notices.push(
          `More descriptions remain — pass descriptionOffset=${page.nextOffset} to continue.`,
        );
      }
    }

    if (unprocessed.length > 0) truncated = true;
    ctx.enrich({ truncated });
    if (capped.length > 0) ctx.enrich({ cappedInputs: capped });

    // One notice field, so the sources are composed rather than overwriting one another.
    if (notices.length > 0) ctx.enrich.notice(notices.join(' '));

    return unprocessed.length > 0 ? { compounds, unprocessed } : { compounds };
  },

  format(result) {
    const blocks: string[] = [];

    for (const c of result.compounds) {
      if (!c.found) {
        blocks.push(`## CID ${c.cid} — not found in PubChem`, '');
        continue;
      }

      // The heading holds the CID and its status alone: a name can carry a line break, which
      // ends a heading. "found" alone means PubChem did not return the status (#105).
      blocks.push(
        `## CID ${c.cid} (found${c.live === undefined ? '' : `, ${statusLabel(c.live, c.preferredCid)}`})`,
      );

      const p = c.properties;
      const lines: string[] = [];
      // Names both records, so the parent's CID never reads as another name for this compound.
      if (c.parentCid !== undefined) {
        lines.push(
          `**Parent compound of CID ${c.cid}:** CID ${c.parentCid}, a different PubChem record; this entry describes CID ${c.cid}`,
        );
      }
      if (p.Title) lines.push(`**Title:** ${copyBack(p.Title)}`);
      if (p.IUPACName) lines.push(`**IUPAC Name:** ${copyBack(p.IUPACName)}`);
      lines.push(
        Object.keys(p).length > 0
          ? '**Properties:**'
          : '**Properties:** PubChem records none of the requested properties for this compound.',
      );

      // Key identifiers
      if (p.MolecularFormula) lines.push(`**Formula:** ${copyBack(p.MolecularFormula)}`);
      if (p.MolecularWeight != null) lines.push(`**MW:** ${plain(p.MolecularWeight)} g/mol`);
      // Labelled "Canonical": PubChem now calls the stereo form plain "SMILES".
      if (p.CanonicalSMILES) lines.push(`**Canonical SMILES:** ${copyBack(p.CanonicalSMILES)}`);
      if (p.IsomericSMILES) lines.push(`**Isomeric SMILES:** ${copyBack(p.IsomericSMILES)}`);
      if (p.InChIKey) lines.push(`**InChIKey:** ${copyBack(p.InChIKey)}`);

      // Drug-likeness properties
      const drugProps: string[] = [];
      if (p.XLogP != null) drugProps.push(`XLogP: ${plain(p.XLogP)}`);
      if (p.TPSA != null) drugProps.push(`TPSA: ${plain(p.TPSA)}`);
      if (p.Complexity != null) drugProps.push(`Complexity: ${plain(p.Complexity)}`);
      if (drugProps.length > 0) lines.push(`**Descriptors:** ${drugProps.join(' | ')}`);

      // Atom/bond counts
      const counts: string[] = [];
      if (p.HBondDonorCount != null) counts.push(`HBD: ${plain(p.HBondDonorCount)}`);
      if (p.HBondAcceptorCount != null) counts.push(`HBA: ${plain(p.HBondAcceptorCount)}`);
      if (p.RotatableBondCount != null) counts.push(`Rotatable: ${plain(p.RotatableBondCount)}`);
      if (p.HeavyAtomCount != null) counts.push(`Heavy: ${plain(p.HeavyAtomCount)}`);
      if (p.Charge != null) counts.push(`Charge: ${plain(p.Charge)}`);
      if (counts.length > 0) lines.push(`**Counts:** ${counts.join(' | ')}`);

      // Remaining properties not already shown
      const shown = new Set([
        'MolecularFormula',
        'MolecularWeight',
        'CanonicalSMILES',
        'IsomericSMILES',
        'InChIKey',
        'IUPACName',
        'Title',
        'XLogP',
        'TPSA',
        'Complexity',
        'HBondDonorCount',
        'HBondAcceptorCount',
        'RotatableBondCount',
        'HeavyAtomCount',
        'Charge',
      ]);
      const extra = Object.entries(p).filter(([k]) => !shown.has(k));
      if (extra.length > 0) {
        lines.push(
          extra.map(([k, v]) => `**${escapeMarkdownInline(k)}:** ${copyBack(v)}`).join(' | '),
        );
      }

      blocks.push(lines.join('\n'));

      // Drug-likeness assessment
      if (c.drugLikeness) {
        const dl = c.drugLikeness;
        const status = dl.pass === null ? 'N/A (insufficient data)' : dl.pass ? 'PASS' : 'FAIL';
        lines.length = 0;
        lines.push(`\n**Drug-likeness:** ${status}`);
        lines.push(
          `  Lipinski (${dl.lipinski.violations}/4 violations): ` +
            formatRules([
              ['MW', dl.lipinski.mw],
              ['XLogP', dl.lipinski.xLogP],
              ['HBD', dl.lipinski.hbd],
              ['HBA', dl.lipinski.hba],
            ]),
        );
        lines.push(
          `  Veber (${dl.veber.violations}/2 violations): ` +
            formatRules([
              ['TPSA', dl.veber.tpsa],
              ['RotBonds', dl.veber.rotatableBonds],
            ]),
        );
        blocks.push(lines.join('\n'));
      }

      // Classification
      if (c.classification) {
        const cls = c.classification;
        lines.length = 0;
        lines.push('\n**Classification:**');
        if (cls.fdaClasses.length > 0) {
          lines.push(listItem(0, `FDA: ${cls.fdaClasses.map(escapeMarkdownInline).join(', ')}`));
        }
        if (cls.fdaMechanisms.length > 0) {
          lines.push(listItem(0, `MoA: ${cls.fdaMechanisms.map(escapeMarkdownInline).join(', ')}`));
        }
        /**
         * MeSH classes render in full — structuredContent carries the whole list uncapped.
         * Names carry ", " ("Anti-Inflammatory Agents, Non-Steroidal") and scope notes are
         * multi-sentence text holding both "; " and ", ", so no inline separator can mark an
         * entry boundary unambiguously. One list item per class instead, its name a bold label
         * before its scope note: the escaper turns a line break into a hard break within its
         * own item, escapes a list marker opening a line, and escapes `*`, so neither value can
         * forge an item of its own or end the label early.
         */
        if (cls.meshClasses.length > 0) {
          lines.push('- MeSH:');
          for (const { name, description } of cls.meshClasses) {
            const label = escapeMarkdownInline(name);
            lines.push(
              listItem(
                2,
                description ? `**${label}:** ${escapeMarkdownInline(description)}` : `**${label}**`,
              ),
            );
          }
        }
        /** One list item per code, its hierarchy top-down: WHO level names carry commas
         * ("Systemic hormonal preparations, excl. sex hormones and insulins"). */
        if (cls.atcCodes.length > 0) {
          lines.push('- ATC:');
          for (const atc of cls.atcCodes) {
            const path = [...atc.levels, atc]
              .filter((level) => level.description)
              .map(
                (level) =>
                  `${escapeMarkdownInline(level.code)} ${escapeMarkdownInline(level.description)}`,
              )
              .join(' > ');
            lines.push(listItem(2, `${escapeMarkdownInline(atc.code)}${path ? `: ${path}` : ''}`));
          }
        }
        blocks.push(lines.join('\n'));
      }

      // An empty list with a non-zero total means the offset ran past this compound —
      // distinct from having no descriptions at all, which omits the field entirely.
      if (c.descriptions?.length === 0) {
        blocks.push(
          `\n**Descriptions** (${c.descriptionsTotal ?? 0} total): none at this descriptionOffset`,
        );
      }

      // Descriptions (with source attribution; windowed by descriptionOffset/maxDescriptions)
      if (c.descriptions && c.descriptions.length > 0) {
        const descLines: string[] = [
          `\n**Descriptions** (${pageCount(c.descriptions.length, c.descriptionsTotal)})`,
        ];
        for (const d of c.descriptions) {
          // Upstream free text — render the statement as a blockquote data block
          // so it reads as retrieved data, not server instructions.
          const label = d.source
            ? `**Description (${escapeMarkdownInline(d.source)}):**`
            : '**Description:**';
          descLines.push(`${label}\n${quoteData(d.text)}`);
        }
        blocks.push(descLines.join('\n\n'));
      }

      if (c.synonyms?.length === 0) {
        blocks.push(`\n**Synonyms** (${c.synonymsTotal ?? 0} total): none at this synonymOffset`);
      }

      // Synonyms (windowed by synonymOffset/maxSynonyms in the handler; total reported)
      if (c.synonyms && c.synonyms.length > 0) {
        /**
         * One code literal per synonym, so the literal is the entry boundary: CAS-style
         * inverted names ("Benzoic acid, 2-(acetyloxy)-") carry their own ", ", and a bare
         * "|" turns up in depositor synonyms as a mangled Greek letter ("17|A-Oestradiol"),
         * but neither can end a literal early. " | " between them is this formatter's
         * inline multi-value separator.
         */
        const syns = c.synonyms.map(literalData).join(' | ');
        blocks.push(`\n**Synonyms** (${pageCount(c.synonyms.length, c.synonymsTotal)}): ${syns}`);
      }

      blocks.push('');
    }

    if (result.unprocessed && result.unprocessed.length > 0) {
      blocks.push(renderUnprocessed(result.unprocessed));
    }

    return [{ type: 'text', text: blocks.join('\n') }];
  },
});

/**
 * Batch-wide page state for one of the per-compound lists. `totals` holds each compound's
 * full list length; a page is windowed at the same offset and cap for every compound.
 */
function listPage(
  totals: number[],
  offset: number,
  cap: number,
): { allEmpty: boolean; hasMore: boolean; largestTotal: number; nextOffset: number } {
  const largestTotal = totals.reduce((max, t) => Math.max(max, t), 0);
  return {
    allEmpty: largestTotal > 0 && totals.every((t) => t <= offset),
    hasMore: totals.some((t) => t > offset + cap),
    largestTotal,
    nextOffset: offset + cap,
  };
}

/** How much of one compound's list its page holds. `format()` sees the page and not its offset, so
 * this counts what is shown and never what remains: entries left out may come before the page.
 * Where the list continues is the enrichment's to say. */
function pageCount(shown: number, total = shown): string {
  return total > shown ? `showing ${shown} of ${total} total` : `${total} total`;
}

/** A property value read rather than copied: a number as itself, a string escaped
 * (PubChem sends MolecularWeight as one). */
function plain(value: unknown): string {
  return typeof value === 'string' ? escapeMarkdownInline(value) : String(value);
}

/** A bullet list item `indent` spaces in, holding `text` as {@link escapeMarkdownInline}
 * renders it: each continuation line sits at the item's content column, so a line break in
 * the text stays inside its item. */
function listItem(indent: number, text: string): string {
  const margin = ' '.repeat(indent);
  return `${margin}- ${text.replaceAll('\n', `\n${margin}  `)}`;
}

function formatRules(rules: Array<[string, DrugLikenessRule]>): string {
  return rules
    .map(([label, r]) => {
      if (r.pass === null) return `${label}: N/A`;
      const icon = r.pass ? 'ok' : 'FAIL';
      return `${label}: ${r.value}/${r.limit} ${icon}`;
    })
    .join(' | ');
}

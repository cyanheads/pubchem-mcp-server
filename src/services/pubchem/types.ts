/**
 * @fileoverview PubChem API response types and shared constants.
 * @module services/pubchem/types
 */

// ── PUG REST response types ───────────────────────────────────────────

/** CID list from identifier/formula/structure searches */
export interface CidListResponse {
  IdentifierList: { CID: number[] };
}

/** Substance IDs per compound (`/compound/cid/{cids}/sids`), one row per CID in request order.
 * A non-live CID — one no live substance links to any more — is listed with no `SID`. */
export interface SidListResponse {
  InformationList: { Information: Array<{ CID: number; SID?: number[] }> };
}

/** Async search response — PubChem returns a ListKey when results aren't ready yet */
export interface ListKeyResponse {
  Waiting: { ListKey: string };
}

/** AID list from assay target searches */
export interface AidListResponse {
  IdentifierList: { AID: number[] };
}

/** A CID list stored server-side (`list_return=listkey`): the key to page it with and the
 * number of CIDs it holds, which PubChem stops counting at {@link LISTKEY_SIZE_CAP}. */
export interface StoredCidListResponse {
  IdentifierList: { ListKey: string; Size: number };
}

/** One page of a CID list stored behind a ListKey. */
export interface CidListPage {
  /** PubChem stopped counting at {@link LISTKEY_SIZE_CAP}: `total` is a floor, and the list
   * holds, and pages, only its first `total` matches. */
  capped: boolean;
  cids: number[];
  /** CIDs in the list across all pages: an exact count unless `capped`. */
  total: number;
}

/** Compound property table */
export interface PropertyTableResponse {
  PropertyTable: {
    Properties: Array<Record<string, unknown> & { CID: number }>;
  };
}

/** Synonym lists for a batch of compounds: one entry per CID sent, `Synonym` absent for a CID
 * with no synonym or no record */
export interface SynonymResponse {
  InformationList: {
    Information: Array<{ CID: number; Synonym?: string[] }>;
  };
}

/** Cross-reference list for a compound */
export interface XrefResponse {
  InformationList: {
    Information: Array<Record<string, unknown> & { CID: number }>;
  };
}

/** Bioassay summary table (column-oriented) */
export interface AssaySummaryTableResponse {
  Table: {
    Columns: { Column: string[] };
    Row: Array<{ Cell: (string | number | null)[] }>;
  };
}

/** Batched gene summaries (`/gene/geneid/{ids}/summary/JSON`). PubChem leaves out an ID it has
 * no gene for and does not keep the requested order. `Name` can be blank. */
export interface GeneSummaryResponse {
  GeneSummaries: {
    GeneSummary: Array<{ GeneID: number; Name?: string; Symbol?: string; Taxonomy?: string }>;
  };
}

/** Batched protein summaries (`/protein/accession/{ids}/summary/JSON`), with the same omissions
 * and ordering as {@link GeneSummaryResponse}. */
export interface ProteinSummaryResponse {
  ProteinSummaries: {
    ProteinSummary: Array<{ ProteinAccession: string; Name?: string; Taxonomy?: string }>;
  };
}

/** Conformer ID list for a compound */
export interface ConformerListResponse {
  InformationList: {
    Information: Array<{ CID: number; ConformerID: string[] }>;
  };
}

// ── PUG View response types ──────────────────────────────────────────

export interface PugViewResponse {
  Record: {
    RecordType: string;
    RecordNumber: number;
    /** The record's name, e.g. an assay's title. */
    RecordTitle?: string;
    Section?: PugViewSection[];
    Reference?: Array<{
      ReferenceNumber: number;
      SourceName: string;
      SourceID?: string;
      /** The depositor's own record title, e.g. "Ethanol - FY2013 (Revised classification)". */
      Name?: string;
    }>;
  };
}

export interface PugViewSection {
  Description?: string;
  Information?: PugViewInformation[];
  Section?: PugViewSection[];
  TOCHeading: string;
}

export interface PugViewInformation {
  Description?: string;
  Name?: string;
  ReferenceNumber?: number;
  Value: {
    StringWithMarkup?: Array<{
      /** Absent on some entries (a markup-only deposit), so every reader guards it. */
      String?: string;
      Markup?: Array<{
        Start: number;
        Length: number;
        URL?: string;
        Type?: string;
        Extra?: string;
      }>;
    }>;
    Number?: number[];
    Boolean?: boolean[];
  };
}

// ── SDQ response types ───────────────────────────────────────────────

/** Envelope returned by the SDQ agent for a `select` projection.
 *
 * `totalCount` is the number of records matching the query across all pages, independent of
 * the `limit` window — with one exception: a `start` past the last record reports `totalCount`
 * 0 alongside an `eNoHitsFound` warning, so an empty page cannot be read as a total.
 *
 * `status` separates a rejection from an absence. SDQ reports a malformed query as a 5xx
 * carrying `status.error`, so an empty `rows` beside a populated `status.error` is a failure
 * whatever the HTTP status was — while an empty `rows` under `status.code` 0 is a real absence. */
export interface SdqResponse {
  SDQOutputSet?: Array<{
    status?: { code?: number; error?: string; warning?: string[] };
    totalCount?: number;
    collection?: string;
    rows?: Array<Record<string, unknown>>;
  }>;
}

// ── link_db response types ───────────────────────────────────────────

/** PubChem's link_db answer to `GetAllLinks` for one co-occurrence panel type: a
 * `LinkDataSet`, or a `Fault` at HTTP 200 (`Code: NotFound` when the ID has no links, whether
 * or not PubChem holds a record for it). link_db is the service behind PubChem's
 * co-occurrence panels; it is not part of PUG REST. Every field is optional: the reader checks
 * each one's type before using it. */
export interface LinkDbResponse {
  Fault?: { Code?: unknown; Message?: unknown };
  LinkDataSet?: { LinkData?: unknown };
}

/** One `LinkData` row of the `PatentChemicalChemical` panel: a compound named beside the query
 * compound in patents. PubChem also sends `CooccurrenceScore` (and a `RelevanceScore` per
 * family), on a scale it does not document; this server leaves both out. */
export interface PatentChemicalLink {
  Evidence?: {
    PatentChemicalChemical?: {
      NeighborName?: unknown;
      /** Patent families naming both compounds. */
      NPatentFamilies?: unknown;
      /** Patents naming both compounds. */
      NPatents?: unknown;
      /** A sample of those families, most relevant first, up to 5. */
      PatentFamily?: unknown;
    };
  };
  ID_2?: { CID?: unknown };
}

/** One `PatentFamily` sample of a {@link PatentChemicalLink}. */
export interface PatentFamilySample {
  GrantDate?: unknown;
  RepresentativePatent?: unknown;
  RepresentativePatentTitle?: unknown;
}

// ── Parsed output types ──────────────────────────────────────────────

/** One source's GHS classification — a run of PUG View `Information` entries sharing a
 * `ReferenceNumber`. A classification is one authority's coherent label (signal word,
 * pictograms, and hazard codes together), so it is kept whole rather than merged. */
export interface GHSSourceClassification {
  hazardCodes: Array<{
    /** Notifier agreement exactly as PubChem prints it ("37.7%", "> 99.9%"). Only ECHA C&L
     * blocks carry one. */
    agreement?: string;
    code: string;
  }>;
  /** Set when the block is ECHA's "Not Classified" verdict: notifiers assessed the substance
   * and found it meets no GHS hazard criteria. Such a block carries no hazard codes. */
  notClassified?: true;
  /** The notification counts behind the classification: the first line of ECHA's
   * "C&L Notifications Summary" for a hazard classification, or ECHA's verdict line for a
   * "Not Classified" block. ECHA blocks only. */
  notifications?: string;
  pictograms: string[];
  signalWord?: string;
  /** `Reference.SourceName` for the block's `ReferenceNumber`. Absent when PubChem names no
   * reference for the block. */
  source?: string;
  /** `Reference.Name` — the depositor's record title, which tells NITE-CMC revisions and ECHA
   * aggregate vs single-company notifications apart. */
  sourceRecord?: string;
}

/** Parsed GHS hazard classification */
export interface GHSClassification {
  /** Each source's classification, in PubChem's order. */
  classifications: GHSSourceClassification[];
  /** Union across classifications, first-seen order. */
  hazardStatements: Array<{ code: string; statement: string }>;
  /** Union across classifications, first-seen order. */
  pictograms: string[];
  precautionaryStatements: Array<{
    code: string;
    /** Standard statement text, or "" when `decoded` is false. */
    statement: string;
    /** Whether `statement` carries the standard text for this code. False when the code is
     * absent from the static table — PubChem deposits precautionary statements as bare codes,
     * so an undecoded code is a decoder-coverage gap or a free-fill placeholder, never a
     * statement the depositor left blank. */
    decoded: boolean;
  }>;
  /** Most severe across classifications: Danger > Warning > absent. */
  signalWord?: string;
  /** Distinct `classifications[].source` values in PubChem's order, joined "; ". */
  source?: string;
}

/** Outcome of a GHS safety lookup for one CID.
 *
 * PUG View answers "no such compound" and "this compound has no GHS Classification data" with
 * the same HTTP 404, discriminated only by the fault message ("No record found" vs "No data
 * found"). The two need opposite recovery advice — verify the identifier, versus accept that
 * the compound carries no deposited classification — so they are kept apart here rather than
 * collapsed into one absent value. `not_classified` is a third answer: classifications are on
 * file, and every one is an ECHA "Not Classified" verdict. */
export type SafetyLookup =
  | { status: 'ok'; ghs: GHSClassification }
  | { status: 'not_classified'; ghs: GHSClassification }
  | { status: 'no_ghs_data' }
  | { status: 'cid_not_found' };

/** A quantitative measurement from the assay-summary rows of one assay and target. One the
 * target's rows share is listed once. */
export interface ActivityValue {
  name?: string;
  /** The outcome of the rows this value came from, set only when none of them has the outcome
   * of the assay-target group the value is listed under (#107); with several, the one they
   * settle on. Such a value is never that group's most potent active value. */
  outcome?: string;
  unit?: string;
  value: number;
}

/** A target an assay names beyond the one its record reports, with that target's own outcome
 * and measurements. */
export interface AssayTargetActivity {
  accession?: string;
  activityValues: ActivityValue[];
  geneId?: number;
  /** Settled over every row of the AID naming this target, as {@link BioactivityRow.outcome}. */
  outcome: string;
}

/** Parsed bioactivity record for one AID from the assay summary table. The target fields,
 * outcome and values describe the AID's first target; an AID whose rows name more than one
 * target lists the rest, in table order, under `otherTargets`. Each target carries the first
 * accession and the first Gene ID its rows name, whichever rows those are. `assayType` and
 * `pmids` belong to the AID itself, whichever target is reported. */
export interface BioactivityRow {
  activityValues: ActivityValue[];
  aid: number;
  assayName: string;
  /** PubChem's `Assay Type` as written ("Confirmatory", "Screening", "Summary", "Other");
   * omitted when blank. */
  assayType?: string;
  otherTargets?: AssayTargetActivity[];
  /** Settled over every row of the AID naming the reported target — one per substance tested
   * and measurement: Active when any row is (PubChem's rule for a compound's active assays),
   * else the most decisive of Probe, Inconclusive, Inactive, Unspecified, any other value, and
   * blank, the first in table order among equals. */
  outcome: string;
  /** Distinct PubMed IDs across the AID's rows, highest (newest) first; omitted when none. */
  pmids?: number[];
  targetAccession?: string;
  targetGeneId?: number;
}

/** Target identifiers a compound's assay table ties together: every protein accession and
 * NCBI Gene ID connected through rows that carry both (e.g. P23219 ↔ 5742 ↔ NP_542158). */
export interface TargetGroup {
  accessions: string[];
  geneIds: number[];
}

/** An assay record as PUG View lists it, which it does for an AID PUG REST holds no live summary
 * for, such as a revoked one. */
export interface AssayRecordStatus {
  /** The record's title, the one description PubChem keeps for a revoked assay; absent when
   * PubChem sends none or a blank one. */
  name?: string;
  /** The record status as PubChem writes it: "Live", "Revoked", or another such as on hold. */
  status: string;
}

/** A compound's parsed assay summary. */
export interface AssaySummary {
  /** One record per AID. */
  rows: BioactivityRow[];
  /** Connected identifier groups over every raw row of the table, later rows of an AID
   * included. An identifier the table never pairs with the other kind is in no group. */
  targetGroups: TargetGroup[];
}

/** The interaction kinds, in the order the tool lists them. */
export const INTERACTION_KINDS = [
  'drug-drug',
  'drug-food',
  'target',
  'patent-cooccurrence',
] as const;

/** One interaction kind: a source of entries paged on its own. */
export type InteractionKind = (typeof INTERACTION_KINDS)[number];

/** A patent sampled from one of the patent families naming both compounds. */
export interface SamplePatent {
  /** Grant date as PubChem writes it (YYYY-MM-DD). Absent when PubChem sends none. */
  grantDate?: string;
  /** The family's representative patent (e.g. "US-5702747-A"). */
  id: string;
  title: string;
}

/** A single compound interaction entry: drug-drug, drug-food, chemical-target, or a compound
 * named beside it in patents. The patent fields are set only on patent-cooccurrence entries,
 * and each only when PubChem sends it. */
export interface InteractionEntry {
  /** Patent families naming both compounds. */
  families?: number;
  /** Interaction category. */
  kind: InteractionKind;
  /** Interacting compound name as DrugBank reports it, a target's gene or protein name with
   * its identifier (the identifier alone when no name resolved), or a co-mentioned compound's
   * name with its CID. Absent for food interactions and any entry where the source carries no
   * distinct partner. */
  partner?: string;
  /** The co-mentioned compound's CID. */
  partnerCid?: number;
  /** Patents naming both compounds. */
  patents?: number;
  /** Up to 5 of those patents, one per family, as PubChem samples them. */
  samplePatents?: SamplePatent[];
  /** Originating source (e.g. "DrugBank", "PubChem BioAssay"). */
  source: string;
  /** The interaction statement; for a target, its assay counts and most potent active value, or
   * its lowest active value outside the potency measurements when it has none; for a
   * co-mentioned compound, its patent counts. */
  text: string;
}

/** Where one interaction kind's page landed in that kind's source-record stream.
 *
 * Every kind is backed by an ordered stream of source records, and entries are derived from
 * them: a drug-drug row whose `descr` is empty produces no entry. So `returnedCount` counts
 * entries while `totalRecords` and `recordsConsumed` count records. A target record is one
 * molecular target, so for that kind the two are 1:1. A patent-cooccurrence record is one
 * co-mentioned compound, from the list PubChem serves whole. */
export interface InteractionKindPage {
  /** Interaction category this page covers. */
  kind: InteractionKind;
  /** Set when a target page's name lookup failed: its entries name their identifier alone. */
  namesUnavailable?: true;
  /** Set when PubChem has no record for the CID. Only the drug-food page can carry it: PUG View
   * answers a missing CID 404 "No record found" and a compound without the heading "No data
   * found", while assaysummary answers both alike and SDQ refuses automated requests. */
  recordMissing?: true;
  /** Source records this page read, starting at the requested offset. The next page resumes
   * at the first record it did not read. */
  recordsConsumed: number;
  /** Interaction entries this page produced. */
  returnedCount: number;
  /** Source records available for this kind, across all pages. */
  totalRecords: number;
}

/** One kind's page: the entries it produced, plus where it landed in that kind's record
 * stream. `getInteractions` turns this into an {@link InteractionKindPage} per kind. */
export interface InteractionKindFetch {
  entries: InteractionEntry[];
  /** Set when a target page's name lookup failed: its entries name their identifier alone. */
  namesUnavailable?: true;
  /** Set when PubChem has no record for the CID (drug-food only; see {@link InteractionKindPage}). */
  recordMissing?: true;
  /** Source records this page read, starting at the requested offset. */
  recordsConsumed: number;
  /** Source records available for this kind, across all pages. */
  totalRecords: number;
}

/** Result of a multi-kind interaction fetch. Kinds are fetched independently so a failure in
 * one (upstream parse error, timeout, network) never discards the kinds that succeeded. */
export interface InteractionsResult {
  /** Interaction entries across the kinds that resolved successfully. */
  entries: InteractionEntry[];
  /** Kinds whose fetch failed, with the failure message. Empty when every kind resolved.
   * `retryable` is true when a retry can clear the failure: a rate limit, a 5xx other than
   * 501, a timeout, a network error, an abort the caller did not make, or an unreadable body.
   * A rejected request (400, 403, 501) or a body in a shape the parser does not expect fails
   * the same way on every re-send.
   * `reason` is set when the failure is typed: `sdq_unavailable` means PubChem's SDQ service
   * answered with something other than SDQ data, and `link_db_unavailable` that its patent
   * co-occurrence service answered with something other than co-occurrence data — failures a
   * retry does not clear. */
  failedKinds: Array<{
    kind: InteractionKind;
    message: string;
    reason?: 'sdq_unavailable' | 'link_db_unavailable';
    retryable: boolean;
  }>;
  /** Page state for each kind that resolved successfully, in the order requested. A kind
   * present in `failedKinds` is absent here — its page state is unknown, not zero. */
  pages: InteractionKindPage[];
}

/** A single atom in a 3D conformer (Cartesian coordinates, Angstroms). */
export interface Sdf3DAtom {
  element: string;
  x: number;
  y: number;
  z: number;
}

/** A single bond in a 3D conformer (1-based atom indices). */
export interface Sdf3DBond {
  a1: number;
  a2: number;
  order: number;
}

/** Parsed atoms and bonds from a V2000 SDF connection table, with the record's conformer ID. */
export interface Sdf3DStructure {
  atomCount: number;
  atoms: Sdf3DAtom[];
  bondCount: number;
  bonds: Sdf3DBond[];
  /** The record's `PUBCHEM_CONFORMER_ID` data item, which every PubChem 3D record carries —
   * the default record and a conformer fetched by ID alike. Absent when the record has none. */
  conformerId?: string;
}

/** Pharmacological classification from PUG View */
export interface CompoundClassification {
  /**
   * Human ATC codes (level 5) in first-appearance order. `levels` holds levels 1-4 top-down
   * (anatomical group → chemical subgroup); a code PubChem lists only bare, with no WHO ATC
   * hierarchy entry, carries `description: ""` and `levels: []`.
   */
  atcCodes: Array<{
    code: string;
    description: string;
    levels: Array<{ code: string; description: string }>;
  }>;
  /** FDA Established Pharmacologic Classes (e.g. "Nonsteroidal Anti-inflammatory Drug") */
  fdaClasses: string[];
  /** FDA Mechanisms of Action (e.g. "Cyclooxygenase Inhibitors") */
  fdaMechanisms: string[];
  /**
   * MeSH pharmacological action classes in PubChem's order: the MeSH heading
   * (e.g. "Cyclooxygenase 2 Inhibitors") and its scope note, `""` when PubChem names the class
   * without one.
   */
  meshClasses: Array<{ name: string; description: string }>;
}

/** Drug-likeness rule evaluation */
export interface DrugLikenessRule {
  limit: number;
  pass: boolean | null;
  value: number | null;
}

/** Computed drug-likeness assessment (Lipinski + Veber) */
export interface DrugLikenessAssessment {
  lipinski: {
    hba: DrugLikenessRule;
    hbd: DrugLikenessRule;
    mw: DrugLikenessRule;
    violations: number;
    xLogP: DrugLikenessRule;
  };
  /** Overall pass, or null when insufficient properties were available to assess. */
  pass: boolean | null;
  veber: {
    rotatableBonds: DrugLikenessRule;
    tpsa: DrugLikenessRule;
    violations: number;
  };
}

// ── Constants ────────────────────────────────────────────────────────

/** Largest signed 32-bit integer: the ceiling of PubChem's numeric IDs (CID, AID) and NCBI's
 * Gene IDs. Past it PUG REST wraps to a negative ID. */
export const MAX_INT32 = 2147483647;

/** Largest valid CID. */
export const MAX_CID = MAX_INT32;

/** The most entries PubChem counts into a stored CID list: a search matching more reports this
 * `Size` and pages only its first this-many CIDs. */
export const LISTKEY_SIZE_CAP = 1_000_000;

/** The masses PUG REST's mass-range search takes, named by its path segments: the mass from each
 * element's most abundant isotope, the mass of the most likely isotopic composition (the most
 * intense peak, which differs from the monoisotopic mass for compounds rich in Cl or Br and for
 * molecules of about 90 or more carbons), and the isotope-averaged molecular weight. */
export const MASS_TYPES = ['monoisotopic_mass', 'exact_mass', 'molecular_weight'] as const;

export type MassType = (typeof MASS_TYPES)[number];

/** The assay types whose AID lists PUG REST serves at `assay/type/<type>/aids`, on the axis
 * pubchem_get_summary reports as an assay's `method`: confirmatory, screening, and summary are
 * disjoint, and doseresponse is a subset of confirmatory. PubChem's other types (cellbased,
 * biochemical, invivo, …) cut across every method. */
export const ASSAY_LIST_TYPES = ['confirmatory', 'screening', 'summary', 'doseresponse'] as const;

export type AssayListType = (typeof ASSAY_LIST_TYPES)[number];

/** All valid PubChem compound property names */
export const COMPOUND_PROPERTIES = [
  'MolecularFormula',
  'MolecularWeight',
  'CanonicalSMILES',
  'IsomericSMILES',
  'InChI',
  'InChIKey',
  'IUPACName',
  'Title',
  'XLogP',
  'ExactMass',
  'MonoisotopicMass',
  'TPSA',
  'Complexity',
  'Charge',
  'HBondDonorCount',
  'HBondAcceptorCount',
  'RotatableBondCount',
  'HeavyAtomCount',
  'IsotopeAtomCount',
  'AtomStereoCount',
  'DefinedAtomStereoCount',
  'UndefinedAtomStereoCount',
  'BondStereoCount',
  'DefinedBondStereoCount',
  'UndefinedBondStereoCount',
  'CovalentUnitCount',
  'Volume3D',
  'PatentCount',
  'PatentFamilyCount',
  'LiteratureCount',
] as const;

/** A compound property name this server accepts and keys its output by. */
export type CompoundProperty = (typeof COMPOUND_PROPERTIES)[number];

/**
 * PubChem's current names for two properties, mapped to this server's names. PUG REST answers
 * a request for `IsomericSMILES` under the key `SMILES` (with stereochemistry) and one for
 * `CanonicalSMILES` under `ConnectivitySMILES` (connectivity only), and accepts either name in a
 * request. The server keeps one name per property, the older one, on input and output alike.
 */
export const PROPERTY_NAME_MAP: ReadonlyMap<string, CompoundProperty> = new Map([
  ['SMILES', 'IsomericSMILES'],
  ['ConnectivitySMILES', 'CanonicalSMILES'],
]);

/** Default properties when none specified. `Title` is PubChem's display name for the record and
 * is absent on some; `MolecularFormula` is on every compound, so a default row for a real CID
 * always holds more than the CID. */
export const DEFAULT_PROPERTIES = [
  'Title',
  'MolecularFormula',
  'MolecularWeight',
  'IUPACName',
  'CanonicalSMILES',
  'IsomericSMILES',
  'InChIKey',
  'XLogP',
  'TPSA',
  'HBondDonorCount',
  'HBondAcceptorCount',
  'RotatableBondCount',
  'HeavyAtomCount',
  'Charge',
  'Complexity',
] as const;

/** Cross-reference types read from a PUG View heading rather than PUG REST's xrefs endpoint:
 * the depositor-attested CAS and EC numbers, one `Information` entry per source. */
export const HEADING_XREF_TYPES = ['CAS', 'EC'] as const;

export type HeadingXrefType = (typeof HEADING_XREF_TYPES)[number];

/** Supported cross-reference types. Every one but the heading types is a PUG REST xrefs type.
 *
 * `ProteinGI` stays although PubChem answers 404 "No xrefs found" for it on every compound
 * probed: PubChem still recognizes the type (an unknown one answers 400), so a request for it
 * returns data again without a code change if PubChem resumes serving it, and dropping it would
 * reject calls that pair it with a type that does return data. */
export const XREF_TYPES = [
  'RegistryID',
  'RN',
  'PubMedID',
  'PatentID',
  'GeneID',
  'ProteinGI',
  'TaxonomyID',
  'SourceName',
  ...HEADING_XREF_TYPES,
] as const;

export type XrefType = (typeof XREF_TYPES)[number];

<div align="center">
  <h1>@cyanheads/pubchem-mcp-server</h1>
  <p><b>Search the PubChem chemical database for compounds, properties, safety data, bioactivity, cross-references, and entity summaries via MCP. STDIO or Streamable HTTP.</b>
  <div>10 Tools • 6 Resources • 1 Skill</div>
  </p>
</div>

<div align="center">

[![Version](https://img.shields.io/badge/Version-0.10.0-blue.svg?style=flat-square)](./CHANGELOG.md) [![License](https://img.shields.io/badge/License-Apache%202.0-orange.svg?style=flat-square)](./LICENSE) [![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?style=flat-square&logo=docker&logoColor=white)](https://github.com/users/cyanheads/packages/container/package/pubchem-mcp-server) [![MCP SDK](https://img.shields.io/badge/MCP%20SDK-^2.6.0-green.svg?style=flat-square)](https://modelcontextprotocol.io/) [![npm](https://img.shields.io/npm/v/@cyanheads/pubchem-mcp-server?style=flat-square&logo=npm&logoColor=white)](https://www.npmjs.com/package/@cyanheads/pubchem-mcp-server) [![TypeScript](https://img.shields.io/badge/TypeScript-^7.1.2-3178C6.svg?style=flat-square)](https://www.typescriptlang.org/) [![Bun](https://img.shields.io/badge/Bun-^1.5.0-f472b6.svg?style=flat-square)](https://bun.sh/)

</div>

<div align="center">

[![Install in Claude Desktop](https://img.shields.io/badge/Install_in-Claude_Desktop-D97757?style=for-the-badge&logo=anthropic&logoColor=white)](https://github.com/cyanheads/pubchem-mcp-server/releases/latest/download/pubchem-mcp-server.mcpb) [![Install in Codex](https://img.shields.io/badge/Install_in-Codex-000000?style=for-the-badge&logo=data%3Aimage%2Fsvg%2Bxml%3Bbase64%2CPHN2ZyByb2xlPSJpbWciIHZpZXdCb3g9IjAgMCAyNCAyNCIgeG1sbnM9Imh0dHA6Ly93d3cudzMub3JnLzIwMDAvc3ZnIj48dGl0bGU%2BT3BlbkFJPC90aXRsZT48cGF0aCBmaWxsPSJ3aGl0ZSIgZD0iTTIyLjI4MTkgOS44MjExYTUuOTg0NyA1Ljk4NDcgMCAwIDAtLjUxNTctNC45MTA4IDYuMDQ2MiA2LjA0NjIgMCAwIDAtNi41MDk4LTIuOUE2LjA2NTEgNi4wNjUxIDAgMCAwIDQuOTgwNyA0LjE4MThhNS45ODQ3IDUuOTg0NyAwIDAgMC0zLjk5NzcgMi45IDYuMDQ2MiA2LjA0NjIgMCAwIDAgLjc0MjcgNy4wOTY2IDUuOTggNS45OCAwIDAgMCAuNTExIDQuOTEwNyA2LjA1MSA2LjA1MSAwIDAgMCA2LjUxNDYgMi45MDAxQTUuOTg0NyA1Ljk4NDcgMCAwIDAgMTMuMjU5OSAyNGE2LjA1NTcgNi4wNTU3IDAgMCAwIDUuNzcxOC00LjIwNTggNS45ODk0IDUuOTg5NCAwIDAgMCAzLjk5NzctMi45MDAxIDYuMDU1NyA2LjA1NTcgMCAwIDAtLjc0NzUtNy4wNzI5em0tOS4wMjIgMTIuNjA4MWE0LjQ3NTUgNC40NzU1IDAgMCAxLTIuODc2NC0xLjA0MDhsLjE0MTktLjA4MDQgNC43NzgzLTIuNzU4MmEuNzk0OC43OTQ4IDAgMCAwIC4zOTI3LS42ODEzdi02LjczNjlsMi4wMiAxLjE2ODZhLjA3MS4wNzEgMCAwIDEgLjAzOC4wNTJ2NS41ODI2YTQuNTA0IDQuNTA0IDAgMCAxLTQuNDk0NSA0LjQ5NDR6bS05LjY2MDctNC4xMjU0YTQuNDcwOCA0LjQ3MDggMCAwIDEtLjUzNDYtMy4wMTM3bC4xNDIuMDg1MiA0Ljc4MyAyLjc1ODJhLjc3MTIuNzcxMiAwIDAgMCAuNzgwNiAwbDUuODQyOC0zLjM2ODV2Mi4zMzI0YS4wODA0LjA4MDQgMCAwIDEtLjAzMzIuMDYxNUw5Ljc0IDE5Ljk1MDJhNC40OTkyIDQuNDk5MiAwIDAgMS02LjE0MDgtMS42NDY0ek0yLjM0MDggNy44OTU2YTQuNDg1IDQuNDg1IDAgMCAxIDIuMzY1NS0xLjk3MjhWMTEuNmEuNzY2NC43NjY0IDAgMCAwIC4zODc5LjY3NjVsNS44MTQ0IDMuMzU0My0yLjAyMDEgMS4xNjg1YS4wNzU3LjA3NTcgMCAwIDEtLjA3MSAwbC00LjgzMDMtMi43ODY1QTQuNTA0IDQuNTA0IDAgMCAxIDIuMzQwOCA3Ljg3MnptMTYuNTk2MyAzLjg1NThMMTMuMTAzOCA4LjM2NCAxNS4xMTkyIDcuMmEuMDc1Ny4wNzU3IDAgMCAxIC4wNzEgMGw0LjgzMDMgMi43OTEzYTQuNDk0NCA0LjQ5NDQgMCAwIDEtLjY3NjUgOC4xMDQydi01LjY3NzJhLjc5Ljc5IDAgMCAwLS40MDctLjY2N3ptMi4wMTA3LTMuMDIzMWwtLjE0Mi0uMDg1Mi00Ljc3MzUtMi43ODE4YS43NzU5Ljc3NTkgMCAwIDAtLjc4NTQgMEw5LjQwOSA5LjIyOTdWNi44OTc0YS4wNjYyLjA2NjIgMCAwIDEgLjAyODQtLjA2MTVsNC44MzAzLTIuNzg2NmE0LjQ5OTIgNC40OTkyIDAgMCAxIDYuNjgwMiA0LjY2ek04LjMwNjUgMTIuODYzbC0yLjAyLTEuMTYzOGEuMDgwNC4wODA0IDAgMCAxLS4wMzgtLjA1NjdWNi4wNzQyYTQuNDk5MiA0LjQ5OTIgMCAwIDEgNy4zNzU3LTMuNDUzN2wtLjE0Mi4wODA1TDguNzA0IDUuNDU5YS43OTQ4Ljc5NDggMCAwIDAtLjM5MjcuNjgxM3ptMS4wOTc2LTIuMzY1NGwyLjYwMi0xLjQ5OTggMi42MDY5IDEuNDk5OHYyLjk5OTRsLTIuNTk3NCAxLjQ5OTctMi42MDY3LTEuNDk5N1oiLz48L3N2Zz4%3D)](https://developers.openai.com/codex/mcp) [![Install in GitHub Copilot](https://img.shields.io/badge/Install_in-GitHub_Copilot-000000?style=for-the-badge&logo=githubcopilot&logoColor=white)](https://vscode.dev/redirect?url=vscode:mcp/install?%7B%22name%22%3A%22pubchem-mcp-server%22%2C%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40cyanheads%2Fpubchem-mcp-server%22%5D%7D)

[![Framework](https://img.shields.io/badge/Built%20on-@cyanheads/mcp--ts--core-67E8F9?style=flat-square)](https://www.npmjs.com/package/@cyanheads/mcp-ts-core)

</div>

<div align="center">

**Public Hosted Server:** [https://pubchem.caseyjhand.com/mcp](https://pubchem.caseyjhand.com/mcp)

</div>

---

## Overview

Chemical compounds and bioassays from PubChem. Search compounds by name, formula, or structure; fetch properties, safety data, bioactivity, drug-food interactions, molecular targets, and 3D structures; and find bioassays by biological target.

### Tools

| Tool | Description |
|:---|:---|
| `pubchem_search_compounds` | Search for compounds by name, CAS Registry Number, SMILES, InChI, InChIKey, formula, substructure, superstructure, 2D similarity (each hit with its Tanimoto score), or accurate mass or molecular weight range, or list the compounds a bioassay found active. |
| `pubchem_get_compound_details` | Get physicochemical properties, patent and literature counts, descriptions, synonyms, drug-likeness, and classification for compounds by CID, with the parent CID of a salt, mixture, or ion. |
| `pubchem_get_compound_image` | Fetch a 2D structure diagram (PNG) for a compound by CID. |
| `pubchem_get_compound_3d_structure` | Fetch a 3D conformer (atomic coordinates and bonds) for a compound by CID, its default or a conformer you name, as parsed JSON or raw SDF. |
| `pubchem_get_compound_xrefs` | Get external database cross-references (PubMed, patents, genes, CAS and EC numbers, depositor names, etc.). |
| `pubchem_get_compound_safety` | Get GHS hazard classification and safety data for one or more compounds by CID (batch). |
| `pubchem_get_bioactivity` | Get a compound's bioactivity profile: assay results, targets, activity values, assay types, and cited PubMed IDs; filter by outcome, molecular target, named AIDs, assay type, or activity name, and rank by potency. |
| `pubchem_get_compound_interactions` | Get a compound's drug-food interactions, the compounds named with it in patents, and the molecular targets its assays name, each with assay counts and its most potent active IC50, EC50, AC50, GI50, CC50, LC50, Ki, Kd, or Potency value. |
| `pubchem_search_assays` | Find bioassays by biological target (gene symbol, protein, Gene ID, UniProt accession), optionally keeping only given assay types (confirmatory, screening, summary, dose-response). |
| `pubchem_get_summary` | Get summaries for PubChem entities: assays, genes, proteins, taxonomy. |

### Resources

Compound and assay records are also exposed as URI-templated resources, backed by the same client methods as the tools; many MCP clients are tool-only and never surface resources.

| Resource | Description |
|:---|:---|
| `pubchem://compound/{cid}` | Core physicochemical properties and live status (JSON). |
| `pubchem://compound/{cid}/safety` | GHS hazard classification (JSON). |
| `pubchem://compound/{cid}/image` | 2D structure diagram (PNG). |
| `pubchem://compound/{cid}/xrefs` | External cross-references (JSON). |
| `pubchem://compound/{cid}/bioactivity` | Bioassay activity profile (JSON). |
| `pubchem://assay/{aid}` | BioAssay summary (JSON). |

### Skills

The server publishes an agent skill, [`pubchem-guide`](skills/pubchem-guide/SKILL.md), covering gates and identifier chains the tool descriptions don't carry: salt vs parent CIDs, where Gene IDs and accessions come from, why gene-symbol, Gene ID, and accession searches disagree, and how to read activity labels, potency values, and GHS data. Plugin installs (Claude Code, Codex) and the `.mcpb` bundle pick it up from `skills/`, and the server also serves it over MCP as `skill://pubchem-guide/SKILL.md`.

## Capability reference

### `pubchem_search_compounds` <sub>tool</sub>

- For a name lookup, send `{"query":"caffeine"}` or `{"identifiers":["ethanol","acetone"]}`. With no `searchType` or fields specific to another mode, the server infers an identifier search and reports its choice in `notice`. An explicit `identifierType` applies to the whole batch. Otherwise each full InChIKey or `InChI=` string uses its own lookup and everything else goes through name search. Set `identifierType: "smiles"` for SMILES, since even a short string like `CCO` can match an unrelated name.
- With `searchType: "identifier"`, specify `identifierType` (`name`, `cas`, `smiles`, `inchi`, or `inchikey`). Pass up to 25 values in `identifiers`. Extras come back in `unprocessed`. A lone `query` counts as one identifier, even with commas, and gets a notice. When both are present, `identifiers` wins.
- Both `cas` and `name` look up CAS Registry Numbers among PubChem's deposited names. A hit tells you which compound carries that synonym. It does not verify a registry entry. If the number is missing, try the compound name.
- Greek letters, superscript digits and superscript charge signs are read in plain text (`β-carotene` as `beta-carotene`, `Δ⁹-THC` as `delta9-THC`, `Ca²⁺` as `Ca2+`). The row's `lookedUpAs` gives the spelling that matched. If the plain spelling misses, the server also tries the original. Check a match found only as written, since PubChem can read a Greek letter as a Latin one (α as a).
- For a simple ion formula with a printed charge, the search checks composition and charge. Use exact element case, subscripts for atom counts and superscripts for charge. For instance, `CO₃²⁻` resolves as `CO₃(2-)` to carbonate (CID 19660). Ambiguous spellings such as `co²⁺` stay unresolved. Checking the plain, parenthesized and original spellings can take up to three lookups per ion. The server remembers a confirmed miss for the exact spelling for up to 50 seconds.
- If an ion check fails beside a confirmed hit, `failedIdentifiers` lists the unknown results. Retry entries marked `retryable` separately by name. `totalFoundAtLeast` and page offsets then cover confirmed CIDs only. If no identifier matched and a check failed, the tool returns the upstream error.
- Identifier rows carry `live` when known. The text shows `(live)` for a current record. When PubChem names a replacement, a non-live record includes `preferredCid` and the text shows `(non-live; PubChem's preferred record is CID N)`.
- The six other search strategies require `searchType`. Choose `formula` (`formula` in Hill notation, optional `allowOtherElements`), `substructure`, `superstructure` or 2D `similarity` (`query` and `queryType`, similarity threshold 70–100, default 90), `assay` (`aid` for active compounds, `activeOnly: false` for all tested), or `mass` (`massType` of `monoisotopic_mass`, `exact_mass` or `molecular_weight` with an inclusive `massMin`/`massMax` window in daltons). Equal mass bounds require a match to every stored decimal. For Cl- and Br-rich compounds and molecules of about 90 or more carbons, `exact_mass` can differ from `monoisotopic_mass`. PubChem orders the results independently of distance from the target mass.
- Spaces, tabs, and line breaks around a name, InChIKey, formula, or CID query are ignored, as are a CID query's leading zeros
- Each similarity hit carries `similarity`, PubChem's own Tanimoto score (0 to 1, three decimals) from the 881-bit `Fingerprint2D` fingerprint. Hits are not ranked by score, so raise `threshold` to narrow to closer analogs; a score of 1 means a fingerprint identical to the query's, not an identical compound (isotopologues and some positional isomers score 1). The fingerprints ride the page's property request, one extra request per page when `properties` is not set (a SMILES query adds one for its own fingerprint, sent alongside); if a lookup made only for scoring fails, the page returns unscored with a retry notice, and a hit or query with no fingerprint (a SMILES PubChem has no record of, for one) goes unscored with the reason in the notice
- Up to 200 CIDs per page (default 20; a larger `maxResults` is served at 200 and reported in `cappedInputs`); `offset` pages identifier, assay, and mass searches to the end of their matches, and formula, substructure, superstructure, and similarity searches to 10,000 (deeper fails with `offset_ceiling_exceeded`). A mass search counts and pages at most 1,000,000 matches, reported as `totalFoundAtLeast` with a notice to narrow the window. Optional `properties` saves a follow-up `pubchem_get_compound_details` call, and takes `SMILES`, `ConnectivitySMILES`, and the opt-in `PatentCount`, `PatentFamilyCount`, and `LiteratureCount` as the details tool does
- Reports `totalFound`, or a `totalFoundAtLeast` floor when an upstream search saturated, and `unresolvedIdentifiers` for inputs with no CID. An identifier row whose status PubChem did not return carries no `live`, and the notice says so. A substructure, superstructure, or similarity search on a query CID that finds nothing says in its notice when PubChem marks that CID non-live, and names the CID it prefers in its place. Fails with `aid_not_found` for an unknown AID (for a revoked AID the error carries `data.status`, e.g. `"Revoked"`, and `data.name`, the record's title when PubChem keeps one, and points to `pubchem_search_assays` for the target that title names) and `search_query_rejected` (with a hint) for a query PubChem cannot search. A mass search fails with `missing_mass_args` when `massType`, `massMin`, or `massMax` is absent, `inverted_mass_window` when `massMin` exceeds `massMax`, and `mass_search_timeout` for a window hundreds of daltons wide

---

### `pubchem_get_compound_details` <sub>tool</sub>

- Up to 100 CIDs per call (the rest returned in `unprocessed`); `cids` also takes a lone CID, numeric strings, or the key `cid`
- 30 available properties, defaulting to a core set of 15 that opens with `Title`, PubChem's display name for the record (an empty `properties` list reads as that set; a property PubChem has no value for is left out of the record). Three are opt-in, outside the core set: `PatentCount`, `PatentFamilyCount`, and `LiteratureCount`, the number of patent documents, unique patent families, and articles PubChem links to the compound. They are PubChem's own counts and can differ from the `PatentID` and `PubMedID` lists of `pubchem_get_compound_xrefs`. PubChem's current names `SMILES` and `ConnectivitySMILES` are accepted and returned as `IsomericSMILES` and `CanonicalSMILES`
- Optional descriptions (`descriptionOffset`/`maxDescriptions`, default 3, max 20) and classification (FDA, MeSH, ATC; MeSH classes come as `{ name, description }`, the heading and its scope note) cover the first 10 CIDs only, the rest listed in `skippedCids`. Optional synonyms (`synonymOffset`/`maxSynonyms`, default 20, max 100; every found CID's names come from one request) and a Lipinski/Veber drug-likeness check cover every found CID
- A salt, mixture, or ion (several covalent units, or a net charge) carries `parentCid`, the CID PubChem treats as its parent compound (metformin hydrochloride, 14219, gives 4091); it is a different record, and every other field describes the CID asked for. The lookup covers the first 10 such compounds in a batch, with the notice naming those past it (and `truncated` true) and any whose lookup failed. A compound of one covalent unit and no net charge is not looked up, which leaves out zwitterions, and a compound for which PubChem gives no parent (sodium chloride) carries none
- Per-CID `found: false` (with an empty `properties` record) separates a nonexistent CID from a compound with no data; a real compound that lacks every requested property returns `found: true` with an empty `properties` record. Found compounds carry `live`, and a non-live one `preferredCid`; the heading reads `(found, live)` or `(found, non-live; PubChem's preferred record is CID N)`

---

### `pubchem_get_compound_image` <sub>tool</sub>

- Single CID; `size` is `"small"` (100x100) or `"large"` (300x300, default)
- Read the base64 PNG from the `image` block's `data` in `content[]`. The caption follows it. `structuredContent` carries `cid`, `mimeType`, `width` and `height`. Clients that read `structuredContent.imageBase64` should use the image block instead.
- Typed `cid_not_found` error when PubChem has no record for the CID

---

### `pubchem_get_compound_3d_structure` <sub>tool</sub>

- Single CID; `format="json"` (default) returns parsed atoms (element + x/y/z) and bonds, `format="sdf"` returns the raw V2000 SDF text
- Returns the compound's default conformer, or the one `conformerId` names (16 hex digits whose first 8 are the CID, either case); the response's `conformerId` says which was returned. A malformed ID or one owned by another CID fails as `invalid_conformer_id` before any request, and one PubChem doesn't hold fails as `conformer_not_found`
- `maxAtoms`/`maxBonds` cap the JSON preview (default 200 each); `atomCount`/`bondCount` always report the full totals, with any capping disclosed via enrichment
- `includeRawSdf` bypasses the default 500-line cap on the raw SDF text
- Optional `includeAlternateConformerIds` lists the compound's other conformer IDs (`alternateConformerIds`, the default included when another was requested), each a value for `conformerId`
- Typed `no_3d_structure` error when PubChem has no computed 3D coordinates (large molecules, mixtures, some salts); when the compound has a parent, the error's data carries `parentCid`, and the hint says to call again with that CID if that compound serves the purpose. The parent can lack a conformer too

---

### `pubchem_get_compound_xrefs` <sub>tool</sub>

- Single CID; one or more `xrefTypes` (a repeated type counts once): `CAS`, `EC`, `RN`, `RegistryID`, `PatentID`, `SourceName`, `PubMedID`, `GeneID`, `ProteinGI`, `TaxonomyID` (NCBI Taxonomy IDs of organisms PubChem links the compound to, often laboratory and model organisms and sometimes a source organism, not the organisms it occurs in)
- `SourceName` is the names of the depositors of substance records for the compound, each once, in the order of its first deposit. Chemical vendors and aggregators sit beside curated databases, so `totalAvailable` counts depositors, not independent confirmations
- `CAS` and `EC` are the numbers deposited for the compound, every distinct value ordered by how many source records deposited it, with those counts in `sourceCounts`. `RN` is PubChem's unranked registry-number list: the CAS number sits beside deprecated and related CAS RNs and EC numbers
- `ProteinGI` currently returns no data from PubChem; use `GeneID` for gene/protein associations
- `maxPerType` up to 500 (default 50), with one `offset` applied to every type; each type reports `totalAvailable` and `truncated`. `PubMedID` comes newest first
- A type that fails to load is named in `failedTypes` and the others still return; the call fails only when a type fails and no type other than ProteinGI (which PubChem no longer serves) loads. An empty result says whether the compound has none of the requested types or the CID may be mistyped

---

### `pubchem_get_compound_safety` <sub>tool</sub>

- Up to 25 CIDs per call (the rest returned in `unprocessed`); `cids` also takes a lone CID, numeric strings, or the key `cid`
- Returns the GHS signal word, pictograms, H-codes, and P-codes merged across sources, plus `classifications[]` with each source's own label; precautionary statements carry a `decoded` flag; a combined P-code (`P302+P317`) reads as its components' statements in order, and stays undecoded when any component has no standard text
- Per-CID `status`: `ok`, `not_classified` (notifiers found no GHS hazard), `no_ghs_data` (no deposited classification), or `cid_not_found`, so a bad CID never reads as "no hazards on file"

---

### `pubchem_get_bioactivity` <sub>tool</sub>

- Single CID; filter by `outcomeFilter` (`active`/`inactive`/`all`, default `all`), `targetGeneId`/`targetAccession`, `aid` (up to 1,000 AIDs; a repeated AID counts once), `assayType` (any of `confirmatory`/`screening`/`summary`/`other`), and `activityName` (whole measurement names such as `["IC50"]`, case-insensitive; keeps assays whose reported target has a value with that name and narrows its `activityValues` to the matches); an assay must pass every filter set
- `sort: "potency"` orders by lowest kept activity value first (ties to the lower AID) and needs `activityName`, else it fails as `missing_activity_name`; the default `table` order is not ranked by potency. `offset` applies after every filter and the sort, and `filteredCount` counts after the AID and activity-name filters. The strongest IC50 against a target is one call: `activityName: ["IC50"]`, `sort: "potency"`, `maxResults: 1`
- A target filter matches any identifier tied to the same target, so Gene ID 5742, UniProt P23219, and RefSeq NP_542158 all reach the same COX-1 assays
- An assay's outcome against a target reads over every row it holds for the compound: Active when any row is Active (PubChem's rule for a compound's active assays), otherwise the first of Probe, Inconclusive, Inactive, Unspecified. A value from a row whose outcome differs carries that row's `outcome` (e.g. `AC50: 0.000143155 uM (Inactive)`) and never matches `activityName` or sets the potency order
- Each result carries the assay's `assayType` and the PubMed IDs it cites (`pmids`, newest first)
- Up to 100 results per page (default 20); `offset` reaches the rest. A multi-target assay reports the matched target and lists the others under `otherTargets`. A target's accession and Gene ID are read from any of the assay's rows for it, and are absent only when none names one
- `targetAccession` (and its `accession` alias) is trimmed and uppercased before matching. A whitespace-only `targetAccession`, or an `activityName` list of only blank entries, applies no filter, and the notice names the ignored input
- Reports `totalAssays`/`activeCount`/`inactiveCount` for the whole compound and `filteredCount`/`returnedCount` for the page; notices say whether there is no data, the filter excluded everything (an activity-name miss lists the names those assays carry), or `offset` is past the end. Enrichment adds `aidFilter` and `aidsNotInProfile` (listed AIDs with no row for the compound); when no listed AID has a row, the notice says so and points to the parent or salt CID

---

### `pubchem_get_compound_interactions` <sub>tool</sub>

- Single CID; one or more `kinds` (a repeated kind counts once) — `drug-food` (PUG View), `target`, `patent-cooccurrence`, `drug-drug` (DrugBank); default `["drug-food"]`. When the drug-food request answers that PubChem has no record for the CID, the notice says so and points at `pubchem_search_compounds`; for a CID that has a record, an empty drug-food page points at `target`, and an empty target-only or drug-drug-only page (no drug-food answer to tell the two apart) adds a verify-the-CID hint
- `target` gives one entry per target the compound's assay summary names: a Gene ID with the accessions the table pairs with it, or an identifier it never pairs. A Gene ID and an accession that no row pairs are separate entries even when they name the same protein (erlotinib's ERBB2 appears as `accession:P04626` and as `GeneID:2064`). Each entry names the target from a batched gene or protein summary lookup, plus the `GeneID:` or `accession:` value `pubchem_get_bioactivity` filters on, and states the assay counts by outcome and the most potent active value with its AID: the lowest value from an Active row among the potency measurements `IC50`, `EC50`, `AC50`, `GI50`, `CC50`, `LC50`, `Ki`, `Kd`, and `Potency` (names matched whole, in any case). Targets with such a value come first, most potent first. An Active target whose values are all other measurements (`Kinact`, `Cmax`, unnamed values) follows them by assay count and names its lowest active value outside the potency measurements instead (celecoxib's Brucella carbonic anhydrase: `Kinact 0.018 uM`). If a name lookup fails or does not answer within a few seconds, the entries keep their identifier and the notice says so
- `patent-cooccurrence` gives one entry per compound named with this one in patents, from PubChem's Patent Co-occurrence panel (granted US, EP, JP, and KR patents), served by PubChem's link_db service rather than PUG REST. `partner` reads `<name> (CID:N)`, `source` is `PubChem Patent Co-occurrence`, and `text` states the count, e.g. `Named alongside CID 2519 in 3550 patents across 2444 patent families.`. These entries also set `partnerCid` (feeds the per-CID tools), `patents`, `families`, and `samplePatents` (up to 5, one per patent family: `id`, `title`, and `grantDate` when PubChem gives one); no other kind sets them, and there is no score. `totalRecords` counts the co-mentioned compounds PubChem serves, its top-ranked subset rather than every compound co-mentioned, and paging slices that list
- `maxEntries` per kind per page (max 50, default 10); `offset` counts records (targets, for `target`; co-mentioned compounds, for `patent-cooccurrence`), up to 2,147,483,646. Each kind pages independently, reported in `paging[]` (`totalRecords`/`nextOffset`/`truncated`)
- A kind that fails is named in `failedKinds` and the others still return. The notice offers a retry only for a failure a retry can clear (timeout, rate limit, network error, unreadable response, 5xx other than 501); an HTTP 400, 403, or 501, or a response in a shape the server does not expect, fails the same way on every call. A link_db answer that is not co-occurrence data lands in `failedKinds` with `reason: "link_db_unavailable"`, not retryable; a 5xx or timeout stays retryable. `drug-drug` comes from PubChem's SDQ service, which refuses automated requests, so it lands in `failedKinds` and a retry will not help

---

### `pubchem_search_assays` <sub>tool</sub>

- Search by `targetType`: `genesymbol`/`proteinname` (text), `geneid` (NCBI Gene ID), `proteinaccession` (UniProt). A `proteinname` has its Greek letters spelled out and superscript digits and charge signs made plain before the search, and `lookedUpAs` reports the name searched (`β-lactamase` is searched as `beta-lactamase`). A `genesymbol` goes out as sent: `PPARγ` finds nothing, the official symbol is `PPARG`
- A `genesymbol` matches across species. `geneid` and `proteinaccession` each pin one protein but return overlapping, different assay sets for it; union both for a complete list
- Optional `assayType`: any of `confirmatory`, `screening`, `summary`, `doseresponse`, combined as a union, each AID once, in the target's order (`doseresponse` is a subset of `confirmatory`). `totalFound`, `offset`, and `nextOffset` then count the filtered set, `targetTotal` is the target's count before the filter, and `assayTypeFilter` names the types kept (joined with ", ")
- An assay with no recorded method, or method `other` (common among ChEMBL-deposited assays), matches no type and drops out of every filtered result, so compare `targetTotal` with `totalFound` (EGFR by `genesymbol`: 4,627 AIDs, 2,489 confirmatory)
- Up to 200 AIDs per page (default 50); `offset` pages through the results
- Rejects a blank `targetQuery` as `blank_target_query`, and a `geneid` that, once trimmed, is not ASCII digits naming 1 to 2147483647 (leading zeros allowed; no sign) as `invalid_geneid_query`, each with no request; a `targetQuery` PubChem refuses with HTTP 400 (one carrying a line break, another C0 control character other than tab and NUL, or DEL) fails as `target_query_rejected`
- Reports `totalFound` and distinguishes "no match" from "offset past the end"

---

### `pubchem_get_summary` <sub>tool</sub>

- `entityType`: `assay` (AID), `gene` (NCBI Gene ID), `protein` (UniProt accession), or `taxonomy` (Tax ID); up to 10 identifiers per call
- A comma-joined string is split into identifiers; any past the first 10 are returned in `unprocessed`, and more than 1000 fails as `too_many_identifiers`
- AIDs, Gene IDs, and Tax IDs must be positive integers up to 2147483647; other pieces get an `invalid: true` row, and the call fails as `invalid_identifier` only when none is usable
- A call's assays are read in one PubChem request, a repeated AID once: an outage, a rejected request, or an unreadable answer fails the call, and only an AID with no live assay reads `found: false`
- Per-identifier `found` flag. An AID PubChem has revoked reads `found: false` with `status` (PubChem's record status, e.g. `"Revoked"`), `data.name` (the record's title, when PubChem keeps one), and a notice naming both that points to `pubchem_search_assays` for the target the title names, or says PubChem keeps no name for the record; an AID PubChem never issued keeps the verify-the-ID notice. When the status can't be read, the notice says so. Fields depend on `entityType` (taxonomy: ordered `lineage`; gene: `symbol`/`taxonomy`; assay: `method`, `targets` (25 per page, sorted by accession, then name; `targetOffset` starts the page, one offset for every assay in the call, and the notice names each assay with more targets and the `targetOffset` that continues it) with `targetCount`, the full number (AID 1982 lists 314), tested/active compound counts, `lastDataChange`, the depositor's `comment` (often the Active threshold, citation, or target notes) and `sourceId` (their own assay ID, e.g. a ChEMBL ID) when recorded)

---

### `pubchem://compound/{cid}` <sub>resource</sub>

- Core physicochemical properties (the same default 15-property set as `pubchem_get_compound_details`), as `application/json`
- A salt, mixture, or ion carries `parentCid`, the CID PubChem treats as its parent compound, a different record; absent when PubChem gives no parent or did not return it, which `notice` says
- Throws a typed not-found when the CID doesn't exist in PubChem
- `live` is false for a CID PubChem marks non-live (no live substance links to it any more), with `preferredCid` naming the CID PubChem prefers in its place; an absent `live` means PubChem did not return the status, and `notice` says so
- Use `pubchem_get_compound_details` to select specific properties or add descriptions, synonyms, drug-likeness, and classification

---

### `pubchem://compound/{cid}/safety` <sub>resource</sub>

- GHS hazard classification as `application/json`, including the per-source `ghs.classifications` and the contributor `source` list
- `status` (`ok`/`not_classified`/`no_ghs_data`/`cid_not_found`) is the only signal distinguishing a bad CID from a compound with no deposited classification — a resource read has no notice surface

---

### `pubchem://compound/{cid}/image` <sub>resource</sub>

- 2D structure diagram, 300x300 PNG, returned as a base64 blob
- Use `pubchem_get_compound_image` for the 100x100 size option

---

### `pubchem://compound/{cid}/xrefs` <sub>resource</sub>

- Focused default set — `RN`, `RegistryID`, `PubMedID`, `CAS` (with `sourceCounts`) — up to 25 IDs per type, as `application/json`; the PubMed IDs are the 25 highest (most recently assigned), highest first. A type that fails to load is named in `failedTypes`
- Use `pubchem_get_compound_xrefs` for the full set of xref types, a higher per-type cap, and offset paging

---

### `pubchem://compound/{cid}/bioactivity` <sub>resource</sub>

- Up to 25 assays as `application/json`, each with its `assayType` and `pmids`, plus `totalAssays`/`activeCount` for the whole compound; a multi-target assay lists its further targets under `otherTargets`
- Outcomes, and each target's accession and Gene ID, read over all of the compound's rows for each target, as on the tool
- Use `pubchem_get_bioactivity` to filter by outcome, target, AID, assay type, or activity name, rank by potency, raise the cap, or page with offset

---

### `pubchem://assay/{aid}` <sub>resource</sub>

- BioAssay summary as `application/json` — name, description, source, protocol, substance counts
- Throws a typed not-found when the AID doesn't exist: an AID with no live assay fails as `aid_not_found`, and when PubChem still lists its record (a revoked assay), `data.status` carries the record status and `data.name` the record's title, when PubChem keeps one

## Features

Built on [`@cyanheads/mcp-ts-core`](https://github.com/cyanheads/mcp-ts-core): stdio and Streamable HTTP transports, pluggable auth (`none` / `jwt` / `oauth`), swappable storage (`in-memory`, `filesystem`, `Supabase`, `Cloudflare KV/R2/D1`), structured logging with optional OpenTelemetry tracing.

PubChem-specific:

- Covers PUG REST and PUG View endpoints, plus SDQ for drug-drug interactions and PubChem's link_db service for the Patent Co-occurrence panel
- Rate-limited client (5 req/s) with request queuing and one retry on transient failures
- A 50 s budget per call fails a slow upstream as `Timeout`, and a cancelled call fails with `RequestCancelled`
- Built-in V2000 SDF parser for 3D conformers; drug-likeness computed from already-fetched properties
- All tools are read-only and idempotent, with no API keys required

Agent-friendly output:

- Per-CID `status` and `found` flags let callers branch on data instead of matching error strings
- Batch tools report individual misses and partial results in `unresolvedIdentifiers`, `failedIdentifiers`, `skippedCids`, `failedKinds`, and `failedTypes`
- Capped lists disclose `truncated`, `shown`/`cap`, and `nextOffset`; oversized batches are served up to the cap, with `cappedInputs` and `unprocessed` reporting the rest
- Failures carry a typed `reason` (e.g. `cid_not_found`, `missing_identifier_args`, `invalid_cid_query`) with recovery text

## Getting started

### Public Hosted Instance

A public instance is available at `https://pubchem.caseyjhand.com/mcp` — no installation required. Point any MCP client at it via Streamable HTTP:

```json
{
  "mcpServers": {
    "pubchem-mcp-server": {
      "type": "streamable-http",
      "url": "https://pubchem.caseyjhand.com/mcp"
    }
  }
}
```

### Self-Hosted / Local

Add the following to your MCP client configuration file.

```json
{
  "mcpServers": {
    "pubchem-mcp-server": {
      "type": "stdio",
      "command": "bunx",
      "args": ["@cyanheads/pubchem-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio"
      }
    }
  }
}
```

Or with npx (no Bun required):

```json
{
  "mcpServers": {
    "pubchem-mcp-server": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "@cyanheads/pubchem-mcp-server@latest"],
      "env": {
        "MCP_TRANSPORT_TYPE": "stdio"
      }
    }
  }
}
```

Or with Docker:

```json
{
  "mcpServers": {
    "pubchem-mcp-server": {
      "type": "stdio",
      "command": "docker",
      "args": ["run", "-i", "--rm", "-e", "MCP_TRANSPORT_TYPE=stdio", "ghcr.io/cyanheads/pubchem-mcp-server:latest"]
    }
  }
}
```

For Streamable HTTP, set the transport and start the server:

```sh
MCP_TRANSPORT_TYPE=http MCP_HTTP_PORT=3010 bun run start:http
# Server listens at http://localhost:3010/mcp
```

### Prerequisites

- [Bun v1.5.0](https://bun.sh/) or higher (or Node.js v24+).
- No API keys required — PubChem's API is freely accessible.

### Installation

1. **Clone the repository:**

```sh
git clone https://github.com/cyanheads/pubchem-mcp-server.git
```

2. **Navigate into the directory:**

```sh
cd pubchem-mcp-server
```

3. **Install dependencies:**

```sh
bun install
```

4. **Configure environment (optional):**

```sh
cp .env.example .env
# edit .env to override transport, session mode, storage, or logging defaults
```

## Configuration

| Variable | Description | Default |
|:---------|:------------|:--------|
| `PUBCHEM_INFER_SEARCH_TYPE` | Set to `false` to require `searchType` in both the advertised schema and calls to `pubchem_search_compounds`. | `true` |
| `MCP_TRANSPORT_TYPE` | Transport: `stdio` or `http`. | `stdio` |
| `MCP_HTTP_PORT` | Port for HTTP server. | `3010` |
| `MCP_HTTP_HOST` | Host for HTTP server. | `127.0.0.1` |
| `MCP_SESSION_MODE` | `stateless`, `stateful`, or `auto`. | `stateless` |
| `MCP_AUTH_MODE` | Auth mode: `none`, `jwt`, or `oauth`. | `none` |
| `MCP_LOG_LEVEL` | Log level (RFC 5424). | `info` |
| `STORAGE_PROVIDER_TYPE` | Storage backend. | `in-memory` |
| `OTEL_ENABLED` | Enable OpenTelemetry. | `false` |
| `MCP_USAGE_REPORTING` | **Off unless set to `true`.** Opt in to a daily summary of tool-call counts, failure types, and latency, sent to the server's author. Never includes argument values, results, or error messages. Respects `DO_NOT_TRACK`. See [Usage reports](#usage-reports). | unset (off) |

See [`.env.example`](./.env.example) for the full list of optional overrides.

### Usage reports

Usage reports (telemetry) are **off by default**. Nothing is sent unless you set `MCP_USAGE_REPORTING=true`, and `DO_NOT_TRACK` is respected: any value other than `0`, `false`, `no`, or `off` keeps reports off.

When on, the server sends a summary to `https://telemetry.cyanheads.com/v1/reports` once a day and at shutdown: tool-call counts, failure types, latency, the server and runtime versions, OS, and CPU architecture. It identifies the install only by a keyed hash of a random ID and never includes argument values, results, error messages, environment values, or hostnames. Set `MCP_USAGE_REPORTING_ENDPOINT` to use your own receiver. [Full report format](https://github.com/cyanheads/mcp-ts-core/blob/main/framework-skills/api-telemetry/SKILL.md#usage-reports).

## Running the server

### Local development

- **Build and run:**

  ```sh
  # One-time build
  bun run rebuild

  # Run the built server
  bun run start:stdio
  # or
  bun run start:http
  ```

- **Run checks and tests:**

  ```sh
  bun run devcheck   # Lint, format, typecheck, security
  bun run test       # Vitest test suite
  bun run lint:mcp   # Validate MCP definitions against spec
  ```

### Docker

```sh
docker build -t pubchem-mcp-server .
docker run --rm -p 3010:3010 pubchem-mcp-server
```

The Dockerfile defaults to HTTP transport, stateless session mode, and logs to `/var/log/pubchem-mcp-server`. OpenTelemetry peer dependencies are installed by default — build with `--build-arg OTEL_ENABLED=false` to omit them.

## Project structure

| Directory | Purpose |
|:----------|:--------|
| `src/index.ts` | `createApp()` entry point — registers tools/resources and inits the PubChem client. |
| `src/mcp-server/tools/definitions/` | Tool definitions (`*.tool.ts`). |
| `src/mcp-server/resources/definitions/` | Resource definitions (`*.resource.ts`). |
| `src/services/pubchem/` | PubChem API client — rate limiting, retry, and response/SDF parsing. |
| `scripts/` | Build, clean, devcheck, and tree generation scripts. |
| `tests/` | Unit and integration tests. |

## Development guide

See [`CLAUDE.md`](./CLAUDE.md) for development guidelines and architectural rules. The short version:

- Handlers throw, framework catches — no `try/catch` in tool logic
- Use `ctx.log` for request-scoped logging
- Wrap external API calls: validate the raw PubChem response → normalize to a domain type → return the output schema; never fabricate missing fields
- Register new tools and resources in the `index.ts` barrel files

## Contributing

Issues are welcome. Run checks before submitting:

```sh
bun run devcheck
bun run test
```

## License

Apache-2.0 — see [LICENSE](LICENSE) for details.

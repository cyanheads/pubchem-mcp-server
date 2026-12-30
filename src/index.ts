#!/usr/bin/env node
/**
 * @fileoverview PubChem MCP server entry point. Provides read-only access to
 * PubChem's chemical information database via PUG REST and PUG View APIs.
 * @module index
 */

import { createApp } from '@cyanheads/mcp-ts-core';
import { inputHandling } from './input-handling.js';
import { allResourceDefinitions } from './mcp-server/resources/definitions/index.js';
import { allToolDefinitions } from './mcp-server/tools/definitions/index.js';
import { initPubChemClient } from './services/pubchem/pubchem-client.js';

await createApp({
  name: 'pubchem-mcp-server',
  title: 'pubchem-mcp-server',
  /** No tool gates on `ctx.requestInput`, so nothing here needs a session to survive
   * between round trips. Declared in code rather than left to `MCP_SESSION_MODE` so a
   * deployment that never sets the variable still serves statelessly. */
  sessionMode: 'stateless',
  input: inputHandling,
  tools: allToolDefinitions,
  resources: allResourceDefinitions,
  skills: 'skills',
  usageReporting: { endpoint: 'https://telemetry.cyanheads.com/v1/reports' },
  instructions:
    'Use the pubchem_* tools to query PubChem\'s chemical database. Compounds are addressed by CID, assays by AID. Most flows start at `pubchem_search_compounds` (name, CAS number, SMILES, InChI, InChIKey, formula, substructure, superstructure, 2D similarity, an accurate mass or molecular weight range, or an assay\'s compounds by AID → CIDs), then call per-CID tools for details, safety, image, cross-references, bioactivity, interactions (drug-food, `kinds: ["target"]` for the targets its assays name, or `kinds: ["patent-cooccurrence"]` for the compounds named with it in patents), or 3D structure. To find assays for a biological target, chain `pubchem_search_assays` (gene/protein → AIDs; `assayType` keeps only confirmatory, screening, summary, or dose-response assays, splitting a target\'s assays by type) into `pubchem_get_summary` (`entityType: assay`) for each AID\'s method, targets (25 per page; `targetOffset` reads a longer list), and compound counts, then list an assay\'s active compounds with `pubchem_search_compounds` (`searchType: assay`, `aid`); to see which targets a compound is active against, call `pubchem_get_compound_interactions` with `kinds: ["target"]`; to check one target, call `pubchem_get_bioactivity` with a `cid` plus `targetGeneId`/`targetAccession`. `pubchem_get_summary` covers assay/gene/protein/taxonomy entity lookups. Compound and assay records are also exposed as URI-addressable resources (e.g. `pubchem://compound/{cid}`, `pubchem://assay/{aid}`).',
  landing: {
    tagline:
      'Search PubChem for chemical compounds, properties, safety, bioactivity, and cross-references.',
    repoRoot: 'https://github.com/cyanheads/pubchem-mcp-server',
    links: [
      { label: 'PubChem', href: 'https://pubchem.ncbi.nlm.nih.gov/', external: true },
      {
        label: 'PUG REST docs',
        href: 'https://pubchem.ncbi.nlm.nih.gov/docs/pug-rest',
        external: true,
      },
      {
        label: 'PUG View docs',
        href: 'https://pubchem.ncbi.nlm.nih.gov/docs/pug-view',
        external: true,
      },
    ],
  },
  setup() {
    initPubChemClient();
  },
});

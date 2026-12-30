# pubchem-mcp-server - Directory Structure

Generated on: 2026-12-30 07:23:54

```text
pubchem-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.10.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   ├── 0.9.x/
│   └── template.md
├── claude-plans/
├── docs/
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   ├── split-changelog.ts
│   └── tree.ts
├── skills/
│   └── pubchem-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── assay.resource.ts
│   │   │       ├── compound-bioactivity.resource.ts
│   │   │       ├── compound-image.resource.ts
│   │   │       ├── compound-safety.resource.ts
│   │   │       ├── compound-xrefs.resource.ts
│   │   │       ├── compound.resource.ts
│   │   │       └── index.ts
│   │   └── tools/
│   │       └── definitions/
│   │           ├── get-bioactivity.tool.ts
│   │           ├── get-compound-3d-structure.tool.ts
│   │           ├── get-compound-details.tool.ts
│   │           ├── get-compound-image.tool.ts
│   │           ├── get-compound-interactions.tool.ts
│   │           ├── get-compound-safety.tool.ts
│   │           ├── get-compound-xrefs.tool.ts
│   │           ├── get-summary.tool.ts
│   │           ├── identifier-case.ts
│   │           ├── index.ts
│   │           ├── input-caps.ts
│   │           ├── name-spelling.ts
│   │           ├── printed-ion.ts
│   │           ├── property-names.ts
│   │           ├── resolve-identifiers.ts
│   │           ├── search-assays.tool.ts
│   │           ├── search-by-plain-name.ts
│   │           ├── search-compounds.tool.ts
│   │           └── untrusted-text.ts
│   ├── services/
│   │   └── pubchem/
│   │       ├── compound-status.ts
│   │       ├── fingerprint.ts
│   │       ├── parent-compound.ts
│   │       ├── patent-cooccurrence.ts
│   │       ├── pubchem-client.ts
│   │       ├── sdf-parser.ts
│   │       ├── target-rollup.ts
│   │       ├── ttl-cache.ts
│   │       ├── types.ts
│   │       ├── unless-failed.ts
│   │       └── xref-lookup.ts
│   ├── index.ts
│   └── input-handling.ts
├── tests/
│   ├── fixtures/
│   │   ├── assay-summaries-comment.json
│   │   ├── assay-summaries.json
│   │   ├── assay-target-orders.json
│   │   ├── assaysummary-176870-targets.json
│   │   ├── assaysummary-2244-cox.json
│   │   ├── assaysummary-2662-cox2.json
│   │   ├── assaysummary-2662-pgr-ar.json
│   │   ├── fastsimilarity-2244-t75.json
│   │   ├── fingerprint2d-2244-t75.json
│   │   ├── fingerprint2d-novel-smiles-hits.json
│   │   ├── ghs-135398658.json
│   │   ├── ghs-2244.json
│   │   ├── ghs-241.json
│   │   ├── ghs-5743.json
│   │   ├── ghs-5793.json
│   │   ├── ghs-702.json
│   │   ├── ghs-8929.json
│   │   ├── ghs-toplevel-baseline.json
│   │   ├── linkdb-2519-patent-chemical.json
│   │   ├── pug-rest-xrefs-2244.json
│   │   ├── pug-view-atc.json
│   │   ├── pug-view-bioassay-status-1000.json
│   │   ├── pug-view-bioassay-status-369.json
│   │   ├── pug-view-cas-ec.json
│   │   ├── pug-view-mesh.json
│   │   ├── pug-view-parent-compound.json
│   │   ├── sdf-2244-conformer-000008C40000000B.sdf
│   │   └── sdf-2244-default.sdf
│   ├── helpers/
│   │   ├── commonmark.ts
│   │   ├── fake-timer-fetch.ts
│   │   ├── fixtures.ts
│   │   ├── pubchem-parent.ts
│   │   ├── pubchem-status.ts
│   │   ├── read-back.ts
│   │   └── run-tool-contract.ts
│   ├── mcp-server/
│   │   ├── resources/
│   │   │   └── definitions/
│   │   │       ├── assay.resource.test.ts
│   │   │       ├── compound-bioactivity.resource.test.ts
│   │   │       ├── compound-image.resource.test.ts
│   │   │       ├── compound-safety.resource.test.ts
│   │   │       ├── compound-xrefs.resource.test.ts
│   │   │       ├── compound.resource.test.ts
│   │   │       └── resource-cancellation.test.ts
│   │   └── tools/
│   │       └── definitions/
│   │           ├── blank-filters.test.ts
│   │           ├── charge-spelling.tool.test.ts
│   │           ├── get-bioactivity-extended.tool.test.ts
│   │           ├── get-bioactivity.tool.test.ts
│   │           ├── get-compound-3d-structure.tool.test.ts
│   │           ├── get-compound-details-extended.tool.test.ts
│   │           ├── get-compound-details.tool.test.ts
│   │           ├── get-compound-image.tool.test.ts
│   │           ├── get-compound-interactions-extended.tool.test.ts
│   │           ├── get-compound-interactions.tool.test.ts
│   │           ├── get-compound-safety-extended.tool.test.ts
│   │           ├── get-compound-safety.tool.test.ts
│   │           ├── get-compound-xrefs-extended.tool.test.ts
│   │           ├── get-compound-xrefs.tool.test.ts
│   │           ├── get-summary-contract.tool.test.ts
│   │           ├── get-summary-extended.tool.test.ts
│   │           ├── get-summary.tool.test.ts
│   │           ├── identifier-case.test.ts
│   │           ├── input-caps.test.ts
│   │           ├── name-spelling.test.ts
│   │           ├── property-names.test.ts
│   │           ├── search-assays-extended.tool.test.ts
│   │           ├── search-assays.tool.test.ts
│   │           ├── search-compounds-contract.tool.test.ts
│   │           ├── search-compounds-extended.tool.test.ts
│   │           ├── search-compounds-identifier-batch.tool.test.ts
│   │           ├── search-compounds-routing.test.ts
│   │           ├── search-compounds.tool.test.ts
│   │           ├── tool-cancellation.test.ts
│   │           ├── tool-input-schemas.test.ts
│   │           └── untrusted-text.test.ts
│   └── services/
│       └── pubchem/
│           ├── fingerprint.test.ts
│           ├── parent-compound.test.ts
│           ├── pubchem-client-assay-status.test.ts
│           ├── pubchem-client-assay-types.test.ts
│           ├── pubchem-client-cancellation.test.ts
│           ├── pubchem-client-extended.test.ts
│           ├── pubchem-client-http-status.test.ts
│           ├── pubchem-client-interactions.test.ts
│           ├── pubchem-client-liveness.test.ts
│           ├── pubchem-client.test.ts
│           ├── sdf-parser.test.ts
│           ├── target-rollup.test.ts
│           ├── ttl-cache.test.ts
│           └── xref-lookup.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._

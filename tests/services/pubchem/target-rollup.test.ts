/**
 * @fileoverview Tests for the per-target rollup of a compound's assay summary (#78): grouping,
 * outcome counts, the most potent Active value among the potency measurements (#103), ordering,
 * and the identifier each target is named by — on erlotinib's real table and on constructed edge
 * cases.
 * @module tests/services/pubchem/target-rollup
 */

import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PubChemClient } from '@/services/pubchem/pubchem-client.js';
import {
  identifierLabel,
  POTENCY_MEASUREMENTS,
  rollUpTargets,
  type TargetRollup,
  targetStatement,
} from '@/services/pubchem/target-rollup.js';
import type { ActivityValue, AssaySummary, BioactivityRow } from '@/services/pubchem/types.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

/** Erlotinib's assay summary, trimmed to its target-bearing rows and the parser's columns. */
async function erlotinib(): Promise<TargetRollup[]> {
  const table = readFileSync(
    new URL('../../fixtures/assaysummary-176870-targets.json', import.meta.url),
    'utf8',
  );
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = new URL(String(input));
    if (url.hostname !== 'pubchem.ncbi.nlm.nih.gov') throw new Error(`unmocked ${url.host}`);
    return new Response(table, { status: 200 });
  });
  return rollUpTargets(await new PubChemClient().getAssaySummary(176870));
}

const row = (
  aid: number,
  outcome: string,
  target: Partial<BioactivityRow> = {},
): BioactivityRow => ({
  aid,
  assayName: '',
  outcome,
  activityValues: [],
  ...target,
});

describe('rollUpTargets on erlotinib (CID 176870)', () => {
  it('counts one target per identifier group or unpaired identifier, 161 of them Active', async () => {
    const targets = await erlotinib();

    expect(targets).toHaveLength(738);
    expect(targets.filter((t) => t.outcomes.has('Active'))).toHaveLength(161);
  });

  it('leads with the EGFR group, matching get_bioactivity’s counts for GeneID 1956', async () => {
    const [first] = await erlotinib();

    expect(first?.identifier).toEqual({ kind: 'gene', geneId: 1956 });
    expect(targetStatement(first as TargetRollup)).toBe(
      'Active in 253 of 351 assays (Inactive 1, Inconclusive 4, Unspecified 93); most potent active: IC50 0.000029 uM (AID 1956454)',
    );
  });

  it('names a multi-species group by its shared accession, never by one strain gene', async () => {
    const targets = await erlotinib();
    const fixJ = targets.find((t) => identifierLabel(t.identifier) === 'accession:WP_006493245');

    expect(fixJ?.groupGeneIdCount).toBe(18);
    expect(targetStatement(fixJ as TargetRollup)).toBe('Active in 0 of 1 assay (Inactive 1)');
    // None of the group's 18 Gene IDs gets an entry of its own.
    for (const id of [98105341, 93191434, 45095325]) {
      expect(targets.some((t) => identifierLabel(t.identifier) === `GeneID:${id}`)).toBe(false);
    }
  });

  it('names a gene-and-readthrough group by the accession in most of its assays', async () => {
    const targets = await erlotinib();
    const tnni3k = targets.find((t) => identifierLabel(t.identifier) === 'accession:Q59H18');

    // Q59H18 is in AIDs 435200 and 625097; NP_057062, the group's other accession, in 1433 only.
    // AID 1433's unnamed 0.57 comes first in the table and ties the Kd; an unnamed value never
    // counts as a potency, so the Kd of the first AID that reports it stands.
    expect(tnni3k?.groupGeneIdCount).toBe(2);
    expect(targetStatement(tnni3k as TargetRollup)).toBe(
      'Active in 3 of 3 assays; most potent active: Kd 0.57 uM (AID 435200)',
    );
    expect(targets.some((t) => identifierLabel(t.identifier) === 'accession:NP_057062')).toBe(
      false,
    );
  });

  it('ranks only potency measurements, and puts every target without one after those with one', async () => {
    const targets = await erlotinib();
    const potencyKeys = new Set(POTENCY_MEASUREMENTS.map((n) => n.toLowerCase()));

    // AID 1433 deposits 64 unnamed Active values against named targets; none sets a rank.
    for (const t of targets) {
      if (t.bestActive)
        expect(potencyKeys.has(t.bestActive.value.name?.toLowerCase() ?? '')).toBe(true);
    }
    const lastWithPotency = targets.findLastIndex((t) => t.bestActive);
    const firstWithout = targets.findIndex((t) => !t.bestActive);
    expect(lastWithPotency).toBeLessThan(firstWithout);
    // A target whose Active values are all outside the list names its lowest one instead.
    expect(
      targets.filter((t) => targetStatement(t).includes('outside the potency measurements')),
    ).not.toHaveLength(0);
  });
});

describe('rollUpTargets ordering and statements', () => {
  const summary = (rows: BioactivityRow[], targetGroups: AssaySummary['targetGroups'] = []) => ({
    rows,
    targetGroups,
  });

  it('orders Active-with-value by value, then Active without one, then by assay count and label', () => {
    const targets = rollUpTargets(
      summary([
        row(1, 'Inactive', { targetGeneId: 30 }),
        row(2, 'Inactive', { targetGeneId: 20 }),
        row(3, 'Inactive', { targetGeneId: 20 }),
        row(4, 'Active', { targetGeneId: 40 }),
        row(5, 'Active', {
          targetAccession: 'Q1',
          activityValues: [{ name: 'Ki', value: 9, unit: 'uM' }],
        }),
        row(6, 'Active', {
          targetGeneId: 50,
          activityValues: [
            { name: 'IC50', value: 2, unit: 'uM' },
            { name: 'Kd', value: 0.1, unit: 'uM' },
          ],
        }),
        row(7, 'Inactive', { targetAccession: 'A9' }),
        row(8, 'Inactive', { targetGeneId: 10 }),
      ]),
    );

    expect(targets.map((t) => identifierLabel(t.identifier))).toEqual([
      'GeneID:50',
      'accession:Q1',
      'GeneID:40',
      'GeneID:20',
      'GeneID:10',
      'GeneID:30',
      'accession:A9',
    ]);
    expect(targetStatement(targets[0] as TargetRollup)).toBe(
      'Active in 1 of 1 assay; most potent active: Kd 0.1 uM (AID 6)',
    );
  });

  it('lists non-Active outcomes in a fixed order, then any other outcome, with a blank one named', () => {
    const [target] = rollUpTargets(
      summary([
        row(1, 'Probe', { targetGeneId: 7 }),
        row(2, 'Unspecified', { targetGeneId: 7 }),
        row(3, '', { targetGeneId: 7 }),
        // A value on a non-Active row never becomes the most potent active.
        row(4, 'Inactive', { targetGeneId: 7, activityValues: [{ value: 0.5 }] }),
        row(5, 'Inconclusive', { targetGeneId: 7 }),
        row(6, 'Active', { targetGeneId: 7, activityValues: [{ value: 3 }] }),
      ]),
    );

    expect(targetStatement(target as TargetRollup)).toBe(
      'Active in 1 of 6 assays (Inactive 1, Inconclusive 1, Unspecified 1, no outcome 1, Probe 1); lowest active value outside the potency measurements: 3 (AID 6)',
    );
  });

  it('counts an AID once per target, joining identifiers through their group', () => {
    const targets = rollUpTargets(
      summary(
        [
          row(1, 'Active', {
            targetAccession: 'P1',
            targetGeneId: 5,
            activityValues: [{ name: 'IC50', value: 4, unit: 'uM' }],
            otherTargets: [{ geneId: 6, outcome: 'Inactive', activityValues: [] }],
          }),
          row(2, 'Inactive', { targetAccession: 'NP_1' }),
          // A second row of AID 1 naming the same group through its other accession.
          row(1, 'Inactive', { targetAccession: 'NP_1' }),
          row(3, 'Unspecified', { targetGeneId: 5 }),
          // An AID with no target is left out.
          row(4, 'Active', { activityValues: [{ value: 0.001 }] }),
        ],
        [{ accessions: ['P1', 'NP_1'], geneIds: [5] }],
      ),
    );

    expect(targets.map((t) => [identifierLabel(t.identifier), targetStatement(t)])).toEqual([
      [
        'GeneID:5',
        'Active in 1 of 3 assays (Inactive 1, Unspecified 1); most potent active: IC50 4 uM (AID 1)',
      ],
      ['GeneID:6', 'Active in 0 of 1 assay (Inactive 1)'],
    ]);
    expect(targets.every((t) => t.groupGeneIdCount === undefined)).toBe(true);
  });

  it('returns no targets for an empty summary', () => {
    expect(rollUpTargets(summary([]))).toEqual([]);
  });

  it('reports the first AID in table order when two Active values tie', () => {
    const [target] = rollUpTargets(
      summary([
        row(3, 'Active', {
          targetGeneId: 9,
          activityValues: [{ name: 'IC50', value: 2, unit: 'uM' }],
        }),
        row(7, 'Active', {
          targetGeneId: 9,
          activityValues: [{ name: 'IC50', value: 2, unit: 'uM' }],
        }),
      ]),
    );

    expect(target?.bestActive?.aid).toBe(3);
  });
});

describe('rollUpTargets ranks by the potency measurements only (#103)', () => {
  const summary = (rows: BioactivityRow[]): AssaySummary => ({ rows, targetGroups: [] });
  const value = (name: string | undefined, v: number, extra: Partial<ActivityValue> = {}) => ({
    ...(name === undefined ? {} : { name }),
    value: v,
    unit: 'uM',
    ...extra,
  });

  it.each([
    'Kinact',
    'Cmax',
    'Cp',
    'Vmax',
    'Km',
    'Solubility',
    'INH',
    'MIC',
    'pIC50',
    'IC25',
    'IC90',
    'ED50',
    'IC50 relative',
    'Active Concentration',
    // Names whose meaning the summary row can't establish: a pKi row can hold a converted Ki
    // concentration (haloperidol AID 63251) that only the AID's own table shows, Kb is a binding
    // constant in some assay types, and K0.5 is a half-saturation constant in enzyme assays.
    'pKi',
    'Kb',
    'K0.5',
    undefined,
  ])(
    'never ranks a target by a %s value, naming it as outside the potency measurements',
    (name) => {
      const targets = rollUpTargets(
        summary([
          row(1, 'Active', { targetGeneId: 10, activityValues: [value(name, 0.001)] }),
          row(2, 'Active', { targetGeneId: 20, activityValues: [value('IC50', 5)] }),
        ]),
      );

      expect(targets.map((t) => identifierLabel(t.identifier))).toEqual(['GeneID:20', 'GeneID:10']);
      expect(targets[1]?.bestActive).toBeUndefined();
      expect(targetStatement(targets[1] as TargetRollup)).toBe(
        `Active in 1 of 1 assay; lowest active value outside the potency measurements: ${name === undefined ? '' : `${name} `}0.001 uM (AID 1)`,
      );
    },
  );

  it.each([
    'IC50',
    'ic50',
    ' IC50 ',
    'EC50',
    'AC50',
    'Ac50',
    'GI50',
    'CC50',
    'LC50',
    'Ki',
    'KI',
    'Kd',
    'kd',
    'Potency',
    'POTENCY',
  ])('ranks by a %s value, whole name in any case, over a lower value outside the list', (name) => {
    const [target] = rollUpTargets(
      summary([
        row(1, 'Active', {
          targetGeneId: 10,
          activityValues: [value('Kinact', 0.0001), value(undefined, -3), value(name, 7)],
        }),
      ]),
    );

    expect(target?.bestActive).toEqual({ aid: 1, value: value(name, 7) });
    expect(targetStatement(target as TargetRollup)).toBe(
      `Active in 1 of 1 assay; most potent active: ${name} 7 uM (AID 1)`,
    );
  });

  it('places a target with only outside values among the Active targets without a value, by assay count and label', () => {
    const targets = rollUpTargets(
      summary([
        row(1, 'Active', { targetGeneId: 40, activityValues: [value('Kinact', 0.001)] }),
        row(2, 'Active', { targetGeneId: 30 }),
        row(3, 'Active', { targetGeneId: 30 }),
        row(4, 'Active', { targetGeneId: 50, activityValues: [value('Cmax', 0.0001)] }),
        row(5, 'Active', { targetGeneId: 60, activityValues: [value('Ki', 50)] }),
        row(6, 'Inactive', { targetGeneId: 70, activityValues: [value('IC50', 0.00001)] }),
        row(7, 'Inactive', { targetGeneId: 70 }),
        row(8, 'Inactive', { targetGeneId: 70 }),
      ]),
    );

    // The Kinact and Cmax targets sit by label, not by value; the two-assay target leads them.
    expect(targets.map((t) => [identifierLabel(t.identifier), targetStatement(t)])).toEqual([
      ['GeneID:60', 'Active in 1 of 1 assay; most potent active: Ki 50 uM (AID 5)'],
      ['GeneID:30', 'Active in 2 of 2 assays'],
      [
        'GeneID:40',
        'Active in 1 of 1 assay; lowest active value outside the potency measurements: Kinact 0.001 uM (AID 1)',
      ],
      [
        'GeneID:50',
        'Active in 1 of 1 assay; lowest active value outside the potency measurements: Cmax 0.0001 uM (AID 4)',
      ],
      ['GeneID:70', 'Active in 0 of 3 assays (Inactive 3)'],
    ]);
  });

  it('skips a value tagged with its own row’s outcome (#107), on the reported target and on otherTargets', () => {
    const targets = rollUpTargets(
      summary([
        row(1, 'Active', {
          targetGeneId: 10,
          activityValues: [value('IC50', 0.001, { outcome: 'Inactive' }), value('IC50', 4)],
          otherTargets: [
            {
              geneId: 20,
              outcome: 'Active',
              activityValues: [
                value('Ki', 0.002, { outcome: 'Inconclusive' }),
                value('Kinact', 0.3),
              ],
            },
            {
              geneId: 30,
              outcome: 'Active',
              activityValues: [value('Kd', 0.003, { outcome: 'Unspecified' })],
            },
          ],
        }),
      ]),
    );

    expect(targets.map((t) => [identifierLabel(t.identifier), targetStatement(t)])).toEqual([
      ['GeneID:10', 'Active in 1 of 1 assay; most potent active: IC50 4 uM (AID 1)'],
      [
        'GeneID:20',
        'Active in 1 of 1 assay; lowest active value outside the potency measurements: Kinact 0.3 uM (AID 1)',
      ],
      ['GeneID:30', 'Active in 1 of 1 assay'],
    ]);
  });
});

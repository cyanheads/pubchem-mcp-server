/**
 * @fileoverview Maps the rows of PubChem's Patent Co-occurrence panel (link_db's
 * `PatentChemicalChemical` links) to interaction entries: one per co-mentioned compound, with
 * its name and CID, the patents and patent families naming both compounds, and PubChem's sample
 * of those families.
 * @module services/pubchem/patent-cooccurrence
 */

import type {
  InteractionEntry,
  PatentChemicalLink,
  PatentFamilySample,
  SamplePatent,
} from './types.js';

/** A non-negative safe integer, or undefined for anything else PubChem sends. */
const count = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

/** A non-empty string, or undefined. */
const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined;

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/** The families of one link's sample that carry both a representative patent and its title. */
function samplePatentsOf(sample: unknown): SamplePatent[] {
  return (Array.isArray(sample) ? sample : []).flatMap((item: unknown): SamplePatent[] => {
    const family = (typeof item === 'object' && item !== null ? item : {}) as PatentFamilySample;
    const id = text(family.RepresentativePatent);
    const title = text(family.RepresentativePatentTitle);
    if (id === undefined || title === undefined) return [];
    const grantDate = text(family.GrantDate);
    return [{ id, title, ...(grantDate !== undefined && { grantDate }) }];
  });
}

/**
 * The entries for a slice of `cid`'s link_db rows, in the panel's order. Every field is checked
 * before use: one PubChem omits or sends in another shape stays absent, and a row naming neither
 * a compound nor a CID yields no entry. The panel's co-occurrence score is left out: its scale
 * is undocumented, and the order already carries the ranking.
 */
export function patentCooccurrenceEntries(cid: number, rows: unknown[]): InteractionEntry[] {
  return rows.flatMap((row): InteractionEntry[] => {
    const link = (typeof row === 'object' && row !== null ? row : {}) as PatentChemicalLink;
    const evidence = link.Evidence?.PatentChemicalChemical;
    const neighborCid = count(link.ID_2?.CID);
    const partnerCid = neighborCid !== undefined && neighborCid > 0 ? neighborCid : undefined;
    const name = text(evidence?.NeighborName);
    if (name === undefined && partnerCid === undefined) return [];

    const patents = count(evidence?.NPatents);
    const families = count(evidence?.NPatentFamilies);
    const counted = [
      patents !== undefined ? plural(patents, 'patent', 'patents') : undefined,
      families !== undefined ? plural(families, 'patent family', 'patent families') : undefined,
    ].filter((part) => part !== undefined);
    const samplePatents = samplePatentsOf(evidence?.PatentFamily);

    return [
      {
        kind: 'patent-cooccurrence',
        partner:
          name === undefined
            ? `CID:${partnerCid}`
            : partnerCid === undefined
              ? name
              : `${name} (CID:${partnerCid})`,
        source: 'PubChem Patent Co-occurrence',
        text:
          counted.length > 0
            ? `Named alongside CID ${cid} in ${counted.join(' across ')}.`
            : `Named alongside CID ${cid} in patents; PubChem states no count.`,
        ...(partnerCid !== undefined && { partnerCid }),
        ...(patents !== undefined && { patents }),
        ...(families !== undefined && { families }),
        ...(samplePatents.length > 0 && { samplePatents }),
      },
    ];
  });
}

/**
 * @fileoverview A fake of PubChem's parent-compound lookup for tests that run the real
 * PubChemClient against a stubbed `fetch`: PUG View's `?heading=Parent+Compound`, answered the way
 * it answered live (2026-12-14). `tests/fixtures/pug-view-parent-compound.json` holds four captured
 * answers; {@link parentRecord} builds one of the same shape for any other CID.
 * @module tests/helpers/pubchem-parent
 */

/** PubChem's answer for a compound with no parent: a 404 that still names a real record. */
export const NO_PARENT = { Fault: { Code: 'PUGVIEW.NotFound', Message: 'No data found' } };

/** The CID a parent-compound lookup asks about, or undefined for any other request. */
export function parentLookupCid(input: Parameters<typeof fetch>[0]): number | undefined {
  const url = new URL(String(input));
  if (url.origin !== 'https://pubchem.ncbi.nlm.nih.gov') return;
  if (url.search !== '?heading=Parent+Compound') return;
  const match = /^\/rest\/pug_view\/data\/compound\/(\d+)\/JSON$/.exec(url.pathname);
  return match ? Number(match[1]) : undefined;
}

/** The CID of each parent-compound lookup among `calls` (a fetch mock's calls), in request
 * order. */
export function parentRequests(calls: ReadonlyArray<Parameters<typeof fetch>>): number[] {
  return calls.flatMap(([input]) => parentLookupCid(input) ?? []);
}

/** The record PUG View returns for `cid` under the Parent Compound heading, its one entry holding
 * `text` ("CID 4091 (Metformin)"). */
export function parentRecord(cid: number, text: string) {
  return {
    Record: {
      RecordType: 'CID',
      RecordNumber: cid,
      Section: [
        {
          TOCHeading: 'Related Records',
          Section: [
            {
              TOCHeading: 'Parent Compound',
              Information: [
                { ReferenceNumber: 53, Value: { StringWithMarkup: [{ String: text }] } },
              ],
            },
          ],
        },
      ],
    },
  };
}

/** PubChem's answer to a parent-compound lookup, or undefined for any other request: the entry
 * `parents` holds for the CID, and {@link NO_PARENT} with HTTP 404 for a CID it does not name. */
export function answerParent(
  input: Parameters<typeof fetch>[0],
  parents: Readonly<Record<number, string>> = {},
): Response | undefined {
  const cid = parentLookupCid(input);
  if (cid === undefined) return;
  const text = parents[cid];
  return text === undefined
    ? Response.json(NO_PARENT, { status: 404 })
    : Response.json(parentRecord(cid, text));
}

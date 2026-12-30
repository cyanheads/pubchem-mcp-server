/**
 * @fileoverview Route each compound identifier and combine matches in request order.
 * @module mcp-server/tools/definitions/resolve-identifiers
 */
import { z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import { defaultIsTransient } from '@cyanheads/mcp-ts-core/utils';
import type { PubChemClient } from '@/services/pubchem/pubchem-client.js';
import { normalizeInchiKey } from './identifier-case.js';
import { printedIon } from './printed-ion.js';
import { type IdentifierMatch, searchByPlainName } from './search-by-plain-name.js';
import { clipEcho } from './untrusted-text.js';

/** CAS Registry Numbers use PubChem's name index. */
export const identifierTypeEnum = z.enum(['name', 'smiles', 'inchi', 'inchikey', 'cas']);
type IdentifierType = z.infer<typeof identifierTypeEnum>;

/** Unlike a miss or rejection, this identifier's matches remain unknown. */
export const failedIdentifierSchema = z
  .object({
    identifier: z
      .string()
      .describe('Printed ion whose formula and charge PubChem could not verify.'),
    retryable: z.boolean().describe('True when the upstream failure may be transient.'),
  })
  .describe('An ion lookup without an answer from PubChem.');

/** Only whole keys have a fixed shape. SMILES can also be valid names for other compounds. */
export function inferIdentifierType(value: string): IdentifierType {
  const id = value.trim();
  if (id.startsWith('InChI=')) return 'inchi';
  if (id.length === 27 && /^[a-zA-Z]{14}-[a-zA-Z]{10}-[a-zA-Z]$/.test(id)) return 'inchikey';
  return 'name';
}

/** How identifier-mode notices and errors name each identifierType, and what to check when
 * PubChem rejects one as unreadable. SMILES and InChI are the forms seen to draw that
 * rejection: a structure PubChem cannot standardize, or for InChI a string whose case changed. */
const IDENTIFIER_FORMS: Record<IdentifierType, { label: string; guidance: string }> = {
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
  cas: {
    label: 'CAS numbers',
    guidance:
      'PubChem can list a compound without its CAS number as a name. Try the compound\'s name with identifierType="name".',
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

interface Lookup {
  id: string;
  type: IdentifierType;
}

async function lookup(
  client: PubChemClient,
  { id, type }: Lookup,
  signal: AbortSignal,
): Promise<IdentifierMatch> {
  switch (type) {
    case 'name':
      return searchByPlainName(client, id, signal);
    case 'cas':
      return { cids: await client.searchByName(id, signal) };
    case 'smiles':
      return { cids: await client.searchBySmiles(id, signal) };
    case 'inchi':
      return { cids: await client.searchByInchi(id, signal) };
    case 'inchikey':
      return { cids: await client.searchByInchiKey(id, signal) };
  }
}

/** The lookup types correspond to the served inputs, before CID deduplication or paging. */
function inferenceNotice(
  lookups: Lookup[],
  types: Set<IdentifierType>,
  explicitType: IdentifierType | undefined,
): string {
  if (explicitType)
    return `Inferred searchType="identifier" with the supplied identifierType="${explicitType}".`;
  const [first] = types;
  const read =
    types.size === 1
      ? `identifierType="${first}"`
      : `identifierType by identifiers index (${lookups.map(({ type }, i) => `${i}=${type}`).join(', ')})`;
  const advice = types.has('name')
    ? ' A SMILES string can match an unrelated name. For a structure lookup, send that value separately with identifierType="smiles".'
    : '';
  return `Inferred searchType="identifier" and ${read}.${advice}`;
}

/** Keep verified CIDs if PubChem fails a printed-ion check. Ordinary lookup failures
 * and caller cancellation still fail the call. */
export async function resolveIdentifiers(
  client: PubChemClient,
  identifiers: string[],
  identifierType: IdentifierType | undefined,
  inferred: boolean,
  signal: AbortSignal,
) {
  const lookups = identifiers.map((value) => {
    const type = identifierType ?? inferIdentifierType(value);
    const id = type === 'inchikey' ? normalizeInchiKey(value.trim()) : value;
    return { type, id };
  });
  const types = new Set(lookups.map(({ type }) => type));
  const noticeParts = inferred ? [inferenceNotice(lookups, types, identifierType)] : [];
  const unresolvedIdentifiers: string[] = [];
  const outcomes = await Promise.allSettled(
    lookups.map(async (item) => {
      try {
        return { ...item, match: await lookup(client, item, signal) };
      } catch (error) {
        if (
          !(error instanceof McpError) ||
          error.code === JsonRpcErrorCode.RequestCancelled ||
          signal.aborted
        )
          throw error;
        if (error.data?.reason === 'identifier_rejected')
          return { ...item, fault: error.data.fault };
        if (item.type === 'name' && printedIon(item.id.trim())) return { ...item, failure: error };
        throw error;
      }
    }),
  );

  // Walk inputs in request order: a CID's echo goes to its first requester, unresolved
  // inputs are collected by cause, and a CID with several distinct requesters is a
  // collision (the output row can echo only one). The not-found and as-written lists hold
  // each name as its notice states it, the spelling that found nothing beside it.
  const notFound: string[] = [];
  const ambiguous: string[] = [];
  const matchedAsWritten: string[] = [];
  const rejected = new Map<IdentifierType, string[]>();
  const failedIdentifiers: z.infer<typeof failedIdentifierSchema>[] = [];
  let firstFailure: McpError | undefined;
  let rejectionFault: unknown;
  // Each CID's distinct requesters with their input positions. A notice cuts long
  // identifiers, so two that differ only past the cut are told apart by position.
  type Owner = { position: number; identifier: string; lookedUpAs?: string };
  const cidToIdentifiers = new Map<number, [Owner, ...Owner[]]>();
  for (const [i, outcome] of outcomes.entries()) {
    if (outcome.status === 'rejected') throw outcome.reason;
    const { id, type } = outcome.value;
    if ('failure' in outcome.value) {
      firstFailure ??= outcome.value.failure;
      failedIdentifiers.push({
        identifier: id,
        retryable: defaultIsTransient(outcome.value.failure),
      });
      continue;
    }
    if ('fault' in outcome.value) {
      const group = rejected.get(type);
      if (group) group.push(id);
      else rejected.set(type, [id]);
      unresolvedIdentifiers.push(id);
      rejectionFault ??= outcome.value.fault;
      continue;
    }
    const { cids, lookedUpAs, plainMiss, chargeMiss } = outcome.value.match;
    if (outcome.value.match.ambiguous) {
      ambiguous.push(id);
      unresolvedIdentifiers.push(id);
      continue;
    }
    const spellings = [plainMiss, chargeMiss]
      .filter((spelling) => typeof spelling === 'string')
      .map((spelling) => `"${clipEcho(spelling)}"`)
      .join(' and ');
    if (cids.length === 0) {
      const original = plainMiss === id.trim() ? '' : ', then as written';
      const mismatch = chargeMiss === undefined ? '' : ', no matching formula and charge found';
      notFound.push(
        spellings
          ? `${clipEcho(id)} (looked up as ${spellings}${original}${mismatch})`
          : clipEcho(id),
      );
      unresolvedIdentifiers.push(id);
      continue;
    }
    if (spellings) {
      matchedAsWritten.push(
        `${clipEcho(id)} (${chargeMiss === undefined ? 'nothing' : 'no matching formula and charge'} found for ${spellings})`,
      );
    }
    const owner = { position: i, identifier: id, ...(lookedUpAs !== undefined && { lookedUpAs }) };
    for (const cid of cids) {
      const owners = cidToIdentifiers.get(cid);
      if (!owners) cidToIdentifiers.set(cid, [owner]);
      else if (!owners.some((entry) => entry.identifier === id)) owners.push(owner);
    }
  }

  if (firstFailure) {
    if (!cidToIdentifiers.size) throw firstFailure;
    noticeParts.push(
      'PubChem could not verify the ions in failedIdentifiers. Their matches are unknown. Counts and pages cover confirmed matches only.',
    );
    if (failedIdentifiers.some(({ retryable }) => retryable)) {
      noticeParts.push('Retry the entries marked retryable separately by name.');
    }
  }
  if (ambiguous.length) {
    noticeParts.push(
      `Ambiguous ion spelling: ${echoList(ambiguous)}. Use exact element case and separate subscripts from superscript charges.`,
    );
  }
  if (
    unresolvedIdentifiers.length === identifiers.length &&
    !notFound.length &&
    !ambiguous.length
  ) {
    const labels = [...rejected.keys()].map((type) => IDENTIFIER_FORMS[type].label).join(' or ');
    const message = `PubChem could not interpret any of the ${identifiers.length} identifier(s) as ${labels}: ${echoList(unresolvedIdentifiers)}.`;
    return {
      rejected: true,
      message: [...noticeParts, message].join(' '),
      rejectionFault,
    } as const;
  }

  if (notFound.length > 0) {
    const [type] = types.size === 1 ? types : [];
    const guidance =
      type === 'cas'
        ? IDENTIFIER_FORMS.cas.guidance
        : type
          ? `Verify spelling and that identifierType="${type}" matches the identifier form (name/smiles/inchi/inchikey/cas).`
          : 'Verify spelling and check the inferred types. To override one, send it separately with identifierType set.';
    noticeParts.push(
      `${notFound.length} of ${identifiers.length} identifier(s) did not resolve to a CID: ${notFound.join(', ')}. ${guidance}`,
    );
  }
  for (const [type, ids] of rejected) {
    const { label, guidance } = IDENTIFIER_FORMS[type];
    noticeParts.push(
      `PubChem could not interpret ${ids.length} of ${identifiers.length} identifier(s) as ${label}: ${echoList(ids)}. ${guidance}`,
    );
  }
  if (matchedAsWritten.length > 0) {
    noticeParts.push(
      `${matchedAsWritten.length} of ${identifiers.length} identifier(s) matched only as written: ${matchedAsWritten.join(', ')}. PubChem can read a Greek letter as a Latin one (α as a), so check that each is the compound you mean, for example with pubchem_get_compound_details.`,
    );
  }
  const echoByCid = new Map<number, Omit<Owner, 'position'>>();
  for (const [cid, owners] of cidToIdentifiers) {
    // The first owner is the one the result row echoes, so a spelling PubChem was searched
    // for in place of another owner's name shows only here.
    const { position: first, ...echo } = owners[0];
    echoByCid.set(cid, echo);
    if (owners.length > 1) {
      const named = owners
        .map(({ position, identifier, lookedUpAs }) => {
          const spelled =
            lookedUpAs === undefined ? '' : ` (looked up as "${clipEcho(lookedUpAs)}")`;
          return `identifiers[${position}] "${clipEcho(identifier)}"${spelled}`;
        })
        .join(', ');
      noticeParts.push(
        `${named} all resolved to CID ${cid}; the result row echoes only identifiers[${first}] for it.`,
      );
    }
  }
  return {
    rejected: false,
    echoByCid,
    unresolvedIdentifiers,
    failedIdentifiers,
    noticeParts,
  } as const;
}

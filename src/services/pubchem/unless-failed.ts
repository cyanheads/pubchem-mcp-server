/**
 * @fileoverview Degrades a best-effort PubChem lookup to `undefined` when PubChem fails it.
 * @module services/pubchem/unless-failed
 */

import { JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';

/** A best-effort lookup's value, or undefined when PubChem failed it. Client methods throw on
 * failure; a caller wraps a side lookup in this to degrade instead of failing the call. The
 * caller's cancellation, and any failure that is not PubChem's, still end the call. */
export async function unlessFailed<T>(lookup: Promise<T>): Promise<T | undefined> {
  try {
    return await lookup;
  } catch (error) {
    if (error instanceof McpError && error.code !== JsonRpcErrorCode.RequestCancelled) return;
    throw error;
  }
}

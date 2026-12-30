/**
 * @fileoverview Argument repairs shared by the server and its contract tests.
 * @module input-handling
 */

/** Dropping a rejected blank filter would return assays outside the requested set. */
export const inputHandling = { blankAsUnset: false } as const;

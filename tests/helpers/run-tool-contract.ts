/**
 * @fileoverview Exercise the same argument repairs as the deployed server.
 * @module tests/helpers/run-tool-contract
 */
import { runToolContract as run } from '@cyanheads/mcp-ts-core/testing';
import { inputHandling } from '@/input-handling.js';

/** Preserve the framework runner's per-tool input type and context options. */
export const runToolContract: typeof run = (definition, args, options) =>
  run(definition, args, { ...options, input: inputHandling });

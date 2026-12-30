/**
 * @fileoverview PubChem options that determine the advertised tool schema.
 * @module config/server-config
 */
import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

const schema = z.object({ inferSearchType: z.stringbool().default(true) });
let config: z.infer<typeof schema> | undefined;

/** The schema and handler must agree for the lifetime of the running server. */
export function getServerConfig() {
  config ??= parseEnvConfig(schema, { inferSearchType: 'PUBCHEM_INFER_SEARCH_TYPE' });
  return config;
}

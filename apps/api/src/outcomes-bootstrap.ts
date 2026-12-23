// SPDX-License-Identifier: GPL-3.0-or-later
import { join } from 'node:path'
import {
  loadOutcomeSigningKeyFromEnvOrFile,
  type OutcomeSigningKeyPair
} from '@opendkg/core'
import { createOutcomeStore, type DbHandle, type OutcomeStore } from '@opendkg/db'

export interface InitOutcomeStoreOptions {
  readonly handle: DbHandle
  /** Directory for local dev keyfile fallback (`outcome-signing.key.pem`). Omit for in-memory DBs so no file is written to cwd. */
  readonly dataDir?: string | null
  readonly env?: NodeJS.ProcessEnv
  readonly signingKey?: OutcomeSigningKeyPair
}

/**
 * Loads the Ed25519 outcome signing key from env/0600 file (or ephemeral memory
 * when `dataDir` is omitted for `:memory:` runs), creates `OutcomeStore`, and
 * registers public-only key metadata at startup so `GET /api/v1/outcomes/public-key`
 * remains strictly read-only.
 */
export async function initOutcomeStore(
  options: InitOutcomeStoreOptions
): Promise<OutcomeStore> {
  const env = options.env ?? process.env
  const signingKey =
    options.signingKey ??
    loadOutcomeSigningKeyFromEnvOrFile({
      env,
      keyFilePath: options.dataDir
        ? join(options.dataDir, 'outcome-signing.key.pem')
        : undefined
    })
  const outcomes = createOutcomeStore(options.handle, { signingKey })
  await outcomes.ensureActiveSigningKey()
  return outcomes
}

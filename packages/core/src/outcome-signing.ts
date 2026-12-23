// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * Canonical hashing and Ed25519 signing/verification for `swarm.outcome.v1`
 * events. Uses RFC 8785 canonical JSON so payload hashes are independent of
 * property insertion order.
 */
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify
} from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { canonicalJson } from './jcs.js'
import { sha256Hex } from './hash.js'

const SHA256_HASH_RE = /^sha256:[0-9a-f]{64}$/
const ISO_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/

function isIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    ISO_TIMESTAMP_RE.test(value) &&
    Number.isFinite(Date.parse(value))
  )
}

export interface OutcomeSigningKeyPair {
  keyId: string
  algorithm: 'Ed25519'
  publicKeyPem: string
  privateKeyPem: string
  publicKeyBase64: string
  createdAt: string
}

export interface OutcomePublicKeyMetadata {
  keyId: string
  algorithm: 'Ed25519'
  publicKeyPem: string
  publicKeyBase64: string
  createdAt: string
}

export interface OutcomeSignatureBlock {
  algorithm: 'Ed25519'
  keyId: string
  payloadHash: string
  signature: string
  signedAt: string
}

/**
 * Recursively removes object properties whose value is `undefined` so the
 * result always has a canonical JSON representation. Arrays and primitives are
 * preserved (with array items stripped as needed).
 */
export function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefined(item)) as T
  }
  if (typeof value === 'object' && value !== null) {
    const result: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (item === undefined) continue
      result[key] = stripUndefined(item)
    }
    return result as T
  }
  return value
}

export function canonicalOutcomeJson(value: unknown): string {
  return canonicalJson(stripUndefined(value))
}

export function computeCanonicalHash(value: unknown): string {
  return `sha256:${sha256Hex(canonicalOutcomeJson(value))}`
}

export interface ScopeHashInput {
  goal: string
  deliverableFormat: string
  checks: readonly {
    id: string
    statement: string
    example?: string
    howToVerify: string
    mandatory: boolean
  }[]
  outOfScope?: readonly string[]
  evidenceRequired?: readonly string[]
  scopeVersion: number
  complexityBand?: string
  deadline?: string | null
  reworkAllowance: number
  feeRegime?: string
}

/**
 * Content address of a normalized scope packet. `scopeHash` (if accidentally
 * passed on the object) is ignored, optional arrays default to `[]`, and a
 * missing deadline normalizes to `null`.
 */
export function computeScopeHash(scope: ScopeHashInput): string {
  const normalized: Record<string, unknown> = {
    goal: scope.goal,
    deliverableFormat: scope.deliverableFormat,
    checks: scope.checks.map((check) => ({
      id: check.id,
      statement: check.statement,
      ...(check.example !== undefined ? { example: check.example } : {}),
      howToVerify: check.howToVerify,
      mandatory: check.mandatory
    })),
    outOfScope: scope.outOfScope === undefined ? [] : [...scope.outOfScope],
    evidenceRequired: scope.evidenceRequired === undefined ? [] : [...scope.evidenceRequired],
    scopeVersion: scope.scopeVersion,
    deadline: scope.deadline === undefined ? null : scope.deadline,
    reworkAllowance: scope.reworkAllowance
  }
  if (scope.complexityBand !== undefined) {
    normalized.complexityBand = scope.complexityBand
  }
  if (scope.feeRegime !== undefined) {
    normalized.feeRegime = scope.feeRegime
  }
  return computeCanonicalHash(normalized)
}

function deriveKeyId(spkiDer: Buffer): string {
  return `kid_${sha256Hex(spkiDer.toString('hex')).slice(0, 16)}`
}

export function generateOutcomeSigningKeyPair(options?: {
  keyId?: string
  createdAt?: string
}): OutcomeSigningKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  const publicKeyBase64 = spkiDer.toString('base64')
  const createdAt = options?.createdAt ?? new Date().toISOString()
  const keyId = options?.keyId ?? deriveKeyId(spkiDer)

  return {
    keyId,
    algorithm: 'Ed25519',
    publicKeyPem,
    privateKeyPem,
    publicKeyBase64,
    createdAt
  }
}

export function keyPairFromPrivatePem(
  privateKeyPem: string,
  options?: { keyId?: string; createdAt?: string }
): OutcomeSigningKeyPair {
  const privateKey = createPrivateKey(privateKeyPem)
  if (privateKey.asymmetricKeyType !== 'ed25519') {
    throw new Error(
      `outcome signing private key must be Ed25519 (got "${privateKey.asymmetricKeyType ?? 'unknown'}")`
    )
  }
  const normalizedPrivateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
  const publicKey = createPublicKey(privateKey)
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  const publicKeyBase64 = spkiDer.toString('base64')
  const createdAt = options?.createdAt ?? new Date().toISOString()
  const keyId = options?.keyId ?? deriveKeyId(spkiDer)

  return {
    keyId,
    algorithm: 'Ed25519',
    publicKeyPem,
    privateKeyPem: normalizedPrivateKeyPem,
    publicKeyBase64,
    createdAt
  }
}

export function publicKeyFromKeyPair(
  keyPair: OutcomeSigningKeyPair
): OutcomePublicKeyMetadata {
  return {
    keyId: keyPair.keyId,
    algorithm: 'Ed25519',
    publicKeyPem: keyPair.publicKeyPem,
    publicKeyBase64: keyPair.publicKeyBase64,
    createdAt: keyPair.createdAt
  }
}

/**
 * Canonical bytes bound into the Ed25519 signature. Binds the unsigned event
 * content together with `keyId` and `signedAt` so neither metadata field can
 * be mutated after signing without invalidating the signature.
 */
function canonicalSigningEnvelope(
  unsigned: Record<string, unknown>,
  keyId: string,
  signedAt: string
): string {
  return canonicalOutcomeJson({
    payload: unsigned,
    keyId,
    signedAt
  })
}

export function signOutcomePayload<T extends Record<string, unknown>>(
  payload: T,
  keyPair: OutcomeSigningKeyPair,
  signedAt?: string
): T & { signature: OutcomeSignatureBlock } {
  const stripped = stripUndefined(payload)
  const { signature: _existingSignature, ...unsigned } = stripped as Record<string, unknown>
  const canonical = canonicalOutcomeJson(unsigned)
  const payloadHash = `sha256:${sha256Hex(canonical)}`
  const effectiveSignedAt = signedAt ?? new Date().toISOString()
  if (!isIsoTimestamp(effectiveSignedAt)) {
    throw new Error(`signOutcomePayload: invalid signedAt timestamp "${effectiveSignedAt}"`)
  }
  const signingBytes = canonicalSigningEnvelope(unsigned, keyPair.keyId, effectiveSignedAt)
  const privateKey = createPrivateKey(keyPair.privateKeyPem)
  const signature = sign(null, Buffer.from(signingBytes, 'utf8'), privateKey).toString('base64')

  return {
    ...(unsigned as T),
    signature: {
      algorithm: 'Ed25519',
      keyId: keyPair.keyId,
      payloadHash,
      signature,
      signedAt: effectiveSignedAt
    }
  }
}

export type OutcomeVerificationResult =
  | { valid: true; keyId: string; payloadHash: string }
  | { valid: false; reason: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function verifyOutcomePayload(
  signedEvent: Record<string, unknown>,
  publicKey: string | OutcomePublicKeyMetadata,
  options?: { expectedKeyId?: string }
): OutcomeVerificationResult {
  if (!isRecord(signedEvent)) {
    return { valid: false, reason: 'invalid_event' }
  }

  const signature = signedEvent.signature
  if (signature === undefined) {
    return { valid: false, reason: 'missing_signature' }
  }
  if (!isRecord(signature)) {
    return { valid: false, reason: 'invalid_signature' }
  }

  const { algorithm, keyId, payloadHash, signature: signatureBase64, signedAt } = signature

  if (
    typeof algorithm !== 'string' ||
    typeof keyId !== 'string' ||
    keyId.length === 0 ||
    typeof payloadHash !== 'string' ||
    typeof signatureBase64 !== 'string' ||
    signatureBase64.length === 0 ||
    typeof signedAt !== 'string' ||
    signedAt.length === 0
  ) {
    return { valid: false, reason: 'invalid_signature' }
  }
  if (algorithm !== 'Ed25519') {
    return { valid: false, reason: 'unsupported_algorithm' }
  }
  if (!isIsoTimestamp(signedAt)) {
    return { valid: false, reason: 'invalid_signed_at' }
  }
  if (!SHA256_HASH_RE.test(payloadHash)) {
    return { valid: false, reason: 'invalid_payload_hash' }
  }

  const publicKeyKeyId = typeof publicKey === 'object' ? publicKey.keyId : undefined
  if (options?.expectedKeyId !== undefined && keyId !== options.expectedKeyId) {
    return { valid: false, reason: 'key_id_mismatch' }
  }
  if (publicKeyKeyId !== undefined && keyId !== publicKeyKeyId) {
    return { valid: false, reason: 'key_id_mismatch' }
  }

  const { signature: _ignoredSignature, ...unsigned } = signedEvent
  const canonical = canonicalOutcomeJson(unsigned)
  const expectedPayloadHash = `sha256:${sha256Hex(canonical)}`
  if (payloadHash !== expectedPayloadHash) {
    return { valid: false, reason: 'payload_hash_mismatch' }
  }

  const publicKeyPem = typeof publicKey === 'string' ? publicKey : publicKey.publicKeyPem
  const signingBytes = canonicalSigningEnvelope(unsigned, keyId, signedAt)
  try {
    const keyObject = createPublicKey(publicKeyPem)
    const verified = verify(
      null,
      Buffer.from(signingBytes, 'utf8'),
      keyObject,
      Buffer.from(signatureBase64, 'base64')
    )
    if (!verified) {
      return { valid: false, reason: 'invalid_signature' }
    }
  } catch {
    return { valid: false, reason: 'invalid_public_key' }
  }

  return { valid: true, keyId, payloadHash }
}

export interface LoadOutcomeSigningKeyOptions {
  env?: NodeJS.ProcessEnv
  keyFilePath?: string
  /** When true (default), creates a mode-0600 local dev key file if keyFilePath does not exist. */
  createIfMissing?: boolean
}

function assertStrictKeyFilePermissions(filePath: string): void {
  if (process.platform === 'win32') return
  const mode = statSync(filePath).mode & 0o777
  if ((mode & 0o077) !== 0) {
    throw new Error(
      `outcome signing key file "${filePath}" has overly permissive mode 0${mode.toString(8)}; expected 0600 or stricter`
    )
  }
}

/**
 * Resolves the outcome signing key pair in priority order:
 *   1. `OUTCOME_SIGNING_PRIVATE_KEY_PEM` (inline PEM, escaped newlines allowed)
 *   2. `OUTCOME_SIGNING_KEY_FILE` (must exist and be mode 0600 or stricter) /
 *      `options.keyFilePath` (read, or create with mode 0600 on local dev if
 *      `createIfMissing !== false`)
 *   3. ephemeral in-memory key pair (never persisted)
 *
 * Explicitly configured env vars fail closed when empty or, for
 * `OUTCOME_SIGNING_KEY_FILE`, when the referenced file is missing or has
 * overly permissive permissions.
 */
export function loadOutcomeSigningKeyFromEnvOrFile(
  options: LoadOutcomeSigningKeyOptions = {}
): OutcomeSigningKeyPair {
  const env = options.env ?? process.env
  if (
    env.OUTCOME_SIGNING_KEY_ID !== undefined &&
    env.OUTCOME_SIGNING_KEY_ID.trim().length === 0
  ) {
    throw new Error('OUTCOME_SIGNING_KEY_ID is set but empty')
  }
  const explicitKeyId = env.OUTCOME_SIGNING_KEY_ID?.trim() || undefined

  if (env.OUTCOME_SIGNING_PRIVATE_KEY_PEM !== undefined) {
    const rawPem = env.OUTCOME_SIGNING_PRIVATE_KEY_PEM.trim()
    if (rawPem.length === 0) {
      throw new Error('OUTCOME_SIGNING_PRIVATE_KEY_PEM is set but empty')
    }
    const pem = rawPem.replace(/\\n/g, '\n')
    return keyPairFromPrivatePem(pem, { keyId: explicitKeyId })
  }

  if (env.OUTCOME_SIGNING_KEY_FILE !== undefined) {
    const envFile = env.OUTCOME_SIGNING_KEY_FILE.trim()
    if (envFile.length === 0) {
      throw new Error('OUTCOME_SIGNING_KEY_FILE is set but empty')
    }
    if (!existsSync(envFile)) {
      throw new Error(`OUTCOME_SIGNING_KEY_FILE does not exist: ${envFile}`)
    }
    assertStrictKeyFilePermissions(envFile)
    const pem = readFileSync(envFile, 'utf8')
    return keyPairFromPrivatePem(pem, { keyId: explicitKeyId })
  }

  if (options.keyFilePath) {
    if (existsSync(options.keyFilePath)) {
      assertStrictKeyFilePermissions(options.keyFilePath)
      const pem = readFileSync(options.keyFilePath, 'utf8')
      return keyPairFromPrivatePem(pem, { keyId: explicitKeyId })
    }
    if (options.createIfMissing !== false) {
      const keyPair = generateOutcomeSigningKeyPair({ keyId: explicitKeyId })
      mkdirSync(dirname(options.keyFilePath), { recursive: true })
      writeFileSync(options.keyFilePath, keyPair.privateKeyPem, {
        encoding: 'utf8',
        mode: 0o600
      })
      chmodSync(options.keyFilePath, 0o600)
      return keyPair
    }
    throw new Error(`outcome signing key file does not exist: ${options.keyFilePath}`)
  }

  return generateOutcomeSigningKeyPair({ keyId: explicitKeyId })
}

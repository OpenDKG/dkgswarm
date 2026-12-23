// SPDX-License-Identifier: GPL-3.0-or-later
import { generateKeyPairSync } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  canonicalOutcomeJson,
  computeCanonicalHash,
  computeScopeHash,
  generateOutcomeSigningKeyPair,
  keyPairFromPrivatePem,
  loadOutcomeSigningKeyFromEnvOrFile,
  publicKeyFromKeyPair,
  signOutcomePayload,
  stripUndefined,
  verifyOutcomePayload,
  type ScopeHashInput
} from '../src/outcome-signing.js'

const baseEvent = {
  schema: 'swarm.outcome.v1',
  event: 'task.created',
  eventId: 'evt_1',
  taskId: 'task_1',
  workspaceId: 'ws_1',
  occurredAt: '2026-01-15T10:00:00.000Z',
  clientId: 'client_1',
  scopeVersion: 1,
  scopeHash: `sha256:${'a'.repeat(64)}`,
  checkCount: 4,
  reworkAllowance: 1
}

const scope: ScopeHashInput = {
  goal: 'Ship a deterministic report',
  deliverableFormat: 'markdown',
  checks: [
    {
      id: 'check_1',
      statement: 'Report includes the summary table',
      howToVerify: 'Inspect the table',
      mandatory: true
    }
  ],
  outOfScope: ['pricing', 'wallet integration'],
  evidenceRequired: ['screenshot'],
  scopeVersion: 1,
  complexityBand: 'm',
  deadline: '2026-01-20T10:00:00.000Z',
  reworkAllowance: 1,
  feeRegime: 'swarm_v3'
}

describe('stripUndefined and canonical hashing', () => {
  it('strips undefined object properties recursively while preserving arrays', () => {
    expect(
      stripUndefined({
        a: 1,
        b: undefined,
        nested: { c: undefined, d: [1, undefined, { e: undefined, f: 'x' }] }
      })
    ).toEqual({ a: 1, nested: { d: [1, undefined, { f: 'x' }] } })
  })

  it('produces deterministic canonical JSON and hashes independent of key order', () => {
    const left = { b: 2, a: { y: 'y', x: 'x' }, c: [1, 2] }
    const right = { c: [1, 2], a: { x: 'x', y: 'y' }, b: 2 }
    expect(canonicalOutcomeJson(left)).toBe(canonicalOutcomeJson(right))
    expect(computeCanonicalHash(left)).toBe(computeCanonicalHash(right))
    expect(computeCanonicalHash(left)).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(computeCanonicalHash({ a: 1 })).not.toBe(computeCanonicalHash({ a: 2 }))
  })

  it('handles optional undefined fields without throwing', () => {
    expect(canonicalOutcomeJson({ a: 1, b: undefined })).toBe('{"a":1}')
  })
})

describe('computeScopeHash', () => {
  it('is invariant to object key order', () => {
    const reordered: ScopeHashInput = {
      feeRegime: scope.feeRegime,
      reworkAllowance: scope.reworkAllowance,
      deadline: scope.deadline,
      complexityBand: scope.complexityBand,
      scopeVersion: scope.scopeVersion,
      evidenceRequired: scope.evidenceRequired,
      outOfScope: scope.outOfScope,
      checks: scope.checks.map((check) => ({
        mandatory: check.mandatory,
        howToVerify: check.howToVerify,
        example: check.example,
        statement: check.statement,
        id: check.id
      })),
      deliverableFormat: scope.deliverableFormat,
      goal: scope.goal
    }
    expect(computeScopeHash(scope)).toBe(computeScopeHash(reordered))
    expect(computeScopeHash(scope)).toMatch(/^sha256:[0-9a-f]{64}$/)
  })

  it('normalizes omitted arrays to [] and omitted deadline to null', () => {
    const sparse: ScopeHashInput = {
      goal: scope.goal,
      deliverableFormat: scope.deliverableFormat,
      checks: scope.checks,
      scopeVersion: scope.scopeVersion,
      reworkAllowance: scope.reworkAllowance
    }
    const explicit: ScopeHashInput = {
      ...sparse,
      outOfScope: [],
      evidenceRequired: [],
      deadline: null
    }
    expect(computeScopeHash(sparse)).toBe(computeScopeHash(explicit))
  })

  it('changes when a mandatory field changes', () => {
    expect(computeScopeHash({ ...scope, goal: 'Different goal' })).not.toBe(computeScopeHash(scope))
    expect(computeScopeHash({ ...scope, scopeVersion: 2 })).not.toBe(computeScopeHash(scope))
  })
})

describe('Ed25519 outcome signing', () => {
  it('generates key pairs with public metadata only when exported', () => {
    const keyPair = generateOutcomeSigningKeyPair({ createdAt: '2026-01-15T10:00:00.000Z' })
    expect(keyPair.algorithm).toBe('Ed25519')
    expect(keyPair.keyId).toMatch(/^kid_[0-9a-f]{16}$/)
    expect(keyPair.publicKeyPem).toContain('BEGIN PUBLIC KEY')
    expect(keyPair.privateKeyPem).toContain('BEGIN PRIVATE KEY')
    expect(keyPair.publicKeyBase64).toMatch(/^[A-Za-z0-9+/]+=*$/)

    const metadata = publicKeyFromKeyPair(keyPair)
    expect(metadata).toEqual({
      keyId: keyPair.keyId,
      algorithm: 'Ed25519',
      publicKeyPem: keyPair.publicKeyPem,
      publicKeyBase64: keyPair.publicKeyBase64,
      createdAt: keyPair.createdAt
    })
    expect(Object.keys(metadata)).not.toContain('privateKeyPem')
    expect(JSON.stringify(metadata)).not.toContain('PRIVATE KEY')
  })

  it('reconstructs an equivalent key pair from a private PEM', () => {
    const original = generateOutcomeSigningKeyPair({ createdAt: '2026-01-15T10:00:00.000Z' })
    const reconstructed = keyPairFromPrivatePem(original.privateKeyPem, {
      createdAt: original.createdAt
    })
    expect(reconstructed.keyId).toBe(original.keyId)
    expect(reconstructed.publicKeyPem).toBe(original.publicKeyPem)
    expect(reconstructed.publicKeyBase64).toBe(original.publicKeyBase64)

    const signed = signOutcomePayload(baseEvent, original, '2026-01-15T10:01:00.000Z')
    expect(verifyOutcomePayload(signed, publicKeyFromKeyPair(reconstructed))).toEqual({
      valid: true,
      keyId: original.keyId,
      payloadHash: signed.signature.payloadHash
    })
  })

  it('rejects non-Ed25519 private keys in keyPairFromPrivatePem', () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    expect(() => keyPairFromPrivatePem(pem)).toThrow(/must be Ed25519/)
  })

  it('signs and verifies a payload, stripping any pre-existing signature', () => {
    const keyPair = generateOutcomeSigningKeyPair()
    const signed = signOutcomePayload(
      { ...baseEvent, signature: { bogus: true } },
      keyPair,
      '2026-01-15T10:01:00.000Z'
    )
    expect(signed.signature.algorithm).toBe('Ed25519')
    expect(signed.signature.keyId).toBe(keyPair.keyId)
    expect(signed.signature.signedAt).toBe('2026-01-15T10:01:00.000Z')
    expect(signed.signature.payloadHash).toMatch(/^sha256:[0-9a-f]{64}$/)
    expect(signed.signature.signature.length).toBeGreaterThan(0)

    const result = verifyOutcomePayload(signed, publicKeyFromKeyPair(keyPair))
    expect(result).toEqual({
      valid: true,
      keyId: keyPair.keyId,
      payloadHash: signed.signature.payloadHash
    })
    expect(verifyOutcomePayload(signed, keyPair.publicKeyPem).valid).toBe(true)
  })

  it('ignores undefined optional fields during signing and verification', () => {
    const keyPair = generateOutcomeSigningKeyPair()
    const signed = signOutcomePayload({ ...baseEvent, deadline: undefined }, keyPair)
    const withoutUndefinedKey = { ...signed }
    expect(verifyOutcomePayload(withoutUndefinedKey, publicKeyFromKeyPair(keyPair)).valid).toBe(
      true
    )
  })

  it('rejects a mutated payload with payload_hash_mismatch', () => {
    const keyPair = generateOutcomeSigningKeyPair()
    const signed = signOutcomePayload(baseEvent, keyPair)
    const tampered = { ...signed, taskId: 'task_other' }
    expect(verifyOutcomePayload(tampered, publicKeyFromKeyPair(keyPair))).toEqual({
      valid: false,
      reason: 'payload_hash_mismatch'
    })
  })

  it('rejects a mutated signature with invalid_signature', () => {
    const keyPair = generateOutcomeSigningKeyPair()
    const signed = signOutcomePayload(baseEvent, keyPair)
    const sig = Buffer.from(signed.signature.signature, 'base64')
    sig[0] = (sig[0] ?? 0) ^ 0xff
    const tampered = {
      ...signed,
      signature: { ...signed.signature, signature: sig.toString('base64') }
    }
    expect(verifyOutcomePayload(tampered, publicKeyFromKeyPair(keyPair))).toEqual({
      valid: false,
      reason: 'invalid_signature'
    })
  })

  it('rejects a mutated signedAt timestamp with invalid_signature', () => {
    const keyPair = generateOutcomeSigningKeyPair()
    const signed = signOutcomePayload(baseEvent, keyPair, '2026-01-15T10:01:00.000Z')
    const tampered = {
      ...signed,
      signature: { ...signed.signature, signedAt: '2026-01-15T10:01:01.000Z' }
    }
    expect(verifyOutcomePayload(tampered, publicKeyFromKeyPair(keyPair))).toEqual({
      valid: false,
      reason: 'invalid_signature'
    })
  })

  it('rejects a non-ISO signedAt timestamp with invalid_signed_at', () => {
    const keyPair = generateOutcomeSigningKeyPair()
    const signed = signOutcomePayload(baseEvent, keyPair, '2026-01-15T10:01:00.000Z')
    const tampered = {
      ...signed,
      signature: { ...signed.signature, signedAt: 'yesterday' }
    }
    expect(verifyOutcomePayload(tampered, publicKeyFromKeyPair(keyPair))).toEqual({
      valid: false,
      reason: 'invalid_signed_at'
    })
  })

  it('rejects verification with a different public key', () => {
    const keyPair = generateOutcomeSigningKeyPair()
    const other = generateOutcomeSigningKeyPair()
    const signed = signOutcomePayload(baseEvent, keyPair)

    expect(verifyOutcomePayload(signed, publicKeyFromKeyPair(other))).toEqual({
      valid: false,
      reason: 'key_id_mismatch'
    })
    expect(verifyOutcomePayload(signed, other.publicKeyPem)).toEqual({
      valid: false,
      reason: 'invalid_signature'
    })
  })

  it('rejects a wrong expected keyId with key_id_mismatch', () => {
    const keyPair = generateOutcomeSigningKeyPair()
    const signed = signOutcomePayload(baseEvent, keyPair)
    expect(
      verifyOutcomePayload(signed, publicKeyFromKeyPair(keyPair), {
        expectedKeyId: 'kid_different'
      })
    ).toEqual({ valid: false, reason: 'key_id_mismatch' })
  })

  it('rejects missing or malformed signatures', () => {
    const keyPair = generateOutcomeSigningKeyPair()
    const signed = signOutcomePayload(baseEvent, keyPair)

    expect(verifyOutcomePayload(baseEvent, publicKeyFromKeyPair(keyPair))).toEqual({
      valid: false,
      reason: 'missing_signature'
    })
    expect(
      verifyOutcomePayload(
        { ...baseEvent, signature: 'not-an-object' },
        publicKeyFromKeyPair(keyPair)
      )
    ).toEqual({ valid: false, reason: 'invalid_signature' })
    expect(
      verifyOutcomePayload(
        { ...signed, signature: { ...signed.signature, algorithm: 'RSA' } },
        publicKeyFromKeyPair(keyPair)
      )
    ).toEqual({ valid: false, reason: 'unsupported_algorithm' })
    expect(
      verifyOutcomePayload(
        { ...signed, signature: { ...signed.signature, payloadHash: 'bad' } },
        publicKeyFromKeyPair(keyPair)
      )
    ).toEqual({ valid: false, reason: 'invalid_payload_hash' })
  })
})

describe('loadOutcomeSigningKeyFromEnvOrFile', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  function makeTempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'opendkg-outcome-key-'))
    tempDirs.push(dir)
    return dir
  }

  it('loads a key pair from env PEM and honors OUTCOME_SIGNING_KEY_ID', () => {
    const original = generateOutcomeSigningKeyPair()
    const loaded = loadOutcomeSigningKeyFromEnvOrFile({
      env: {
        OUTCOME_SIGNING_PRIVATE_KEY_PEM: original.privateKeyPem,
        OUTCOME_SIGNING_KEY_ID: 'kid_custom_env'
      }
    })
    expect(loaded.keyId).toBe('kid_custom_env')
    expect(loaded.publicKeyPem).toBe(original.publicKeyPem)
    expect(loaded.privateKeyPem).toBe(original.privateKeyPem)
  })

  it('accepts escaped newlines in env PEM', () => {
    const original = generateOutcomeSigningKeyPair()
    const loaded = loadOutcomeSigningKeyFromEnvOrFile({
      env: {
        OUTCOME_SIGNING_PRIVATE_KEY_PEM: original.privateKeyPem.replace(/\n/g, '\\n'),
        OUTCOME_SIGNING_KEY_ID: 'kid_escaped'
      }
    })
    expect(loaded.keyId).toBe('kid_escaped')
    expect(loaded.publicKeyPem).toBe(original.publicKeyPem)
  })

  it('rejects a non-Ed25519 PEM from env', () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
    expect(() =>
      loadOutcomeSigningKeyFromEnvOrFile({
        env: { OUTCOME_SIGNING_PRIVATE_KEY_PEM: pem }
      })
    ).toThrow(/must be Ed25519/)
  })

  it('fails closed when OUTCOME_SIGNING_PRIVATE_KEY_PEM is empty or whitespace', () => {
    for (const value of ['', '   ']) {
      expect(() =>
        loadOutcomeSigningKeyFromEnvOrFile({
          env: { OUTCOME_SIGNING_PRIVATE_KEY_PEM: value }
        })
      ).toThrow(/OUTCOME_SIGNING_PRIVATE_KEY_PEM is set but empty/)
    }
  })

  it('fails closed when OUTCOME_SIGNING_KEY_FILE is empty or whitespace', () => {
    for (const value of ['', '   ']) {
      expect(() =>
        loadOutcomeSigningKeyFromEnvOrFile({
          env: { OUTCOME_SIGNING_KEY_FILE: value }
        })
      ).toThrow(/OUTCOME_SIGNING_KEY_FILE is set but empty/)
    }
  })

  it('fails closed when an explicitly configured OUTCOME_SIGNING_KEY_FILE is missing', () => {
    const dir = makeTempDir()
    const missing = join(dir, 'does-not-exist.pem')
    expect(() =>
      loadOutcomeSigningKeyFromEnvOrFile({
        env: { OUTCOME_SIGNING_KEY_FILE: missing }
      })
    ).toThrow(/OUTCOME_SIGNING_KEY_FILE does not exist/)
  })

  it('rejects an existing key file with overly permissive mode and accepts 0600', () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'existing.pem')
    const original = generateOutcomeSigningKeyPair()
    writeFileSync(filePath, original.privateKeyPem, { encoding: 'utf8', mode: 0o600 })
    chmodSync(filePath, 0o644)
    expect(statSync(filePath).mode & 0o777).toBe(0o644)

    const env = { OUTCOME_SIGNING_KEY_FILE: filePath }
    expect(() => loadOutcomeSigningKeyFromEnvOrFile({ env })).toThrow(
      /overly permissive mode 0644/
    )

    chmodSync(filePath, 0o600)
    const loaded = loadOutcomeSigningKeyFromEnvOrFile({ env })
    expect(loaded.publicKeyPem).toBe(original.publicKeyPem)
    expect(loaded.privateKeyPem).toBe(original.privateKeyPem)
  })

  it('auto-creates a mode-0600 file for default dev keyFilePath and reloads cleanly', () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'nested', 'outcome-signing-key.pem')

    const created = loadOutcomeSigningKeyFromEnvOrFile({
      env: { OUTCOME_SIGNING_KEY_ID: 'kid_file_roundtrip' },
      keyFilePath: filePath
    })
    expect(created.keyId).toBe('kid_file_roundtrip')
    expect(statSync(filePath).mode & 0o777).toBe(0o600)

    const reloaded = loadOutcomeSigningKeyFromEnvOrFile({
      env: { OUTCOME_SIGNING_KEY_ID: 'kid_file_roundtrip' },
      keyFilePath: filePath
    })
    expect(reloaded.keyId).toBe(created.keyId)
    expect(reloaded.publicKeyPem).toBe(created.publicKeyPem)
    expect(reloaded.privateKeyPem).toBe(created.privateKeyPem)

    const signed = signOutcomePayload(baseEvent, reloaded, '2026-01-15T10:01:00.000Z')
    expect(verifyOutcomePayload(signed, publicKeyFromKeyPair(created)).valid).toBe(true)
  })

  it('loads an existing mode-0600 file configured via OUTCOME_SIGNING_KEY_FILE', () => {
    const dir = makeTempDir()
    const filePath = join(dir, 'outcome-signing-key.pem')
    const original = generateOutcomeSigningKeyPair()
    writeFileSync(filePath, original.privateKeyPem, { encoding: 'utf8', mode: 0o600 })
    chmodSync(filePath, 0o600)

    const loaded = loadOutcomeSigningKeyFromEnvOrFile({
      env: {
        OUTCOME_SIGNING_KEY_FILE: filePath,
        OUTCOME_SIGNING_KEY_ID: 'kid_env_file'
      }
    })
    expect(loaded.keyId).toBe('kid_env_file')
    expect(loaded.publicKeyPem).toBe(original.publicKeyPem)
    expect(loaded.privateKeyPem).toBe(original.privateKeyPem)
  })

  it('falls back to an ephemeral in-memory key pair when no env or file is configured', () => {
    const first = loadOutcomeSigningKeyFromEnvOrFile({ env: {} })
    const second = loadOutcomeSigningKeyFromEnvOrFile({ env: {} })
    expect(first.algorithm).toBe('Ed25519')
    expect(first.keyId).toMatch(/^kid_[0-9a-f]{16}$/)
    expect(first.privateKeyPem).toContain('BEGIN PRIVATE KEY')
    expect(second.publicKeyPem).not.toBe(first.publicKeyPem)
  })
})

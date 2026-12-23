// SPDX-License-Identifier: GPL-3.0-or-later
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  SWARM_OUTCOME_SCHEMA_VERSION,
  isIsoTimestamp,
  isSha256Hash,
  isValidArtifactName,
  isValidEvidenceRef,
  isValidMimeType,
  isValidReasonCode,
  validateOutcomeEvent,
  validateSignedOutcomeEvent
} from '../src/outcome.js'

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const SCHEMA_DIR = join(PACKAGE_ROOT, 'schemas', 'swarm.outcome.v1')
const FIXTURE_DIR = join(PACKAGE_ROOT, 'fixtures', 'swarm.outcome.v1')
const DRAFT_2020_12 = 'https://json-schema.org/draft/2020-12/schema'

function readJsonFiles(dir: string): Array<{ name: string; value: unknown }> {
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => ({
      name,
      value: JSON.parse(readFileSync(join(dir, name), 'utf8')) as unknown
    }))
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>
}

describe('swarm.outcome.v1 JSON Schemas', () => {
  const schemas = readJsonFiles(SCHEMA_DIR)

  it('ships all expected schema files', () => {
    expect(schemas.map((entry) => entry.name)).toEqual([
      'envelope.schema.json',
      'payout.settled.schema.json',
      'review.recorded.schema.json',
      'scope-packet.schema.json',
      'task.closed.schema.json',
      'task.created.schema.json',
      'work.submitted.schema.json'
    ])
  })

  it.each(schemas)('$name is valid Draft 2020-12 JSON Schema with strict objects', ({
    value
  }) => {
    const schema = value as Record<string, unknown>
    expect(schema.$schema).toBe(DRAFT_2020_12)
    expect(typeof schema.$id).toBe('string')
    expect(schema.$id).toContain('swarm.outcome.v1')
    expect(schema.type).toBe('object')
    expect(schema.additionalProperties).toBe(false)
    expect(Array.isArray(schema.required)).toBe(true)
  })

  it('review.recorded schema enforces the scopeGate/qualityGrade conditional rule', () => {
    const review = readJson(join(SCHEMA_DIR, 'review.recorded.schema.json'))
    const conditionals = review.allOf as Array<Record<string, unknown>>
    expect(Array.isArray(conditionals)).toBe(true)
    const rule = conditionals[0] as Record<string, unknown>
    expect(rule.if).toBeDefined()
    expect(rule.then).toBeDefined()
    expect(rule.else).toBeDefined()
  })

  it('task.closed schema enforces payoutPct conditional rules', () => {
    const taskClosed = readJson(join(SCHEMA_DIR, 'task.closed.schema.json'))
    const conditionals = taskClosed.allOf
    expect(Array.isArray(conditionals)).toBe(true)
    expect(conditionals).toHaveLength(3)
    for (const rule of conditionals as Array<Record<string, unknown>>) {
      expect(rule.if).toBeDefined()
      expect(rule.then).toBeDefined()
    }
  })
})

describe('validateOutcomeEvent fixtures', () => {
  it('accepts every valid fixture', () => {
    const fixtures = readJsonFiles(join(FIXTURE_DIR, 'valid'))
    expect(fixtures.map((entry) => entry.name)).toEqual([
      'payout.settled.json',
      'review.recorded.pass.json',
      'review.recorded.rework.json',
      'review.recorded.scope-fail.json',
      'task.closed.json',
      'task.created.json',
      'work.submitted.json'
    ])
    for (const { name, value } of fixtures) {
      const result = validateOutcomeEvent(value)
      expect(result.ok, `${name} should be valid`).toBe(true)
      if (result.ok) {
        expect(result.value.schema).toBe(SWARM_OUTCOME_SCHEMA_VERSION)
      }
    }
  })

  it('rejects every invalid fixture with at least one error', () => {
    const fixtures = readJsonFiles(join(FIXTURE_DIR, 'invalid'))
    expect(fixtures.map((entry) => entry.name)).toEqual([
      'bad-artifact-name-and-mime.json',
      'bad-hash-format.json',
      'bad-reason-code.json',
      'invalid-fee-regime.json',
      'invalid-payout-pct.json',
      'missing-event-id.json',
      'pass-verdict-on-scope-fail.json',
      'payout-pct-on-reject.json',
      'pii-evidence-ref.json',
      'quality-grade-on-scope-fail.json',
      'raw-deliverable-pii-leak.json'
    ])
    for (const { name, value } of fixtures) {
      const result = validateOutcomeEvent(value)
      expect(result.ok, `${name} should be invalid`).toBe(false)
      if (!result.ok) {
        expect(result.errors.length).toBeGreaterThan(0)
      }
    }
  })

  it('rejects raw deliverable and PII leak fields by strict allowlist', () => {
    const fixture = readJson(join(FIXTURE_DIR, 'invalid', 'raw-deliverable-pii-leak.json'))
    const result = validateOutcomeEvent(fixture)
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.errors.some((error) => error.includes('rawDeliverable'))).toBe(true)
      expect(result.errors.some((error) => error.includes('email'))).toBe(true)
    }
  })

  it('enforces the review scopeGate rules', () => {
    const qualityGradeOnFail = validateOutcomeEvent(
      readJson(join(FIXTURE_DIR, 'invalid', 'quality-grade-on-scope-fail.json'))
    )
    expect(qualityGradeOnFail.ok).toBe(false)
    if (!qualityGradeOnFail.ok) {
      expect(qualityGradeOnFail.errors.some((error) => error.startsWith('qualityGrade'))).toBe(
        true
      )
    }

    const passOnFail = validateOutcomeEvent(
      readJson(join(FIXTURE_DIR, 'invalid', 'pass-verdict-on-scope-fail.json'))
    )
    expect(passOnFail.ok).toBe(false)
    if (!passOnFail.ok) {
      expect(passOnFail.errors.some((error) => error.startsWith('verdict'))).toBe(true)
    }
  })

  it('enforces strict PII/format allowlists and payoutPct consistency', () => {
    expect(isValidEvidenceRef(`sha256:${'a'.repeat(64)}`)).toBe(true)
    expect(isValidEvidenceRef('urn:opendkg:artifact:report-1')).toBe(true)
    expect(isValidEvidenceRef('ev_0193f1a2b3c4')).toBe(true)
    expect(isValidEvidenceRef('alice@example.com')).toBe(false)
    expect(isValidEvidenceRef('https://example.com/secret')).toBe(false)
    expect(isValidEvidenceRef('free text with spaces')).toBe(false)

    expect(isValidArtifactName('report-v1.md')).toBe(true)
    expect(isValidArtifactName('../etc/passwd')).toBe(false)
    expect(isValidArtifactName('a..b.txt')).toBe(false)
    expect(isValidArtifactName('has spaces.txt')).toBe(false)

    expect(isValidMimeType('application/json')).toBe(true)
    expect(isValidMimeType('text/markdown')).toBe(true)
    expect(isValidMimeType('text/plain; charset=utf-8')).toBe(false)
    expect(isValidMimeType('not-a-mime')).toBe(false)

    expect(isValidReasonCode('missing_source_link')).toBe(true)
    expect(isValidReasonCode('ok')).toBe(true)
    expect(isValidReasonCode('Free text reason')).toBe(false)
    expect(isValidReasonCode('a')).toBe(false)

    const payoutOnReject = validateOutcomeEvent(
      readJson(join(FIXTURE_DIR, 'invalid', 'payout-pct-on-reject.json'))
    )
    expect(payoutOnReject.ok).toBe(false)
    if (!payoutOnReject.ok) {
      expect(payoutOnReject.errors.some((error) => error.startsWith('payoutPct'))).toBe(true)
    }
  })

  it('enforces task.closed payoutPct consistency with finalState and dispute', () => {
    const base = readJson(join(FIXTURE_DIR, 'valid', 'task.closed.json'))

    for (const finalState of ['rejected', 'abandoned', 'expired'] as const) {
      const result = validateOutcomeEvent({ ...base, finalState, payoutPct: 100 })
      expect(result.ok, `${finalState} with payoutPct 100 should be invalid`).toBe(false)
      if (!result.ok) {
        expect(result.errors).toContain(
          'payoutPct: must be 0 or omitted when finalState is rejected, abandoned, or expired'
        )
      }
    }

    const abandonedWithSplit = validateOutcomeEvent({
      ...base,
      finalState: 'abandoned',
      payoutPct: 50,
      dispute: { status: 'resolved_split' }
    })
    expect(abandonedWithSplit.ok).toBe(false)
    if (!abandonedWithSplit.ok) {
      expect(abandonedWithSplit.errors).toContain(
        'payoutPct: must be 0 or omitted when finalState is rejected, abandoned, or expired'
      )
    }

    for (const finalState of ['passed_first', 'passed_after_rework'] as const) {
      const result = validateOutcomeEvent({ ...base, finalState, payoutPct: 0 })
      expect(result.ok, `${finalState} with payoutPct 0 should be invalid`).toBe(false)
      if (!result.ok) {
        expect(result.errors).toContain(
          'payoutPct: cannot be 0 when finalState is passed_first or passed_after_rework'
        )
      }
    }

    const passedAfterReworkSplitWithoutDispute = validateOutcomeEvent({
      ...base,
      finalState: 'passed_after_rework',
      payoutPct: 50
    })
    expect(passedAfterReworkSplitWithoutDispute.ok).toBe(false)
    if (!passedAfterReworkSplitWithoutDispute.ok) {
      expect(passedAfterReworkSplitWithoutDispute.errors).toContain(
        'payoutPct: 50 is only allowed when dispute.status is "resolved_split"'
      )
    }

    expect(validateOutcomeEvent({ ...base, finalState: 'rejected', payoutPct: 0 }).ok).toBe(true)

    const abandonedWithoutPayout: Record<string, unknown> = { ...base, finalState: 'abandoned' }
    delete abandonedWithoutPayout.payoutPct
    expect(validateOutcomeEvent(abandonedWithoutPayout).ok).toBe(true)

    expect(validateOutcomeEvent({ ...base, finalState: 'passed_first', payoutPct: 100 }).ok).toBe(
      true
    )

    expect(
      validateOutcomeEvent({
        ...base,
        finalState: 'passed_after_rework',
        payoutPct: 50,
        dispute: { status: 'resolved_split' }
      }).ok
    ).toBe(true)
  })
})

describe('isSha256Hash and isIsoTimestamp', () => {
  it('recognizes only well-formed hashes and timestamps', () => {
    expect(isSha256Hash(`sha256:${'0'.repeat(64)}`)).toBe(true)
    expect(isSha256Hash(`sha256:${'0'.repeat(63)}`)).toBe(false)
    expect(isSha256Hash(`sha256:${'A'.repeat(64)}`)).toBe(false)
    expect(isSha256Hash('sha256:')).toBe(false)
    expect(isIsoTimestamp('2026-01-15T10:00:00Z')).toBe(true)
    expect(isIsoTimestamp('2026-01-15T10:00:00.123+02:00')).toBe(true)
    expect(isIsoTimestamp('2026-01-15')).toBe(false)
    expect(isIsoTimestamp('not-a-date')).toBe(false)
  })
})

describe('validateSignedOutcomeEvent', () => {
  const validEvent = readJson(join(FIXTURE_DIR, 'valid', 'task.created.json'))
  const validSignature = {
    algorithm: 'Ed25519',
    keyId: 'kid_0123456789abcdef',
    payloadHash: `sha256:${'f'.repeat(64)}`,
    signature: 'c2lnbmF0dXJl',
    signedAt: '2026-01-15T10:05:00.000Z'
  }

  it('accepts a valid event with a valid signature block', () => {
    const result = validateSignedOutcomeEvent({ ...validEvent, signature: validSignature })
    expect(result.ok).toBe(true)
  })

  it('rejects a signed event whose unsigned body is invalid', () => {
    const result = validateSignedOutcomeEvent({
      ...validEvent,
      scopeHash: 'bad',
      signature: validSignature
    })
    expect(result.ok).toBe(false)
  })

  it('rejects missing or malformed signature blocks', () => {
    expect(validateSignedOutcomeEvent(validEvent).ok).toBe(false)
    expect(
      validateSignedOutcomeEvent({ ...validEvent, signature: { ...validSignature, algorithm: 'RSA' } })
        .ok
    ).toBe(false)
    expect(
      validateSignedOutcomeEvent({
        ...validEvent,
        signature: { ...validSignature, payloadHash: 'bad' }
      }).ok
    ).toBe(false)
    expect(
      validateSignedOutcomeEvent({
        ...validEvent,
        signature: { ...validSignature, signedAt: 'yesterday' }
      }).ok
    ).toBe(false)
    expect(
      validateSignedOutcomeEvent({
        ...validEvent,
        signature: { ...validSignature, extra: true }
      }).ok
    ).toBe(false)
  })

  it('keeps unsigned validation strict against a signature field', () => {
    expect(validateOutcomeEvent({ ...validEvent, signature: validSignature }).ok).toBe(false)
  })
})

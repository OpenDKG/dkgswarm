// SPDX-License-Identifier: GPL-3.0-or-later
import { describe, expect, it } from 'vitest'
import {
  canAcknowledge,
  canClose,
  guardTransition,
  validateHandoff,
  validateScopePacket,
  validateStructuredReview,
  validateWorkSubmission,
  type TaskStatus
} from '../src/index.js'
import type { ScopePacket } from '@opendkg/shared'

const base = (from: TaskStatus, to: TaskStatus, overrides: Record<string, unknown> = {}) => ({
  from,
  to,
  actorId: 'prn_agent',
  leaseOwner: null as string | null,
  meta: {} as Record<string, unknown>,
  hasArtifacts: false,
  ...overrides
})

describe('task transitions', () => {
  it('allows the happy path when each guard is satisfied', () => {
    expect(guardTransition(base('backlog', 'assigned', { meta: { assignee: 'prn_agent' } }))).toBeNull()
    expect(
      guardTransition(base('assigned', 'in_progress', { leaseOwner: 'prn_agent' }))
    ).toBeNull()
    expect(
      guardTransition(
        base('in_progress', 'awaiting_review', {
          leaseOwner: 'prn_agent',
          meta: { assignee: 'prn_agent', artifacts: ['node_1'] }
        })
      )
    ).toBeNull()
    expect(
      guardTransition(
        base('awaiting_review', 'done', { actorId: 'prn_human', meta: { assignee: 'prn_agent' } })
      )
    ).toBeNull()
  })

  it('refuses illegal jumps', () => {
    expect(guardTransition(base('backlog', 'done'))).toBe('illegal_transition')
    expect(guardTransition(base('done', 'in_progress'))).toBe('illegal_transition')
  })

  it('requires an assignee, a lease, an artifact, a different reviewer and a reason', () => {
    expect(guardTransition(base('backlog', 'assigned'))).toBe('assignee_required')
    expect(guardTransition(base('assigned', 'in_progress'))).toBe('lease_required')
    expect(guardTransition(base('in_progress', 'awaiting_review', { leaseOwner: 'prn_agent' }))).toBe(
      'artifact_required'
    )
    expect(
      guardTransition(base('awaiting_review', 'done', { meta: { assignee: 'prn_agent' } }))
    ).toBe('reviewer_must_differ')
    expect(guardTransition(base('in_progress', 'blocked'))).toBe('reason_required')
  })

  it('counts a linked artifact as evidence', () => {
    expect(
      guardTransition(base('in_progress', 'awaiting_review', { leaseOwner: 'prn_agent', hasArtifacts: true }))
    ).toBeNull()
  })
})

describe('handoffs', () => {
  it('needs a receiver, a summary and real work', () => {
    expect(validateHandoff({})).toBe('receiver_required')
    expect(validateHandoff({ toPrincipalId: 'prn_1' })).toBe('summary_required')
    expect(validateHandoff({ toPrincipalId: 'prn_1', summary: 'done' })).toBe('work_required')
    expect(
      validateHandoff({ toPrincipalId: 'prn_1', summary: 'done', nextSteps: ['review the PR'] })
    ).toBeNull()
    expect(validateHandoff({ toPrincipalId: 'prn_1', summary: 'stuck', blockers: ['auth'] })).toBeNull()
  })

  it('gates acknowledgement and close by status', () => {
    expect(canAcknowledge('sent')).toBe(true)
    expect(canAcknowledge('closed')).toBe(false)
    expect(canClose('acknowledged')).toBe(true)
    expect(canClose('bogus')).toBe(false)
  })
})


const sha = (char: string) => `sha256:${char.repeat(64)}`
const HASH_A = sha('a')
const HASH_B = sha('b')
const HASH_C = sha('c')
const HASH_D = sha('d')

const scopeInput = (overrides: Record<string, unknown> = {}) => ({
  goal: 'Ship the outcome lifecycle validation',
  deliverableFormat: 'markdown report',
  checks: [
    { id: 'c1', statement: 'Has scope packet', howToVerify: 'Inspect packet', mandatory: true },
    { id: 'c2', statement: 'Has tests', howToVerify: 'Run tests', mandatory: false },
    { id: 'c3', statement: 'Has docs', howToVerify: 'Read docs', mandatory: false }
  ],
  ...overrides
})

const validScope = (): ScopePacket => {
  const result = validateScopePacket(scopeInput())
  if (!result.ok) throw new Error('fixture scope packet must validate')
  return result.value
}

describe('guardTransition marketplace client guard', () => {
  it('keeps non-marketplace done transitions working', () => {
    expect(
      guardTransition(
        base('awaiting_review', 'done', { actorId: 'prn_human', meta: { assignee: 'prn_agent' } })
      )
    ).toBeNull()
  })

  it('rejects the client as the actor on done', () => {
    expect(
      guardTransition(
        base('awaiting_review', 'done', {
          actorId: 'prn_client',
          meta: { assignee: 'prn_agent', clientId: 'prn_client' }
        })
      )
    ).toBe('reviewer_is_client')
  })
})

describe('validateScopePacket', () => {
  it('accepts 3 to 6 checks and applies defaults', () => {
    const result = validateScopePacket(scopeInput())
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.scopeVersion).toBe(1)
    expect(result.value.reworkAllowance).toBe(1)
    expect(result.value.outOfScope).toEqual([])
    expect(result.value.evidenceRequired).toEqual([])
    expect(result.value.deadline).toBeNull()
    expect(result.value.scopeHash).toMatch(/^sha256:[0-9a-f]{64}$/)

    const sixChecks = Array.from({ length: 6 }, (_, index) => ({
      id: `c${index}`,
      statement: `statement ${index}`,
      howToVerify: `verify ${index}`,
      mandatory: index === 5
    }))
    expect(validateScopePacket(scopeInput({ checks: sixChecks })).ok).toBe(true)
  })

  it('rejects fewer than 3 or more than 6 checks', () => {
    const two = scopeInput().checks.slice(0, 2)
    const resultTwo = validateScopePacket(scopeInput({ checks: two }))
    expect(resultTwo.ok).toBe(false)
    if (!resultTwo.ok) expect(resultTwo.code).toBe('invalid_scope_checks')

    const seven = Array.from({ length: 7 }, (_, index) => ({
      id: `c${index}`,
      statement: `statement ${index}`,
      howToVerify: `verify ${index}`,
      mandatory: true
    }))
    const resultSeven = validateScopePacket(scopeInput({ checks: seven }))
    expect(resultSeven.ok).toBe(false)
    if (!resultSeven.ok) expect(resultSeven.code).toBe('invalid_scope_checks')
  })

  it('rejects duplicate check ids and missing mandatory checks', () => {
    const duplicate = scopeInput()
    duplicate.checks[2]!.id = 'c1'
    expect(validateScopePacket(duplicate).ok).toBe(false)

    const noMandatory = scopeInput()
    for (const check of noMandatory.checks) check.mandatory = false
    const result = validateScopePacket(noMandatory)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('invalid_scope_checks')
  })

  it('computes a deterministic hash independent of key order', () => {
    const a = validateScopePacket(scopeInput({ complexityBand: 'm', reworkAllowance: 2 }))
    const b = validateScopePacket({
      reworkAllowance: 2,
      complexityBand: 'm',
      checks: scopeInput().checks.map((check) => ({
        mandatory: check.mandatory,
        howToVerify: check.howToVerify,
        statement: check.statement,
        id: check.id
      })),
      deliverableFormat: 'markdown report',
      goal: 'Ship the outcome lifecycle validation'
    })
    expect(a.ok && b.ok).toBe(true)
    if (a.ok && b.ok) expect(a.value.scopeHash).toBe(b.value.scopeHash)
  })

  it('accepts a matching supplied hash and rejects a mismatch', () => {
    const first = validateScopePacket(scopeInput())
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(validateScopePacket(scopeInput({ scopeHash: first.value.scopeHash })).ok).toBe(true)
    const mismatch = validateScopePacket(scopeInput({ scopeHash: HASH_A }))
    expect(mismatch.ok).toBe(false)
    if (!mismatch.ok) expect(mismatch.code).toBe('scope_hash_mismatch')
  })
})

describe('validateWorkSubmission', () => {
  const submission = (overrides: Record<string, unknown> = {}) => ({
    scopePacket: validScope(),
    workerPrincipalId: 'prn_worker',
    previousAttemptsForScopeHash: 0,
    deliverableHash: HASH_A,
    artifactManifest: [{ sha256: HASH_B, sizeBytes: 123, name: 'report.md' }],
    ...overrides
  })

  it('tracks the initial attempt, free rework and extra attempts', () => {
    const first = validateWorkSubmission(submission())
    expect(first.ok).toBe(true)
    if (!first.ok) return
    expect(first.value.attemptNumber).toBe(1)
    expect(first.value.isFreeRework).toBe(false)
    expect(first.value.extraAttemptFlagged).toBe(false)
    expect(first.value.freeReworkUsed).toBe(0)
    expect(first.value.freeReworkRemaining).toBe(1)
    expect(first.value.evidenceRefs).toEqual([])
    expect(first.value.locktierReceiptRoot).toBeNull()

    const second = validateWorkSubmission(
      submission({ previousAttemptsForScopeHash: 1, attemptNumber: 2 })
    )
    expect(second.ok).toBe(true)
    if (!second.ok) return
    expect(second.value.isFreeRework).toBe(true)
    expect(second.value.extraAttemptFlagged).toBe(false)
    expect(second.value.freeReworkUsed).toBe(1)
    expect(second.value.freeReworkRemaining).toBe(0)

    const third = validateWorkSubmission(
      submission({ previousAttemptsForScopeHash: 2, attemptNumber: 3 })
    )
    expect(third.ok).toBe(true)
    if (!third.ok) return
    expect(third.value.isFreeRework).toBe(false)
    expect(third.value.extraAttemptFlagged).toBe(true)
    expect(third.value.freeReworkUsed).toBe(1)
    expect(third.value.freeReworkRemaining).toBe(0)
  })

  it('rejects out-of-order or invalid attempt numbers', () => {
    const wrong = validateWorkSubmission(
      submission({ previousAttemptsForScopeHash: 1, attemptNumber: 1 })
    )
    expect(wrong.ok).toBe(false)
    if (!wrong.ok) expect(wrong.code).toBe('invalid_attempt_number')

    expect(validateWorkSubmission(submission({ attemptNumber: 0 })).ok).toBe(false)
    expect(validateWorkSubmission(submission({ attemptNumber: 1.5 })).ok).toBe(false)
    expect(validateWorkSubmission(submission({ attemptNumber: -1 })).ok).toBe(false)
  })

  it('rejects scope hash and version mismatches', () => {
    const scope = validScope()
    const hashMismatch = validateWorkSubmission(
      submission({ scopePacket: scope, scopeHash: HASH_A })
    )
    expect(hashMismatch.ok).toBe(false)
    if (!hashMismatch.ok) expect(hashMismatch.code).toBe('scope_hash_mismatch')

    const versionMismatch = validateWorkSubmission(
      submission({ scopePacket: scope, scopeVersion: scope.scopeVersion + 1 })
    )
    expect(versionMismatch.ok).toBe(false)
    if (!versionMismatch.ok) expect(versionMismatch.code).toBe('scope_version_mismatch')
  })

  it('rejects a scopePacket whose content no longer matches its scopeHash', () => {
    const scope = validScope()
    const tampered: ScopePacket = {
      ...scope,
      checks: scope.checks.map((check, index) =>
        index === 0 ? { ...check, statement: 'Tampered statement without rehashing' } : check
      )
    }
    const result = validateWorkSubmission(submission({ scopePacket: tampered }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('scope_packet_tampered')
  })

  it('rejects unsafe artifact metadata and free-text or PII evidence refs', () => {
    const badName = validateWorkSubmission(
      submission({ artifactManifest: [{ sha256: HASH_B, name: '../etc/passwd' }] })
    )
    expect(badName.ok).toBe(false)
    if (!badName.ok) expect(badName.code).toBe('invalid_artifact_manifest')

    const spacedName = validateWorkSubmission(
      submission({ artifactManifest: [{ sha256: HASH_B, name: 'has spaces.txt' }] })
    )
    expect(spacedName.ok).toBe(false)
    if (!spacedName.ok) expect(spacedName.code).toBe('invalid_artifact_manifest')

    const badMime = validateWorkSubmission(
      submission({
        artifactManifest: [{ sha256: HASH_B, name: 'report.md', mimeType: 'not-a-mime' }]
      })
    )
    expect(badMime.ok).toBe(false)
    if (!badMime.ok) expect(badMime.code).toBe('invalid_artifact_manifest')

    for (const ref of ['free text with spaces', 'alice@example.com', 'https://example.com/secret']) {
      const badRef = validateWorkSubmission(submission({ evidenceRefs: [ref] }))
      expect(badRef.ok).toBe(false)
      if (!badRef.ok) expect(badRef.code).toBe('invalid_evidence_ref')
    }

    const tooMany = Array.from({ length: 33 }, (_, index) => `ev_${String(index).padStart(16, '0')}`)
    const overLimit = validateWorkSubmission(submission({ evidenceRefs: tooMany }))
    expect(overLimit.ok).toBe(false)
    if (!overLimit.ok) expect(overLimit.code).toBe('invalid_evidence_ref')

    const good = validateWorkSubmission(
      submission({
        evidenceRefs: [HASH_A, 'urn:opendkg:artifact:report-1', 'ev_0193f1a2b3c4'],
        artifactManifest: [
          { sha256: HASH_B, name: 'report.md', mimeType: 'text/markdown', sizeBytes: 123 }
        ]
      })
    )
    expect(good.ok).toBe(true)
  })

  it('rejects invalid deliverable and receipt hashes', () => {
    expect(validateWorkSubmission(submission({ deliverableHash: 'bad' })).ok).toBe(false)
    expect(validateWorkSubmission(submission({ locktierReceiptRoot: 'bad' })).ok).toBe(false)
    expect(validateWorkSubmission(submission({ locktierReceiptRoot: HASH_C })).ok).toBe(true)
    expect(
      validateWorkSubmission(submission({ artifactManifest: [{ sha256: 'bad' }] })).ok
    ).toBe(false)
    expect(validateWorkSubmission(submission({ artifactManifest: [] })).ok).toBe(false)
  })
})

describe('validateStructuredReview', () => {
  const baseReview = (overrides: Record<string, unknown> = {}) => {
    const scopePacket = validScope()
    return {
      scopePacket,
      workerPrincipalId: 'prn_worker',
      clientId: 'prn_client',
      reviewerId: 'prn_reviewer',
      reviewerKind: 'human',
      scopeGate: 'pass',
      checks: scopePacket.checks.map((check) => ({
        id: check.id,
        status: 'pass',
        reasonCode: 'ok'
      })),
      qualityGrade: 4.5,
      verdict: 'pass',
      confidence: 0.9,
      reportHash: HASH_A,
      attemptNumber: 1,
      ...overrides
    }
  }

  it('enforces separation of duties', () => {
    const worker = validateStructuredReview(baseReview({ reviewerId: 'prn_worker' }))
    expect(worker.ok).toBe(false)
    if (!worker.ok) expect(worker.code).toBe('reviewer_is_worker')

    const client = validateStructuredReview(baseReview({ reviewerId: 'prn_client' }))
    expect(client.ok).toBe(false)
    if (!client.ok) expect(client.code).toBe('reviewer_is_client')
  })

  it('enforces scope gate consistency with quality grade, verdict and mandatory checks', () => {
    const failWithGrade = validateStructuredReview(
      baseReview({ scopeGate: 'fail', qualityGrade: 4, verdict: 'rework' })
    )
    expect(failWithGrade.ok).toBe(false)
    if (!failWithGrade.ok) {
      expect(failWithGrade.code).toBe('quality_grade_forbidden_on_scope_fail')
    }

    const failWithPass = validateStructuredReview(
      baseReview({ scopeGate: 'fail', qualityGrade: null, verdict: 'pass' })
    )
    expect(failWithPass.ok).toBe(false)
    if (!failWithPass.ok) expect(failWithPass.code).toBe('pass_forbidden_on_scope_fail')

    const gateMismatch = validateStructuredReview(
      baseReview({
        scopeGate: 'pass',
        verdict: 'rework',
        checks: validScope().checks.map((check) => ({
          id: check.id,
          status: check.id === 'c1' ? 'fail' : 'pass',
          reasonCode: check.id === 'c1' ? 'failed' : 'ok'
        }))
      })
    )
    expect(gateMismatch.ok).toBe(false)
    if (!gateMismatch.ok) expect(gateMismatch.code).toBe('scope_gate_mismatch')

    const missingMandatory = validateStructuredReview(
      baseReview({
        checks: validScope()
          .checks.filter((check) => check.id !== 'c1')
          .map((check) => ({ id: check.id, status: 'pass', reasonCode: 'ok' }))
      })
    )
    expect(missingMandatory.ok).toBe(false)
    if (!missingMandatory.ok) expect(missingMandatory.code).toBe('missing_mandatory_check')

    const missingGrade = validateStructuredReview(baseReview({ qualityGrade: undefined }))
    expect(missingGrade.ok).toBe(false)
    if (!missingGrade.ok) expect(missingGrade.code).toBe('quality_grade_required')
  })

  it('rejects a scopePacket whose content no longer matches its scopeHash', () => {
    const scope = validScope()
    const tampered: ScopePacket = {
      ...scope,
      checks: scope.checks.map((check, index) =>
        index === 0 ? { ...check, statement: 'Tampered statement without rehashing' } : check
      )
    }
    const result = validateStructuredReview(baseReview({ scopePacket: tampered }))
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.code).toBe('scope_packet_tampered')
  })

  it('rejects free-text or non-snake_case reason codes and appeal reason codes', () => {
    const badReason = validateStructuredReview(
      baseReview({
        checks: validScope().checks.map((check) => ({
          id: check.id,
          status: 'pass',
          reasonCode: check.id === 'c1' ? 'Free text reason' : 'ok'
        }))
      })
    )
    expect(badReason.ok).toBe(false)
    if (!badReason.ok) expect(badReason.code).toBe('invalid_reason_code')

    const badAppeal = validateStructuredReview(
      baseReview({
        dispute: { status: 'resolved_split', appealReasonCode: 'Free text appeal' }
      })
    )
    expect(badAppeal.ok).toBe(false)
    if (!badAppeal.ok) expect(badAppeal.code).toBe('invalid_reason_code')

    const goodAppeal = validateStructuredReview(
      baseReview({
        dispute: { status: 'resolved_split', appealReasonCode: 'scope_disagreement' }
      })
    )
    expect(goodAppeal.ok).toBe(true)
  })

  it('enforces payoutPct consistency with verdict, scopeGate and dispute resolution', () => {
    const rejectFull = validateStructuredReview(baseReview({ verdict: 'reject', payoutPct: 100 }))
    expect(rejectFull.ok).toBe(false)
    if (!rejectFull.ok) expect(rejectFull.code).toBe('invalid_payout_pct')

    const reworkHalf = validateStructuredReview(baseReview({ verdict: 'rework', payoutPct: 50 }))
    expect(reworkHalf.ok).toBe(false)
    if (!reworkHalf.ok) expect(reworkHalf.code).toBe('invalid_payout_pct')

    const scopeFailHalf = validateStructuredReview(
      baseReview({ scopeGate: 'fail', qualityGrade: null, verdict: 'reject', payoutPct: 50 })
    )
    expect(scopeFailHalf.ok).toBe(false)
    if (!scopeFailHalf.ok) expect(scopeFailHalf.code).toBe('invalid_payout_pct')

    const passHalfNoDispute = validateStructuredReview(
      baseReview({ verdict: 'pass', payoutPct: 50 })
    )
    expect(passHalfNoDispute.ok).toBe(false)
    if (!passHalfNoDispute.ok) expect(passHalfNoDispute.code).toBe('invalid_payout_pct')

    const passZero = validateStructuredReview(baseReview({ verdict: 'pass', payoutPct: 0 }))
    expect(passZero.ok).toBe(false)
    if (!passZero.ok) expect(passZero.code).toBe('invalid_payout_pct')

    const passHalfSplit = validateStructuredReview(
      baseReview({
        verdict: 'pass',
        payoutPct: 50,
        dispute: { status: 'resolved_split' }
      })
    )
    expect(passHalfSplit.ok).toBe(true)
    if (passHalfSplit.ok) expect(passHalfSplit.value.payoutPct).toBe(50)

    const rejectZero = validateStructuredReview(baseReview({ verdict: 'reject', payoutPct: 0 }))
    expect(rejectZero.ok).toBe(true)
    if (rejectZero.ok) expect(rejectZero.value.payoutPct).toBe(0)
  })

  it('rejects invalid payout percentages and malformed checks', () => {
    expect(validateStructuredReview(baseReview({ payoutPct: 25 })).ok).toBe(false)
    expect(validateStructuredReview(baseReview({ confidence: 1.5 })).ok).toBe(false)
    expect(validateStructuredReview(baseReview({ reportHash: 'bad' })).ok).toBe(false)
    expect(
      validateStructuredReview(
        baseReview({
          checks: [
            { id: 'unknown', status: 'pass', reasonCode: 'ok' },
            { id: 'c1', status: 'pass', reasonCode: 'ok' }
          ]
        })
      ).ok
    ).toBe(false)
    expect(
      validateStructuredReview(
        baseReview({
          checks: [
            { id: 'c1', status: 'pass', reasonCode: 'ok' },
            { id: 'c1', status: 'pass', reasonCode: 'ok' },
            { id: 'c2', status: 'pass', reasonCode: 'ok' },
            { id: 'c3', status: 'pass', reasonCode: 'ok' }
          ]
        })
      ).ok
    ).toBe(false)
  })

  it('accepts happy paths for pass, rework and reject', () => {
    const pass = validateStructuredReview(baseReview())
    expect(pass.ok).toBe(true)
    if (pass.ok) {
      expect(pass.value.verdict).toBe('pass')
      expect(pass.value.qualityGrade).toBe(4.5)
      expect(pass.value.nextAttemptWillBeFlagged).toBe(false)
    }

    const reworkStillFree = validateStructuredReview(
      baseReview({ verdict: 'rework', attemptNumber: 1 })
    )
    expect(reworkStillFree.ok).toBe(true)
    if (reworkStillFree.ok) expect(reworkStillFree.value.nextAttemptWillBeFlagged).toBe(false)

    const reworkFlagged = validateStructuredReview(
      baseReview({ verdict: 'rework', attemptNumber: 2 })
    )
    expect(reworkFlagged.ok).toBe(true)
    if (reworkFlagged.ok) expect(reworkFlagged.value.nextAttemptWillBeFlagged).toBe(true)

    const failedScope = validateStructuredReview(
      baseReview({
        scopeGate: 'fail',
        qualityGrade: null,
        verdict: 'reject',
        checks: validScope().checks.map((check) => ({
          id: check.id,
          status: check.id === 'c1' ? 'fail' : 'pass',
          reasonCode: check.id === 'c1' ? 'scope_failed' : 'ok'
        }))
      })
    )
    expect(failedScope.ok).toBe(true)
    if (failedScope.ok) {
      expect(failedScope.value.verdict).toBe('reject')
      expect(failedScope.value.qualityGrade).toBeNull()
      expect(failedScope.value.nextAttemptWillBeFlagged).toBe(false)
    }

    const withPayout = validateStructuredReview(
      baseReview({ payoutPct: 0, verdict: 'reject' })
    )
    expect(withPayout.ok).toBe(true)
    if (withPayout.ok) expect(withPayout.value.payoutPct).toBe(0)
  })
})

// SPDX-License-Identifier: GPL-3.0-or-later
import type { NodeEnvelope } from '../api/types'

export const RESOLVED_HANDOFF_STATUSES = new Set(['approved', 'dismissed', 'done', 'closed'])
export const ACTIONABLE_HANDOFF_STATUSES = new Set(['sent', 'pending'])
export const HUMAN_REVIEW_TAG_RE = /\[(HUMAN|BLOCKED_HUMAN)\]/i

export function isHandoffResolved(handoff: Pick<NodeEnvelope, 'status'>): boolean {
  return RESOLVED_HANDOFF_STATUSES.has(handoff.status)
}

export function isHandoffActionable(handoff: Pick<NodeEnvelope, 'status'>): boolean {
  return ACTIONABLE_HANDOFF_STATUSES.has(handoff.status)
}

export function isExplicitlyFlaggedHumanReview(
  handoff: Pick<NodeEnvelope, 'title' | 'body' | 'meta'>
): boolean {
  const meta = handoff.meta ?? {}
  return (
    meta.reviewTier === 'human' ||
    meta.humanRequired === true ||
    (typeof meta.workflowId === 'string' && meta.workflowId.trim().length > 0) ||
    HUMAN_REVIEW_TAG_RE.test(handoff.title || '') ||
    HUMAN_REVIEW_TAG_RE.test(handoff.body || '')
  )
}

export function isAutoReviewHandoff(
  handoff: Pick<NodeEnvelope, 'title' | 'body' | 'meta'>
): boolean {
  const meta = handoff.meta ?? {}
  if (
    meta.reviewTier === 'human' ||
    meta.humanRequired === true ||
    (typeof meta.workflowId === 'string' && meta.workflowId.trim().length > 0)
  ) {
    return false
  }
  if (meta.reviewTier === 'auto') return true
  if (typeof meta.toPrincipalId === 'string' && meta.toPrincipalId.trim().length > 0) {
    return false
  }
  if (HUMAN_REVIEW_TAG_RE.test(handoff.title || '') || HUMAN_REVIEW_TAG_RE.test(handoff.body || '')) {
    return false
  }
  if (
    typeof meta.relatedTaskId === 'string' &&
    meta.relatedTaskId.trim().length > 0 &&
    typeof meta.fromAgent === 'string' &&
    meta.fromAgent.trim().length > 0
  ) {
    return true
  }
  return false
}

export function isHumanReviewInboxItem(
  handoff: Pick<NodeEnvelope, 'status' | 'title' | 'body' | 'meta'>
): boolean {
  return !isHandoffResolved(handoff) && !isAutoReviewHandoff(handoff)
}

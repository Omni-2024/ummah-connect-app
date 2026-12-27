export function refundEligibility(p: {
  status?: string; refundStatus?: string; refundedAmount?: number; pendingRefundAmount?: number;
  amount_gross?: number; amount?: number; refundEligibleUntil?: Date | string;
  refundOperationId?: string; providerTransferStatus?: string; reviewRequired?: boolean;
}, now = Date.now()) {
  const gross = p.amount_gross ?? p.amount ?? 0;
  const remaining = Math.max(0, gross - (p.refundedAmount ?? 0) - (p.pendingRefundAmount ?? 0));
  const result = (eligible: boolean, requiresReview: boolean, reason: string) => ({ eligible, requiresReview, reason, remaining });
  if (p.refundOperationId || p.pendingRefundAmount || p.refundStatus === 'processing' || p.providerTransferStatus === 'payout_processing')
    return result(false, true, 'Financial operation in progress');
  if (p.status === 'refunded' || p.refundStatus === 'refunded' || (gross > 0 && !remaining))
    return result(false, false, 'Already refunded');
  if (p.status !== 'succeeded' || gross <= 0) return result(false, false, 'No successful payment');
  if (p.reviewRequired || p.refundStatus === 'failed') return result(false, true, 'Reconciliation required');
  if (['transferred','paid','payout_failed','pending'].includes(p.providerTransferStatus ?? ''))
    return result(false, true, 'Provider funds released or payout state needs review');
  const until = p.refundEligibleUntil ? new Date(p.refundEligibleUntil).getTime() : NaN;
  if (!Number.isFinite(until)) return result(false, true, 'Refund window not verified');
  if (now >= until) return result(false, true, 'Refund window expired');
  return result(true, false, 'Within refund request window');
}

import { IsString } from 'class-validator';
import { PartialType } from '@nestjs/mapped-types';
export type ProviderTransferStatus =
  | 'pending'
  | 'transferred'
  | 'pending_payout'
  | 'payout_processing'
  | 'paid'
  | 'payout_failed';
export type RefundStatus =
  | 'none'
  | 'processing'
  | 'partially_refunded'
  | 'refunded'
  | 'failed';
export type PaymentPayoutType = 'connect' | 'global_payouts';
export class CreatePaymentDto {
  userId?: string;
  serviceId?: string;
  serviceName?: string;
  status: string;
  receiptUrl: string;
  last4: string;
  paymentMethod: string;
  paymentIntent: string;
  amount: number;
  chargeId: string;
}
export class UpdatePaymentDto extends PartialType(CreatePaymentDto) {
  @IsString()
  id: string;
}
export class GetPaymentResponseDto {
  id?: string;
  userId?: string;
  serviceId?: string;
  serviceName?: string;
  status?: string;
  receiptUrl?: string;
  last4?: string;
  paymentMethod?: string;
  paymentIntent: string;
  amount?: number;
  chargeId?: string;
  createdAt?: Date;
  updatedAt?: Date;
  amount_gross?: number;
  provider_amount?: number;
  platform_fee_amount?: number;
  stripeTransferId?: string;
  providerTransferStatus?: ProviderTransferStatus;
  providerTransferredAt?: Date;
  customerPaidAt?: Date;
  payoutEligibleAt?: Date;
  refundEligibleUntil?: Date;
  currency?: string;
  payoutType?: PaymentPayoutType;
  providerIdAtPurchase?: string;
  reviewRequired?: boolean;
}
export class UpsertPaymentDto extends PartialType(GetPaymentResponseDto) {}
